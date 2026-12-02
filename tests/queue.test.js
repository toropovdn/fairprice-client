import test from 'node:test';
import assert from 'node:assert/strict';

import { createStore, KEYS } from '../src/lib/storage.js';
import { grant } from '../src/lib/consent.js';
import { applyCap, createQueue } from '../src/lib/queue.js';
import { buildEnvelope } from '../src/lib/envelope.js';
import {
  RETRY_MINUTES,
  receiverUrl,
  retryDelayMin,
  BATCH_SIZE,
  QUEUE_CAP,
  MAX_BATCHES_PER_FLUSH,
} from '../src/lib/config.js';

const SKU = '55ed76e6da8941c0bab1218787e45877000200010001';
const TS = '2026-11-30T21:00:03+03:00';
const HOUR = '2026-11-30T21';

function fakeArea(initial = {}) {
  const bag = { ...initial };
  return {
    async get(key) {
      if (key === null || key === undefined) return { ...bag };
      return Object.prototype.hasOwnProperty.call(bag, key) ? { [key]: bag[key] } : {};
    },
    async set(items) {
      Object.assign(bag, items);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete bag[k];
    },
    bag,
  };
}

function envelope(over = {}) {
  return buildEnvelope({
    shop: 'lavka',
    sku: SKU,
    zone: 'lavka:108603@ucf3x0',
    gh5Coarse: 'ucf3x',
    prices: { mine: 13000, base: 14500, clean: null, catalog: null },
    unit: 'шт.',
    amountValue: 10,
    channel: 'web',
    ts: TS,
    hour: HOUR,
    installH: '0123456789abcdef',
    dayN: 3,
    device: { os: 'android', browser: 'firefox' },
    flags: ['card_price'],
    pairId: null,
    mode: null,
    ...over,
  });
}

// Приёмник под нашим контролем: можно «выключить», заставить отвечать 400 и
// посмотреть, что именно ушло в запросе.
function makeServer() {
  // failFrom — номер запроса, начиная с которого сеть «легла» (0 — лежит сразу).
  const state = { up: true, status: 200, calls: [], failFrom: Infinity };
  async function fetch(url, init) {
    const call = { url, init, body: JSON.parse(init.body) };
    state.calls.push(call);
    if (!state.up || state.calls.length >= state.failFrom) throw new Error('ECONNREFUSED');
    return { ok: state.status >= 200 && state.status < 300, status: state.status };
  }
  return { state, fetch };
}

async function setup({ granted = true, cap, batchSize, maxBatches } = {}) {
  const area = fakeArea();
  const store = createStore(area);
  if (granted) await grant(store, TS);
  const server = makeServer();
  let nowMs = Date.parse(TS);
  const queue = createQueue({
    store,
    fetch: server.fetch,
    now: () => new Date(nowMs),
    cap,
    batchSize,
    maxBatches,
  });
  return {
    area,
    store,
    server,
    queue,
    at: () => new Date(nowMs),
    advance: (minutes) => {
      nowMs += minutes * 60000;
    },
  };
}

function envelopeTasks(body) {
  assert.equal(body.v, 1, 'версия контракта в пачке');
  return body.envelopes;
}

test('конверты уходят одной пачкой, и после неё очередь пуста', async () => {
  const { queue, server, area } = await setup();
  const a = envelope();
  const b = envelope({ prices: { mine: 11600, base: 12900, clean: null, catalog: null } });
  assert.deepEqual(await queue.enqueue([a, b]), { queued: 2, dropped: 0 });

  const result = await queue.flush();
  assert.equal(result.sent, 2);
  assert.equal(result.pending, 0);
  assert.equal(server.state.calls.length, 1);
  assert.equal(server.state.calls[0].url, receiverUrl('envelopes'));
  assert.deepEqual(envelopeTasks(server.state.calls[0].body), [a, b]);
  // Очередь удаляется целиком, а не остаётся пустым массивом.
  assert.equal(area.bag['fp:queue'], undefined);
});

test('к приёмнику не идут cookies и не уходит Referer', async () => {
  const { queue, server } = await setup();
  await queue.enqueue([envelope()]);
  await queue.flush();

  const init = server.state.calls[0].init;
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(init.headers['content-type'], 'application/json');
});

test('запрос не длиннее 50, но за один flush уходит несколько пачек', async () => {
  const { queue, server } = await setup({ batchSize: 50, maxBatches: 5 });
  const many = Array.from({ length: 120 }, (_, i) => envelope({ sku: `sku${String(i).padStart(6, '0')}` }));
  await queue.enqueue(many);

  // Реш. 2.b от 02.12.2026: живая проверка показала 149 прочитанных товаров и 50
  // доехавших — остальные ждали следующего пробуждения. Теперь за один вызов уходит
  // столько пачек, сколько нужно (до потолка), но каждая по-прежнему не длиннее 50.
  assert.equal((await queue.flush()).sent, 120);
  assert.deepEqual(server.state.calls.map((c) => envelopeTasks(c.body).length), [50, 50, 20]);
  assert.equal((await queue.pending()).total, 0);
});

test('потолок пачек за один flush держит остаток в очереди', async () => {
  const { queue, server } = await setup({ batchSize: 10, maxBatches: 3 });
  const many = Array.from({ length: 45 }, (_, i) => envelope({ sku: `sku${String(i).padStart(6, '0')}` }));
  await queue.enqueue(many);

  assert.equal((await queue.flush()).sent, 30, 'за один вызов ушло больше потолка');
  assert.equal(server.state.calls.length, 3, 'запросов больше потолка');
  assert.equal((await queue.pending()).total, 15, 'остаток обязан ждать следующего вызова');

  assert.equal((await queue.flush()).sent, 15);
  assert.equal((await queue.pending()).total, 0);
});

test('сбой сети посреди flush: следующие пачки не отправляются, ушедшее не повторяется', async () => {
  // Первую пачку приёмник принял, вторую — сеть. Третью пробовать бессмысленно:
  // причина отказа одна на все пачки, и повторять её трижды за одно пробуждение
  // значит трижды ждать таймаут.
  const { queue, server, area } = await setup({ batchSize: 10, maxBatches: 5 });
  const many = Array.from({ length: 35 }, (_, i) => envelope({ sku: `sku${String(i).padStart(6, '0')}` }));
  await queue.enqueue(many);
  server.state.failFrom = 2;

  const result = await queue.flush();
  assert.equal(result.sent, 10);
  assert.equal(result.failed, 10);
  assert.equal(server.state.calls.length, 2, 'после сбоя отправка обязана остановиться');

  const left = await queue.pending();
  assert.equal(left.total, 25, 'отложенные и непопробованные конверты остаются в очереди');
});

// Значения по умолчанию проверяются отдельно: тест выше подставляет размер пачки
// сам и пережил бы любую ошибку в константе (замечание ревью 30.11.2026).
test('по умолчанию: пачка 50, потолок очереди 1000, пачек за flush 5', async () => {
  assert.equal(BATCH_SIZE, 50);
  assert.equal(QUEUE_CAP, 1000);
  assert.equal(MAX_BATCHES_PER_FLUSH, 5);

  const { queue, server } = await setup();
  const many = Array.from({ length: 51 }, (_, i) => envelope({ sku: `sku${String(i).padStart(6, '0')}` }));
  await queue.enqueue(many);
  assert.equal((await queue.flush()).sent, 51);
  assert.equal((await queue.pending()).total, 0);
  assert.deepEqual(server.state.calls.map((c) => envelopeTasks(c.body).length), [50, 1]);
});

test('по умолчанию потолок пачек не больше пяти: 260 конвертов уходят не все', async () => {
  const { queue, server } = await setup();
  const many = Array.from({ length: 260 }, (_, i) => envelope({ sku: `sku${String(i).padStart(6, '0')}` }));
  await queue.enqueue(many);

  assert.equal((await queue.flush()).sent, 250, 'за один flush ушло больше пяти пачек');
  assert.equal(server.state.calls.length, 5);
  assert.equal((await queue.pending()).total, 10);
});

// Хранилище браузера — не транзакционная база: без замка два параллельных
// «прочитал — изменил — записал» теряют одну из записей.
test('две одновременные записи в очередь не теряют конверты', async () => {
  const { queue, store } = await setup();
  const a = envelope();
  const b = envelope({ sku: 'sku-2' });

  await Promise.all([queue.enqueue([a]), queue.enqueue([b])]);
  const left = await store.get(KEYS.queue, []);
  assert.equal(left.length, 2);
  assert.deepEqual(left.map((t) => t.envelope.sku).sort(), ['sku-2', SKU].sort());
});

// Критерий шага 6 (§8): сервер молчит час — наблюдения не теряются.
test('сервер выключен на час — ничего не потеряно', async () => {
  const { queue, server, advance, store } = await setup();
  await queue.enqueue([envelope(), envelope({ sku: 'sku-2' }), envelope({ sku: 'sku-3' })]);
  server.state.up = false;

  const failed = await queue.flush();
  assert.equal(failed.sent, 0);
  assert.equal(failed.failed, 3);
  assert.equal(failed.pending, 3);
  assert.equal((await store.get(KEYS.queue, [])).length, 3, 'записи остались в очереди');
  assert.equal(server.state.calls.length, 1, 'была ровно одна попытка');

  advance(60);
  server.state.up = true;
  const sent = await queue.flush();
  assert.equal(sent.sent, 3);
  assert.equal(sent.pending, 0);
  // Ушли именно те конверты, что лежали в очереди, и ни один не потерялся и не
  // продублировался: проверяется содержимое, а не только количество (замечание
  // ревью 30.11.2026).
  assert.deepEqual(
    envelopeTasks(server.state.calls[1].body).map((e) => [e.sku, e.price_minor.mine]),
    [['sku-2', 13000], ['sku-3', 13000], [SKU, 13000]].sort((a, b) => a[0].localeCompare(b[0])),
  );
});

test('расписание ретраев: 1м/5м/15м/1ч/6ч, дальше интервал не растёт', async () => {
  assert.deepEqual([...RETRY_MINUTES], [1, 5, 15, 60, 360]);
  for (let tries = 1; tries <= 5; tries += 1) {
    assert.equal(retryDelayMin(tries), RETRY_MINUTES[tries - 1]);
  }
  assert.equal(retryDelayMin(6), 360);
  assert.equal(retryDelayMin(50), 360);
  assert.equal(retryDelayMin(0), 1);

  const { queue, server, store, advance } = await setup();
  await queue.enqueue([envelope()]);
  server.state.up = false;

  let elapsedMin = 0;
  for (let tries = 1; tries <= 6; tries += 1) {
    await queue.flush();
    const task = (await store.get(KEYS.queue, []))[0];
    assert.equal(task.tries, tries, `попытка №${tries}`);
    // Пауза отсчитывается от момента попытки, а не от начала наблюдения.
    const waitMin = (Date.parse(task.nextAt) - Date.parse(TS) - elapsedMin * 60000) / 60000;
    assert.equal(waitMin, retryDelayMin(tries), `пауза после ${tries}-й неудачи`);
    // До назначенного срока повторной отправки нет: проверяется не только
    // записанное время, но и то, что оно соблюдается (замечание ревью 30.11.2026).
    const calls = server.state.calls.length;
    const early = await queue.flush();
    assert.equal(early.sent, 0, 'раньше срока не отправляем');
    assert.equal(server.state.calls.length, calls, 'и запроса не делаем');
    advance(retryDelayMin(tries));
    elapsedMin += retryDelayMin(tries);
  }
});

test('сервер ответил 400: пачка снимается с очереди и считается в rejected', async () => {
  const { queue, server, store } = await setup();
  await queue.enqueue([envelope(), envelope({ sku: 'sku-2' })]);
  server.state.status = 400;

  const result = await queue.flush();
  assert.equal(result.sent, 0);
  assert.equal(result.rejected, 2);
  assert.equal((await store.get(KEYS.queue, [])).length, 0, 'то, что не примут, не копится');
});

// 408 «не успел», 425 «слишком рано» и 429 «слишком часто» — это просьбы подождать,
// а не «конверт плохой»: пачка из-за них не выбрасывается (замечание ревью 30.11.2026).
test('408, 425, 429 — повтор, остальные 4xx — окончательный отказ', async () => {
  for (const status of [408, 425, 429]) {
    const { queue, server, store } = await setup();
    await queue.enqueue([envelope()]);
    server.state.status = status;

    const result = await queue.flush();
    assert.equal(result.failed, 1, `${status}: должна быть повторная попытка`);
    assert.equal(result.rejected, 0, `${status}: пачка не выбрасывается`);
    assert.equal((await store.get(KEYS.queue, [])).length, 1, `${status}: остаётся в очереди`);
  }
  for (const status of [400, 401, 403, 404, 413, 422]) {
    const { queue, server, store } = await setup();
    await queue.enqueue([envelope()]);
    server.state.status = status;

    const result = await queue.flush();
    assert.equal(result.rejected, 1, `${status}: повторять бессмысленно`);
    assert.equal((await store.get(KEYS.queue, [])).length, 0, `${status}: снимается с очереди`);
  }
});

test('5xx — это «попробуем позже», а не «конверт плохой»', async () => {
  const { queue, server, store } = await setup();
  await queue.enqueue([envelope()]);
  server.state.status = 503;

  const result = await queue.flush();
  assert.equal(result.failed, 1);
  assert.equal(result.rejected, 0);
  assert.equal((await store.get(KEYS.queue, [])).length, 1);
});

test('без согласия конверты не уходят, но и не выбрасываются', async () => {
  const { queue, server, store } = await setup({ granted: false });
  // Кладём в очередь напрямую: в жизни согласие снимают позже, чем записали.
  await store.set(KEYS.consent, { v: 1, state: 'granted', at: TS });
  await queue.enqueue([envelope()]);
  await store.set(KEYS.consent, { v: 1, state: 'denied', at: TS });

  const result = await queue.flush();
  assert.equal(result.sent, 0);
  assert.equal(result.held, 1);
  assert.equal(server.state.calls.length, 0);
  assert.equal((await store.get(KEYS.queue, [])).length, 1, 'снимать задачи — дело согласия');
});

test('задача удаления идёт первой и уходит раньше конвертов', async () => {
  const { queue, server, store } = await setup();
  await queue.enqueue([envelope()]);
  const tasks = await store.get(KEYS.queue, []);
  tasks.push({ type: 'revoke', install_h: 'fedcba9876543210', at: TS });
  await store.set(KEYS.queue, tasks);

  const result = await queue.flush();
  assert.equal(result.revoke, 'sent');
  assert.deepEqual(server.state.calls.map((c) => c.url), [receiverUrl('revoke'), receiverUrl('envelopes')]);
  assert.deepEqual(server.state.calls[0].body, { install_h: 'fedcba9876543210', at: TS });
  assert.equal((await store.get(KEYS.queue, [])).length, 0);
});

test('удаление не удаётся — задача остаётся, даже если приёмник ответил 400', async () => {
  const { queue, server, store } = await setup();
  await store.set(KEYS.queue, [{ type: 'revoke', install_h: 'fedcba9876543210', at: TS }]);
  server.state.status = 400;

  const result = await queue.flush();
  assert.equal(result.revoke, 'failed');
  const left = await store.get(KEYS.queue, []);
  assert.equal(left.length, 1);
  assert.equal(left[0].tries, 1);
});

test('отзыв до первой отправки: соли нет, удалять на сервере нечего — задача снимается локально', async () => {
  const { queue, server, store } = await setup();
  await store.set(KEYS.queue, [{ type: 'revoke', install_h: null, at: TS }]);

  const result = await queue.flush();
  assert.equal(result.revoke, 'local');
  assert.equal(server.state.calls.length, 0, 'запрос без install_h бессмыслен');
  assert.equal((await store.get(KEYS.queue, [])).length, 0);
});

test('две одновременные отправки не удваивают голос', async () => {
  const { store, server } = await setup();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const queue = createQueue({
    store,
    fetch: async (url, init) => {
      await gate;
      return server.fetch(url, init);
    },
    now: () => new Date(Date.parse(TS)),
  });
  await queue.enqueue([envelope()]);

  const first = queue.flush();
  const second = queue.flush();
  assert.equal(first, second, 'вторая отправка ждёт первую, а не идёт параллельно');
  release();
  await first;
  assert.equal(server.state.calls.length, 1);
});

test('потолок очереди: старые конверты уходят в dropped, задача удаления не выбрасывается', async () => {
  const { queue, store } = await setup({ cap: 3 });
  await store.set(KEYS.queue, [{ type: 'revoke', install_h: 'fedcba9876543210', at: TS }]);
  const many = Array.from({ length: 4 }, (_, i) => envelope({ sku: `sku${String(i).padStart(6, '0')}` }));

  assert.deepEqual(await queue.enqueue(many), { queued: 4, dropped: 1 });
  const left = await store.get(KEYS.queue, []);
  assert.equal(left.length, 4, 'revoke + три конверта');
  assert.equal(left.filter((t) => t.type === 'revoke').length, 1);
  // Уцелели последние три, а не первые: старые наблюдения дешевле потерять, чем новые.
  assert.deepEqual(
    left.filter((t) => t.type === 'envelope').map((t) => t.envelope.sku),
    ['sku000001', 'sku000002', 'sku000003'],
  );

  const stats = await queue.pending();
  assert.equal(stats.dropped, 1);
  assert.equal(stats.revokes, 1);
  assert.equal(stats.envelopes, 3);
});

test('applyCap не трогает задачи неизвестного вида', () => {
  const tasks = [{ type: 'revoke' }, { type: 'envelope' }, { type: 'чужое' }, { type: 'envelope' }];
  const { kept, dropped } = applyCap(tasks, 1);
  assert.equal(dropped, 1);
  assert.deepEqual(kept.map((t) => t.type), ['revoke', 'чужое', 'envelope']);
});

test('в очередь попадает только конверт по контракту §5', async () => {
  const { queue, store } = await setup();
  await assert.rejects(() => queue.enqueue([{ v: 1, sku: 'нет такого поля' }]), TypeError);
  await assert.rejects(() => queue.enqueue([{ ...envelope(), лишнее: 1 }]), TypeError);
  assert.equal((await store.get(KEYS.queue, []))?.length ?? 0, 0, 'битая пачка не попала в очередь');
});

test('пустая очередь: отправлять нечего, и это не ошибка', async () => {
  const { queue, server } = await setup();
  const result = await queue.flush();
  assert.deepEqual(result, {
    ok: true,
    sent: 0,
    rejected: 0,
    failed: 0,
    revoke: 'none',
    held: 0,
    pending: 0,
    dropped: 0,
    garbage: 0,
  });
  assert.equal(server.state.calls.length, 0);
});

test('мусор в хранилище очереди не ломает отправку', async () => {
  const { queue, server, store } = await setup();
  await store.set(KEYS.queue, ['строка', 42, null, { type: 'чужое' }]);
  const result = await queue.flush();
  assert.equal(result.sent, 0);
  assert.equal(result.garbage, 3, 'мусор вычищен и посчитан');
  assert.equal(server.state.calls.length, 0);
  // Незнакомая задача сохранена: её содержимое мы не понимаем, а выбрасывать
  // чужие данные без спроса — не наше дело.
  assert.deepEqual(await store.get(KEYS.queue, []), [{ type: 'чужое' }]);
  const stats = await queue.pending();
  assert.equal(stats.unknown, 1);
  assert.equal(stats.garbage, 0);
});

test('сутки наблюдений уезжают в течение суток, а не забываются', async () => {
  const { queue, server, advance } = await setup();
  const many = Array.from({ length: 12 }, (_, i) => envelope({ sku: `sku${String(i).padStart(6, '0')}` }));
  await queue.enqueue(many);
  server.state.up = false;
  advance(30);
  await queue.flush();
  assert.equal((await queue.pending()).total, 12);

  advance(6 * 60);
  server.state.up = true;
  assert.equal((await queue.flush()).sent, 12);
});

// Отправка идёт вне замка (иначе медленный HTTP задерживал бы запись наблюдений).
// Плата за это — то, что за время запроса очередь могла измениться, и запись старого
// снимка вернула бы удалённое или стёрла добавленное. Здесь проверяются оба случая
// (замечания ревью 30.11.2026).
function gatedFetch(server) {
  const state = { atPost: false, release: null };
  const gate = new Promise((resolve) => {
    state.release = resolve;
  });
  const fetch = async (url, init) => {
    state.atPost = true;
    await gate;
    return server.fetch(url, init);
  };
  return { state, fetch };
}

async function waitForPost(state) {
  for (let i = 0; i < 100 && !state.atPost; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!state.atPost) throw new Error('отправка не дошла до запроса');
}

test('конверты, добавленные во время отправки, не теряются', async () => {
  const { store, server } = await setup();
  const { state, fetch } = gatedFetch(server);
  const queue = createQueue({ store, fetch, now: () => new Date(Date.parse(TS)) });

  await queue.enqueue([envelope()]);
  const flushing = queue.flush();
  await waitForPost(state);
  await queue.enqueue([envelope({ sku: 'sku-late' })]);
  state.release();

  const result = await flushing;
  assert.equal(result.sent, 1, 'ушёл только тот конверт, который был в пачке');
  const left = await store.get(KEYS.queue, []);
  assert.equal(left.length, 1, 'добавленный во время запроса конверт остался');
  assert.equal(left[0].envelope.sku, 'sku-late');
});

test('отзыв во время отправки не воскрешает конверты', async () => {
  const { store, server } = await setup();
  const { state, fetch } = gatedFetch(server);
  const queue = createQueue({ store, fetch, now: () => new Date(Date.parse(TS)) });

  await queue.enqueue([envelope()]);
  const flushing = queue.flush();
  await waitForPost(state);
  // Так очередь выглядит после отзыва: consent.js делает clearAll и оставляет одну
  // задачу удаления. Наша запись по старому снимку вернула бы конверт обратно.
  await store.set(KEYS.queue, [{ type: 'revoke', install_h: 'fedcba9876543210', at: TS }]);
  state.release();
  await flushing;

  assert.deepEqual(await store.get(KEYS.queue, []), [
    { type: 'revoke', install_h: 'fedcba9876543210', at: TS },
  ]);
});

// Отзыв, пришедший ровно в момент записи конвертов, не должен оставить их в очереди:
// согласие проверяется не только до записи, но и после неё (замечание ревью 30.11.2026).
test('enqueue при снятом согласии ничего не кладёт в очередь', async () => {
  const { queue, store } = await setup();
  await store.set(KEYS.consent, { v: 1, state: 'denied', at: TS });

  assert.deepEqual(await queue.enqueue([envelope()]), { queued: 0, dropped: 0, refused: 'no_consent' });
  assert.equal((await store.get(KEYS.queue, []))?.length ?? 0, 0);

  // И задача удаления, которую согласие положило само, остаётся на месте.
  await store.set(KEYS.queue, [{ type: 'revoke', install_h: 'fedcba9876543210', at: TS }]);
  await queue.enqueue([envelope()]);
  assert.deepEqual(await store.get(KEYS.queue, []), [
    { type: 'revoke', install_h: 'fedcba9876543210', at: TS },
  ]);
});
