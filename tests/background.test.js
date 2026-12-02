import test from 'node:test';
import assert from 'node:assert/strict';

import { createStore, KEYS, STORAGE_PREFIX } from '../src/lib/storage.js';
import { grant, deny, revoke } from '../src/lib/consent.js';
import {
  createHandler, envelopeFromObservation, MESSAGE_PRODUCTS, MESSAGE_SEEN, MESSAGE_SEEN_CLEAR,
  MESSAGE_STATE, register,
} from '../src/background.js';
import { isoLocal, hourFromTs } from '../src/lib/time.js';
import { isEnvelope } from '../src/lib/envelope.js';
import { ALARM_FLUSH, FLUSH_PERIOD_MIN, PLATFORM_MATCH_PATTERN } from '../src/lib/config.js';

const ZONE = { zkey: 'lavka:108603@ucf3x0', gh5Coarse: 'ucf3x', source: 'depot' };
const NOW = new Date(2026, 10, 29, 21, 0, 3);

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
    snapshot() {
      return { ...bag };
    },
    bag,
  };
}

function product(sku, price = 13000, base = 14500) {
  return {
    shop: 'lavka',
    sku,
    priceMinor: price,
    baseMinor: base,
    unit: 'шт.',
    amountValue: 10,
    flags: ['discount:targeted_promo'],
  };
}

const SKU_A = '55ed76e6da8941c0bab1218787e45877000200010001';
const SKU_B = 'bfdbbe7d680a495a9dace14824938073000200020001';

async function grantedStore(initial = {}) {
  const area = fakeArea(initial);
  const store = createStore(area);
  await grant(store, '2026-11-29T21:00:00+03:00');
  return { area, store, handle: createHandler({ store, now: () => NOW }) };
}

// Без согласия ответ не должен зависеть от содержимого пачки: иначе по ответу
// можно было бы понять, что за товары человек смотрит.
test('без согласия пачка из одних битых товаров тоже даёт no_consent', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const handle = createHandler({ store, now: () => NOW });
  const broken = { ...product(SKU_A), sku: 'x' };

  assert.deepEqual(
    await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [broken] }),
    { ok: false, error: 'no_consent' },
  );
  assert.equal(area.snapshot()['fp:observations'], undefined);
});

test('батч без согласия не пишется вообще', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const handle = createHandler({ store, now: () => NOW });

  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  assert.deepEqual(reply, { ok: false, error: 'no_consent' });
  assert.equal(area.snapshot()['fp:observations'], undefined);
  assert.equal(area.snapshot()['fp:last_read'], undefined);
});

test('батч с согласием записывается, час берётся из ts', async () => {
  const { area, handle } = await grantedStore();
  const reply = await handle({
    type: MESSAGE_PRODUCTS,
    shop: 'lavka',
    zone: ZONE,
    products: [product(SKU_A), product(SKU_B, 11600, 12900)],
  });
  assert.deepEqual(reply, { ok: true, saved: 2, skipped: 0, repeat: 0 });

  const hour = hourFromTs(isoLocal(NOW));
  const bag = area.snapshot()['fp:observations'];
  assert.equal(Object.keys(bag).length, 2);
  assert.ok(Object.keys(bag).every((k) => k.endsWith(`|${hour}`)));

  const lastRead = area.snapshot()['fp:last_read'];
  assert.equal(lastRead.count, 2);
  assert.equal(lastRead.zkey, ZONE.zkey);
  assert.equal(lastRead.gh5Coarse, 'ucf3x');
  assert.equal(lastRead.hour, hour);
});

test('дедупликация: повторный заход в тот же час не удваивает записи', async () => {
  const { area, handle } = await grantedStore();
  const message = { type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] };

  await handle(message);
  await handle(message);
  await handle(message);

  assert.equal(Object.keys(area.snapshot()['fp:observations']).length, 1);
});

test('дедупликация: цена часа — первая увиденная, а не последняя (реш. 6.a)', async () => {
  // Решение 02.12.2026: цена часа фиксируется первым показом. Так же считает приёмник
  // (у него уникальность по тому же ключу), поэтому клиент и сервер совпадают, а повтор
  // в том же часу не уходит наружу вовсе.
  const { area, handle } = await grantedStore();
  const first = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A, 13000)] });
  const second = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A, 15000)] });

  assert.deepEqual(first, { ok: true, saved: 1, skipped: 0, repeat: 0 });
  assert.deepEqual(second, { ok: true, saved: 0, skipped: 0, repeat: 1 });

  const bag = area.snapshot()['fp:observations'];
  const keys = Object.keys(bag);
  assert.equal(keys.length, 1);
  assert.equal(bag[keys[0]].priceMinor, 13000, 'цена часа должна остаться первой');
});

test('повтор в том же часу не уходит в очередь и не обновляет «прочитано»', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store);
  const sent = [];
  const queue = { async enqueue(items) { sent.push(...items); }, async flush() { return { sent: 0 }; }, async pending() { return {}; } };
  const handle = createHandler({ store, queue, now: () => NOW });
  const message = { type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] };

  await handle(message);
  const lastReadAfterFirst = area.snapshot()['fp:last_read'];
  const queuedFirst = sent.length;
  assert.equal(queuedFirst, 1, 'первый показ должен дать один конверт');

  const reply = await handle(message);
  // Поля про очередь появляются только тогда, когда очередь подключена и пачка собиралась:
  // повтор в том же часу до очереди не доходит вовсе (реш. 3.A).
  assert.deepEqual(reply, { ok: true, saved: 0, skipped: 0, repeat: 1 });
  assert.equal(sent.length, queuedFirst, 'повтор не должен добавлять конверты');
  assert.deepEqual(area.snapshot()['fp:last_read'], lastReadAfterFirst, 'время «прочитано» не двигается');
});

test('счётчик живости: считает прочитанное за сегодня и начинается заново на другой день', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store);
  const today = createHandler({ store, now: () => new Date(2026, 11, 2, 10, 0, 3) });
  const tomorrow = createHandler({ store, now: () => new Date(2026, 11, 3, 9, 0, 3) });

  await today({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A), product(SKU_B)] });
  const first = area.snapshot()['fp:read_stats'];
  assert.equal(first.day, isoLocal(new Date(2026, 11, 2, 10, 0, 3)).slice(0, 10));
  assert.equal(first.count, 2);

  // Тот же час, тот же товар — повтор: счётчик не двигается.
  await today({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A), product(SKU_B)] });
  assert.equal(area.snapshot()['fp:read_stats'].count, 2);

  await tomorrow({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  const next = area.snapshot()['fp:read_stats'];
  assert.equal(next.day, isoLocal(new Date(2026, 11, 3, 9, 0, 3)).slice(0, 10));
  assert.equal(next.count, 1, 'на другой день счёт начинается заново');
});

test('дедупликация: другой час — другая запись', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, '2026-11-29T20:00:00+03:00');

  const at21 = createHandler({ store, now: () => new Date(2026, 10, 29, 21, 0, 3) });
  const at22 = createHandler({ store, now: () => new Date(2026, 10, 29, 22, 0, 3) });
  const message = { type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] };

  await at21(message);
  await at22(message);
  assert.equal(Object.keys(area.snapshot()['fp:observations']).length, 2);
});

test('дедупликация: разные зоны не схлопываются между собой', async () => {
  const { area, handle } = await grantedStore();
  await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  await handle({
    type: MESSAGE_PRODUCTS,
    shop: 'lavka',
    zone: { ...ZONE, zkey: 'lavka:2024052301@ucf3x0' },
    products: [product(SKU_A)],
  });
  assert.equal(Object.keys(area.snapshot()['fp:observations']).length, 2);
});

test('валидация: чужая площадка, битая зона, битый товар', async () => {
  const { handle } = await grantedStore();
  const base = { type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] };

  assert.deepEqual(await handle({ ...base, shop: 'ozon' }), { ok: false, error: 'unknown_shop' });
  assert.deepEqual(await handle({ ...base, zone: null }), { ok: false, error: 'bad_zone' });
  assert.deepEqual(await handle({ ...base, zone: { zkey: 'мусор', gh5Coarse: null } }), {
    ok: false,
    error: 'bad_zone',
  });
  assert.deepEqual(await handle({ ...base, zone: { zkey: ZONE.zkey, gh5Coarse: 'UC' } }), {
    ok: false,
    error: 'bad_zone',
  });
  assert.deepEqual(await handle({ ...base, products: [] }), { ok: false, error: 'bad_payload' });
  assert.deepEqual(await handle({ ...base, products: null }), { ok: false, error: 'bad_payload' });
  // Битые позиции больше не топят пачку (реш. 2a от 30.11.2026).
  assert.deepEqual(await handle({ ...base, products: [{ ...product(SKU_A), sku: 'x' }] }), {
    ok: true,
    saved: 0,
    skipped: 1,
    repeat: 0,
  });
  assert.deepEqual(await handle({ ...base, products: [{ ...product(SKU_A), priceMinor: 0 }] }), {
    ok: true,
    saved: 0,
    skipped: 1,
    repeat: 0,
  });
});

// Решение 1b от 30.11.2026: единица меры — только из закрытого списка.
test('валидация: мера не из закрытого списка — товар отброшен, остальные записаны', async () => {
  const { area, handle } = await grantedStore();
  const bad = { ...product(SKU_B), unit: 'без меры', amountValue: null };
  const ok = product(SKU_A);
  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [bad, ok] });

  assert.deepEqual(reply, { ok: true, saved: 1, skipped: 1, repeat: 0 });
  const bag = area.snapshot()['fp:observations'];
  assert.equal(Object.keys(bag).length, 1);
  assert.equal(Object.values(bag)[0].sku, SKU_A);
});

test('валидация: битый только один товар из пачки — остальные не теряются', async () => {
  const { area, handle } = await grantedStore();
  const many = Array.from({ length: 200 }, (_, i) => product(`sku${String(i).padStart(6, '0')}`));
  many[137] = { ...many[137], flags: 'не массив' };

  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: many });
  assert.deepEqual(reply, { ok: true, saved: 199, skipped: 1, repeat: 0 });
  assert.equal(Object.keys(area.snapshot()['fp:observations']).length, 199);
});

// Решение 2a от 30.11.2026: потолок не отвергает пачку, а усекает её — лишнее
// считается пропущенным, первые 500 сохраняются.
test('валидация: пачка длиннее потолка усекается, лишнее уходит в skipped', async () => {
  const { area, handle } = await grantedStore();
  const many = Array.from({ length: 501 }, (_, i) => product(`sku${String(i).padStart(6, '0')}`));
  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: many });

  assert.deepEqual(reply, { ok: true, saved: 500, skipped: 1, repeat: 0 });
  assert.equal(Object.keys(area.snapshot()['fp:observations']).length, 500);
  assert.equal(area.snapshot()['fp:last_read'].count, 500);
});

test('валидация: неизвестное сообщение и мусор', async () => {
  const { handle } = await grantedStore();
  assert.deepEqual(await handle({ type: 'fp:нет-такого' }), { ok: false, error: 'unknown_message' });
  assert.deepEqual(await handle(null), { ok: false, error: 'bad_message' });
  assert.deepEqual(await handle('строка'), { ok: false, error: 'bad_message' });
});

test('гонка: отзыв между проверкой согласия и записью — записи снимаются', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, '2026-11-29T21:00:00+03:00');

  // Ровно в момент записи наблюдений приходит отзыв (как в жизни — он вызовет clearAll).
  const nativeSet = area.set.bind(area);
  let triggered = false;
  area.set = async (items) => {
    if (!triggered && Object.prototype.hasOwnProperty.call(items, 'fp:observations')) {
      triggered = true;
      await nativeSet(items); // наша запись успевает лечь
      await deny(store, '2026-11-29T21:00:05+03:00'); // а следом — отказ
      return;
    }
    await nativeSet(items);
  };
  const handle = createHandler({ store, now: () => NOW });

  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'no_consent');
  assert.equal(area.snapshot()['fp:observations'], undefined);
  assert.equal(area.snapshot()['fp:last_read'], undefined);
});

// Тот же класс гонки, но через отзыв: revoke делает clearAll и оставляет задачу
// revoke. Проверяем, что компенсирующая проверка возвращает инвариант «после
// отзыва в хранилище только согласие и задача revoke», а install_h не теряется.
test('гонка: отзыв (revoke) между проверкой согласия и записью — записи снимаются', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, '2026-11-29T21:00:00+03:00');
  await store.set(KEYS.installH, 'h-abc123'); // соль уже была: отзыву есть что отзывать

  const nativeSet = area.set.bind(area);
  let triggered = false;
  area.set = async (items) => {
    if (!triggered && Object.prototype.hasOwnProperty.call(items, 'fp:observations')) {
      triggered = true;
      await nativeSet(items); // наша запись успевает лечь
      await revoke(store, '2026-11-29T21:00:05+03:00'); // а следом — отзыв
      return;
    }
    await nativeSet(items);
  };
  const handle = createHandler({ store, now: () => NOW });

  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'no_consent');

  const snap = area.snapshot();
  assert.equal(snap['fp:observations'], undefined);
  assert.equal(snap['fp:last_read'], undefined);
  assert.equal(snap['fp:salt'], undefined);
  assert.equal(snap['fp:consent'].state, 'revoked');
  assert.deepEqual(snap['fp:queue'].map((task) => task.type), ['revoke']);
  assert.equal(snap['fp:queue'][0].install_h, 'h-abc123');
  assert.deepEqual(Object.keys(snap).sort(), ['fp:consent', 'fp:queue']);
});

test('состояние для попапа: без согласия список пуст', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const handle = createHandler({ store, now: () => NOW });
  assert.deepEqual(await handle({ type: MESSAGE_STATE }), {
    ok: true,
    consent: false,
    lastRead: null,
    readStats: null,
    probe: [],
    list: [],
  });
});

// ── Замер имён запросов (реш. 2.a от 02.12.2026) ──────────────────────────────────────
// Имя пути — это то, что нужно один раз: без имени нельзя вписать в перехват адрес, по
// которому площадка отдаёт другой раздел каталога. Список копится до команды «Очистить»
// (так выбрано), поэтому проверяется и очистка.

test('замер: имена копятся, повтор не удваивается, известный адрес не берётся', async () => {
  const { handle } = await grantedStore();

  assert.deepEqual(await handle({ type: MESSAGE_SEEN, path: '/api/v1/providers/v1/catalog' }), {
    ok: true,
    saved: 1,
    count: 1,
  });
  assert.deepEqual(await handle({ type: MESSAGE_SEEN, path: '/api/v1/providers/v1/catalog' }), {
    ok: true,
    saved: 0,
  });
  // Известный адрес в замере смысла не имеет: он и так под перехватом.
  assert.deepEqual(await handle({ type: MESSAGE_SEEN, path: '/api/v1/providers/v1/product' }), {
    ok: true,
    saved: 0,
    known: true,
  });
  await handle({ type: MESSAGE_SEEN, path: '/api/v1/providers/v2/other-list' });

  const state = await handle({ type: MESSAGE_STATE });
  assert.deepEqual(state.probe, ['/api/v1/providers/v1/catalog', '/api/v1/providers/v2/other-list']);
});

test('замер: без согласия имя не записывается', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const handle = createHandler({ store, now: () => NOW });

  assert.deepEqual(await handle({ type: MESSAGE_SEEN, path: '/api/v1/providers/v1/catalog' }), {
    ok: false,
    error: 'no_consent',
  });
  assert.equal(area.snapshot()['fp:probe_paths'], undefined, 'до согласия в хранилище не должно появиться ничего');
  assert.deepEqual((await handle({ type: MESSAGE_STATE })).probe, []);
});

test('замер: строка со строкой параметров и не путь отвергаются', async () => {
  const { handle } = await grantedStore();

  for (const path of ['/api/v1/x?position[location][0]=37.6', 'api/v1/x', '/'.repeat(300), 42, null]) {
    const reply = await handle({ type: MESSAGE_SEEN, path });
    assert.equal(reply.ok, false, `приняли не путь: ${String(path).slice(0, 40)}`);
  }
  assert.deepEqual((await handle({ type: MESSAGE_STATE })).probe, []);
});

test('замер: «Очистить» стирает список, а не прячет его', async () => {
  const { area, handle } = await grantedStore();
  await handle({ type: MESSAGE_SEEN, path: '/api/v1/providers/v1/catalog' });

  assert.deepEqual(await handle({ type: MESSAGE_SEEN_CLEAR }), { ok: true, cleared: 1 });
  assert.equal(area.snapshot()['fp:probe_paths'], undefined);
  assert.deepEqual((await handle({ type: MESSAGE_STATE })).probe, []);
});

test('замер: отзыв согласия уносит и список имён', async () => {
  const { area, store, handle } = await grantedStore();
  await handle({ type: MESSAGE_SEEN, path: '/api/v1/providers/v1/catalog' });
  await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });

  await revoke(store, '2026-11-29T21:05:00+03:00');
  await store.clearAll();

  assert.equal(area.snapshot()['fp:probe_paths'], undefined, 'после отзыва имён быть не должно');
  assert.deepEqual((await handle({ type: MESSAGE_STATE })).probe, []);
});

test('состояние для попапа: с согласием отдаёт то, что прочитано', async () => {
  const { handle } = await grantedStore();
  await handle({
    type: MESSAGE_PRODUCTS,
    shop: 'lavka',
    zone: ZONE,
    products: [product(SKU_A), product(SKU_B, 11600, 12900)],
  });

  const state = await handle({ type: MESSAGE_STATE });
  assert.equal(state.ok, true);
  assert.equal(state.consent, true);
  assert.equal(state.list.length, 2);
  assert.deepEqual(state.list.map((o) => o.sku).sort(), [SKU_A, SKU_B].sort());
  // наружу из попапа уходит только ключ зоны, без координат
  assert.equal(state.lastRead.zkey, ZONE.zkey);
  assert.ok(!JSON.stringify(state).includes('55.111'));
});

test('состояние для попапа: после отзыва данных нет', async () => {
  const { store, handle } = await grantedStore();
  await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  await deny(store, '2026-11-29T21:10:00+03:00');

  const state = await handle({ type: MESSAGE_STATE });
  assert.equal(state.consent, false);
  assert.deepEqual(state.list, []);
});

test('отказ убирает и observations, и lastRead', async () => {
  const { area, store, handle } = await grantedStore();
  await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  assert.ok(area.snapshot()['fp:observations']);

  await deny(store, '2026-11-29T21:10:00+03:00');
  assert.equal(area.snapshot()['fp:observations'], undefined);
  assert.equal(area.snapshot()['fp:last_read'], undefined);
});

test('KEYS покрывают всё, что пишет background', () => {
  const keys = Object.values(KEYS);
  assert.ok(keys.includes('observations'));
  assert.ok(keys.includes('last_read'));
});

// Шаг 6: проводка «наблюдение → конверт → очередь». Здесь очередь подменена
// заглушкой: сама она проверяется в tests/queue.test.js, а тут важно, что
// наблюдение превращается в конверт по контракту §5 и уходит в очередь.
test('с очередью пачка превращается в конверты по контракту §5', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, '2026-11-29T21:00:00+03:00');
  const enqueued = [];
  const queue = {
    async enqueue(list) {
      enqueued.push(...list);
      return { queued: list.length, dropped: 0 };
    },
    async flush() {
      return { ok: true, sent: enqueued.length };
    },
  };
  const handle = createHandler({ store, now: () => NOW, queue });

  const reply = await handle({
    type: MESSAGE_PRODUCTS,
    shop: 'lavka',
    zone: ZONE,
    products: [product(SKU_A), product(SKU_B, 11600, 12900)],
  });
  assert.deepEqual(reply, { ok: true, saved: 2, skipped: 0, repeat: 0, queued: 2, sent: 2 });
  assert.equal(enqueued.length, 2);

  const hour = hourFromTs(isoLocal(NOW));
  for (const env of enqueued) {
    assert.equal(isEnvelope(env), true);
    assert.equal(Object.keys(env).length, 17);
    assert.equal(env.shop, 'lavka');
    assert.equal(env.zone, ZONE.zkey);
    assert.equal(env.gh5_coarse, 'ucf3x');
    assert.equal(env.channel, 'web');
    assert.equal(env.hour, hour);
    assert.equal(env.ts, isoLocal(NOW));
    // Чистой цены в POC нет: пара не образуется, механизм не выдумывается (§4.1).
    assert.equal(env.mode, null);
    assert.equal(env.pair_id, null);
    assert.equal(env.price_minor.clean, null);
    assert.equal(env.price_minor.catalog, null);
    // Псевдоним установки существует до первой отправки (§6).
    assert.match(env.install_h, /^[0-9a-f]{16}$/);
    assert.equal(env.day_n, 1);
    assert.equal(env.unit, 'шт.');
    assert.equal(env.amount_value, 10);
  }
  assert.equal(enqueued[0].price_minor.mine, 13000);
  assert.equal(enqueued[0].price_minor.base, 14500);
  assert.equal(enqueued[1].price_minor.mine, 11600);
});

test('без согласия конверты не собираются вовсе', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const enqueued = [];
  const queue = {
    async enqueue(list) {
      enqueued.push(...list);
    },
    async flush() {
      return { ok: true, sent: 0 };
    },
  };
  const handle = createHandler({ store, now: () => NOW, queue });

  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  assert.deepEqual(reply, { ok: false, error: 'no_consent' });
  assert.equal(enqueued.length, 0);
  assert.equal(area.snapshot()['fp:queue'], undefined);
});

// Чистая функция: конверт из наблюдения собирается без хранилища и без сети —
// поэтому её и проверяем отдельно, включая то, чего в конверте быть не должно.
test('конверт из наблюдения: ни адреса, ни координат, ни выдуманной пары', () => {
  const env = envelopeFromObservation({
    observation: {
      shop: 'lavka',
      sku: SKU_A,
      zkey: ZONE.zkey,
      gh5Coarse: ZONE.gh5Coarse,
      hour: '2026-11-29T21',
      ts: '2026-11-29T21:00:03+03:00',
      priceMinor: 13000,
      baseMinor: 14500,
      unit: 'шт.',
      amountValue: 10,
      flags: ['card_price'],
    },
    installH: '0123456789abcdef',
    dayN: 3,
    device: { os: 'android', browser: 'firefox' },
  });

  assert.ok(isEnvelope(env));
  assert.equal(env.install_h, '0123456789abcdef');
  assert.equal(env.day_n, 3);
  assert.deepEqual(env.device, { os: 'android', browser: 'firefox' });
  // Точки координат в конверте быть не может: в нём только ключ зоны и грубая ячейка.
  const json = JSON.stringify(env);
  assert.ok(!json.includes('55.1'), 'координаты не должны попадать в конверт');
  assert.ok(!/city|street|house|flat|домофон/i.test(json));
  assert.equal(envelopeFromObservation({ observation: null }), null);
});

// Отзыв во время записи — редкий, но настоящий случай: он делает `clearAll`, и после
// него в хранилище не должно остаться ничего, кроме согласия и задачи удаления.
// Соль и псевдоним установки, записанные нами в этот же момент, тоже уходят.
test('гонка: отзыв во время записи не оставляет в хранилище соль и псевдоним', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, '2026-11-29T21:00:00+03:00');
  const queue = {
    async enqueue() {},
    async flush() {
      return { ok: true, sent: 0 };
    },
  };

  const nativeSet = area.set.bind(area);
  let triggered = false;
  area.set = async (items) => {
    if (!triggered && Object.prototype.hasOwnProperty.call(items, 'fp:observations')) {
      triggered = true;
      await nativeSet(items);
      await revoke(store, '2026-11-29T21:00:05+03:00');
      return;
    }
    await nativeSet(items);
  };
  const handle = createHandler({ store, now: () => NOW, queue });

  const reply = await handle({ type: MESSAGE_PRODUCTS, shop: 'lavka', zone: ZONE, products: [product(SKU_A)] });
  assert.deepEqual(reply, { ok: false, error: 'no_consent' });

  const left = area.snapshot();
  for (const gone of ['fp:observations', 'fp:last_read', 'fp:salt', 'fp:install_key', 'fp:install_h', 'fp:day_start']) {
    assert.equal(left[gone], undefined, `${gone} должен быть удалён вместе с отзывом`);
  }
  // Задача удаления при этом уносит псевдоним на сервер: строки там уже есть (§7).
  assert.equal(left['fp:consent'].state, 'revoked');
  assert.equal(left['fp:queue'].length, 1);
  assert.equal(left['fp:queue'][0].type, 'revoke');
  assert.match(left['fp:queue'][0].install_h, /^[0-9a-f]{16}$/);
});

test('register ставит будильник отправки и слушает только его', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const created = [];
  let onAlarm = null;
  const alarms = {
    create: (name, options) => created.push({ name, options }),
    get: async () => null,
    onAlarm: {
      addListener: (fn) => {
        onAlarm = fn;
      },
    },
  };
  let started = 0;
  const runtime = {
    onMessage: { addListener: () => {} },
    onStartup: {
      addListener: () => {
        started += 1;
      },
    },
    onInstalled: {
      addListener: () => {
        started += 1;
      },
    },
  };
  const flushed = [];
  const queue = {
    async enqueue() {},
    async flush() {
      flushed.push(1);
      return { ok: true, sent: 0 };
    },
  };

  register(runtime, { store, queue, alarms, log: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(created.length, 1, 'будильник ставится один раз');
  assert.equal(created[0].name, ALARM_FLUSH);
  assert.equal(created[0].options.periodInMinutes, FLUSH_PERIOD_MIN);
  assert.equal(started, 2, 'подписаны на старт и на установку');

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  onAlarm({ name: ALARM_FLUSH });
  await tick();
  assert.equal(flushed.length, 1, 'будильник отправки отправляет');
  onAlarm({ name: 'чужой-будильник' });
  await tick();
  assert.equal(flushed.length, 1, 'чужой будильник отправку не запускает');
});

// Отзыв согласия и очередь: обещание «данные удалены» не имеет права ждать будильника.
//
// Дефект, найденный стендом 01.12.2026: кнопка «отозвать» кладёт задачу в очередь, а
// очередь отправляется будильником раз в 15 минут. Человеку при этом показано «удалено N
// наблюдений», а на сервере строки лежат ещё четверть часа. Тесты ниже проверяют, что
// появление задачи удаления поднимает отправку сразу и что чужое изменение хранилища её
// не поднимает (иначе service worker просыпался бы на каждую запись наблюдений).

function registerWithStorage({ flushed }) {
  let onStorageChange = null;
  const runtime = {
    onMessage: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onInstalled: { addListener: () => {} },
  };
  const storage = {
    onChanged: {
      addListener: (fn) => {
        onStorageChange = fn;
      },
    },
  };
  const queue = {
    async enqueue() {},
    async flush() {
      flushed.push(1);
      return { ok: true, sent: 0 };
    },
  };
  return { runtime, storage, queue, listener: () => onStorageChange };
}

test('отзыв: реальная задача удаления поднимает отправку сразу, а не по будильнику', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, new Date().toISOString());
  await store.set(KEYS.installH, 'b'.repeat(16));

  const flushed = [];
  const { runtime, storage, queue, listener } = registerWithStorage({ flushed });
  register(runtime, { store, queue, alarms: null, storage, log: () => {} });
  const onStorageChange = listener();
  assert.equal(typeof onStorageChange, 'function', 'service worker не подписан на изменения хранилища');

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  // Так это выглядит для браузера: старая очередь и новая, после нажатия кнопки.
  const before = (await area.get(`${STORAGE_PREFIX}${KEYS.queue}`) ?? {})[`${STORAGE_PREFIX}${KEYS.queue}`] ?? null;
  await revoke(store, new Date().toISOString());
  const after = (await area.get(`${STORAGE_PREFIX}${KEYS.queue}`))[`${STORAGE_PREFIX}${KEYS.queue}`];
  assert.equal(after[0].type, 'revoke', 'отзыв обязан оставить в очереди задачу удаления');

  onStorageChange({ [`${STORAGE_PREFIX}${KEYS.queue}`]: { oldValue: before, newValue: after } }, 'local');
  await tick();
  assert.equal(flushed.length, 1, 'появление задачи удаления обязано поднять отправку сразу');

  // Запись наблюдений отправку отсюда не поднимает: её поднимает сама запись пачки, иначе
  // service worker просыпался бы на каждое движение по странице.
  onStorageChange({ [`${STORAGE_PREFIX}${KEYS.observations}`]: { newValue: { 'lavka:x@ucf3x0': {} } } }, 'local');
  await tick();
  assert.equal(flushed.length, 1);

  // Чужая область хранения (например, sync) не наша забота.
  onStorageChange({ [`${STORAGE_PREFIX}${KEYS.queue}`]: { newValue: after } }, 'sync');
  await tick();
  assert.equal(flushed.length, 1);

  // Очередь без задачи удаления — не повод просыпаться.
  onStorageChange({ [`${STORAGE_PREFIX}${KEYS.queue}`]: { newValue: [{ type: 'envelope', envelope: {} }] } }, 'local');
  await tick();
  assert.equal(flushed.length, 1);
});

test('отзыв: без задачи удаления отправка не поднимается, даже если очередь изменилась', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const flushed = [];
  const { runtime, storage, queue, listener } = registerWithStorage({ flushed });
  register(runtime, { store, queue, alarms: null, storage, log: () => {} });
  const onStorageChange = listener();

  for (const newValue of [null, 'не массив', [], [{ type: 'envelope' }], [undefined]]) {
    onStorageChange({ [`${STORAGE_PREFIX}${KEYS.queue}`]: { newValue } }, 'local');
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(flushed.length, 0);
});

// Онбординг (реш. 1.a от 02.12.2026): после установки открывается страница настроек.
//
// Причина в том, что согласие даётся только там, а страница магазина его не спрашивает
// (сделано намеренно — плашки на чужом сайте нет). Владелец 02.12.2026 поставил расширение
// и не увидел ни одного вопроса: «никакого согласия не запросилось». Иконка в Chrome
// открывает попап, а не настройки, поэтому после установки человека надо туда привести.
//
// Второе условие — отметка в хранилище (найдено пробником на живом Chrome 02.12.2026):
// распакованная сборка считается установленной заново при КАЖДОМ запуске браузера, и одной
// причины \`install\` не хватает — вкладка открывалась бы каждый день. Одним тестом проверено
// и обратное: на обновлении вкладка не открывается вовсе, иначе каждый выпуск швырял бы
// в лицо постороннюю вкладку.

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function installHarness({ openOptionsPage = null } = {}) {
  const calls = [];
  let onInstalled = null;
  let onStartup = null;
  const runtime = {
    onMessage: { addListener: () => {} },
    onStartup: {
      addListener: (fn) => {
        onStartup = fn;
      },
    },
    onInstalled: {
      addListener: (fn) => {
        onInstalled = fn;
      },
    },
  };
  if (openOptionsPage) runtime.openOptionsPage = openOptionsPage;
  const alarms = { create: () => {}, get: async () => ({ name: ALARM_FLUSH }), onAlarm: { addListener: () => {} } };
  return {
    runtime,
    alarms,
    calls,
    install: (details) => onInstalled(details),
    startup: () => onStartup(),
  };
}

function onboarding({ store = createStore(fakeArea()), openOptionsPage } = {}) {
  const harness = installHarness({ openOptionsPage: () => { harness.calls.push("settings"); } });
  register(harness.runtime, { store, queue: null, alarms: harness.alarms, log: () => {} });
  return { harness, store };
}

test("онбординг: при установке расширение само открывает страницу настроек", async () => {
  const area = fakeArea();
  const { harness, store } = onboarding({ store: createStore(area) });

  assert.equal(harness.calls.length, 0, "установка ещё не случилась, а настройки уже открыты");
  harness.install({ reason: "install" });
  await tick();
  assert.deepEqual(harness.calls, ["settings"], "после установки настройки обязаны открыться");
  assert.equal(await store.get(KEYS.onboarded, false), true, "отметка «уже пригласили» не поставлена");
});

test("онбординг: приглашаем один раз — второй запуск вкладку не открывает", async () => {
  const { harness } = onboarding();

  // Так это и выглядит у человека с распакованной сборкой: Chrome считает установкой
  // каждый запуск браузера. Вкладка должна открыться ровно один раз.
  for (let i = 0; i < 3; i += 1) {
    harness.install({ reason: "install" });
    await tick();
  }
  assert.deepEqual(harness.calls, ["settings"], "вкладка открылась больше одного раза");
});

test("онбординг: отзыв согласия чистит отметку, и следующее приглашение снова открывает вкладку", async () => {
  const area = fakeArea();
  const store = createStore(area);
  const { harness } = onboarding({ store });

  harness.install({ reason: "install" });
  await tick();
  assert.equal(harness.calls.length, 1);

  // Отзыв удаляет ВСЕ наши ключи (clearAll) — вместе с отметкой. Это правильно: отметка
  // не данные о человеке, а память о показанной двери, и «мы уже приглашали» после
  // очистки хранилища неправдой быть не может.
  await store.clearAll();
  harness.install({ reason: "install" });
  await tick();
  assert.equal(harness.calls.length, 2, "после очистки хранилища приглашение должно повториться");
});

test("онбординг: на обновлении и на старте браузера настройки не открываются", async () => {
  const { harness } = onboarding();

  // Причина обновления, обновление браузера и событие без подробностей — вкладка была бы
  // помехой поверх того, чем человек занят.
  for (const details of [{ reason: "update" }, { reason: "chrome_update" }, { reason: "shared_module_update" }, {}]) {
    harness.install(details);
    await tick();
  }
  harness.startup();
  await tick();
  assert.deepEqual(harness.calls, [], "вкладка настроек открылась не на установке");

  // И только установка — повод.
  harness.install({ reason: "install" });
  await tick();
  assert.deepEqual(harness.calls, ["settings"]);
});

test("онбординг: без openOptionsPage и при его ошибке установка не ломается", async () => {
  // Браузер без этого вызова (или заглушка в тесте) — не повод падать.
  const without = installHarness();
  register(without.runtime, { store: createStore(fakeArea()), queue: null, alarms: without.alarms, log: () => {} });
  without.install({ reason: "install" });
  await tick();

  // Синхронный отказ: например, «This function must be called during a user gesture».
  const logged = [];
  const throwing = installHarness({
    openOptionsPage: () => {
      throw new Error("нет жеста пользователя");
    },
  });
  register(throwing.runtime, {
    store: createStore(fakeArea()),
    queue: null,
    alarms: throwing.alarms,
    log: (...args) => logged.push(args.join(" ")),
  });
  throwing.install({ reason: "install" });
  await tick();
  assert.equal(logged.length, 1, "отказ открыть настройки должен попасть в журнал");
  assert.match(logged[0], /страница настроек не открылась/);

  // Асинхронный отказ (Chrome возвращает промис) — тоже только журнал, без необработанного
  // отказа промиса, который в service worker шумит в консоли расширения.
  const rejected = [];
  const failing = installHarness({ openOptionsPage: () => Promise.reject(new Error("вкладку закрыли")) });
  register(failing.runtime, {
    store: createStore(fakeArea()),
    queue: null,
    alarms: failing.alarms,
    log: (...args) => rejected.push(args.join(" ")),
  });
  failing.install({ reason: "install" });
  await tick();
  await tick();
  assert.equal(rejected.length, 1, "отказ промиса должен попасть в журнал");
  assert.match(rejected[0], /страница настроек не открылась/);
});


// Попап — вторая дверь на ту же страницу (реш. 1.a). Проверка статическая: разметку
// без браузера не запустить, но «кнопка исчезла из попапа» — ровно тот дефект, который
// иначе не заметит ни один тест, а человек упрётся в ту же стену.
test('попап: есть кнопка «Настройки», и она зовёт openOptionsPage', async () => {
  const { readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  const html = await readFile(path.join(root, 'src', 'popup', 'popup.html'), 'utf8');
  const js = await readFile(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');

  assert.match(html, /id="settings-btn"/, 'в попапе нет кнопки настроек');
  assert.match(html, />[^<]*Настройки[^<]*</, 'кнопка настроек без подписи «Настройки»');
  assert.match(js, /openOptionsPage/, 'кнопка настроек никуда не ведёт');
  assert.match(js, /wireSettings\(\)/, 'обработчик кнопки настроек не подключён');
});

// Вставка в уже открытые вкладки (реш. 1.b от 02.12.2026).
//
// Живая проверка 02.12.2026: владелец поставил расширение, дал согласие, пошёл в Лавку —
// а вкладка была открыта РАНЬШЕ, и content-скриптов в ней нет (их вставляет браузер при
// загрузке документа). В попапе при этом «согласие: дано» и «Товаров 0»: человек видит
// «расширение не работает» вместо «перезагрузите страницу». Поэтому после согласия
// расширение вставляет скрипты само — в те вкладки площадки, что уже открыты.
function injectHarness({ tabsList = [{ id: 7 }, { id: 8 }], failingTabs = [] } = {}) {
  const calls = [];
  const queries = [];
  const logs = [];
  let onStorageChange = null;
  const runtime = {
    onMessage: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onInstalled: { addListener: () => {} },
  };
  const storage = {
    onChanged: {
      addListener: (fn) => {
        onStorageChange = fn;
      },
    },
  };
  const tabs = {
    query: async (filter) => {
      queries.push(filter);
      return tabsList;
    },
  };
  const scripting = {
    executeScript: async (options) => {
      calls.push(options);
      if (failingTabs.includes(options.target.tabId)) throw new Error('нет доступа к вкладке');
    },
  };
  return {
    runtime,
    storage,
    tabs,
    scripting,
    calls,
    queries,
    logs,
    change: (changes, area = 'local') => onStorageChange(changes, area),
    log: (...args) => logs.push(args.join(' ')),
  };
}

function consentChange(from, to) {
  return {
    [`${STORAGE_PREFIX}${KEYS.consent}`]: {
      oldValue: from === null ? undefined : { state: from },
      newValue: { state: to },
    },
  };
}

test('вставка в открытые вкладки: после согласия скрипты ставятся в уже открытые вкладки лавки', async () => {
  const store = createStore(fakeArea());
  await grant(store, NOW.toISOString());
  const harness = injectHarness();
  register(harness.runtime, {
    store,
    queue: null,
    alarms: null,
    storage: harness.storage,
    scripting: harness.scripting,
    tabs: harness.tabs,
    log: harness.log,
  });

  harness.change(consentChange('unset', 'granted'));
  await tick();

  // Вкладки ищутся по тому же шаблону, что стоит в манифесте, — иначе поиск молча
  // промахнётся мимо нужных вкладок и «согласие дано, товаров ноль» вернётся.
  assert.deepEqual(harness.queries, [{ url: PLATFORM_MATCH_PATTERN }], 'вкладки искали не по адресу площадки');
  assert.deepEqual(
    harness.calls.map((c) => [c.target.tabId, c.files[0], c.world ?? 'ISOLATED']),
    [
      [7, 'src/content/bridge.js', 'MAIN'],
      [7, 'src/content/loader.js', 'ISOLATED'],
      [8, 'src/content/bridge.js', 'MAIN'],
      [8, 'src/content/loader.js', 'ISOLATED'],
    ],
    'мост обязан идти в главный мир, загрузчик — в изолированный, и оба в каждую вкладку',
  );
});

test('вставка в открытые вкладки: без согласия не вставляем ничего', async () => {
  for (const [from, to] of [[null, 'unset'], ['unset', 'denied'], ['granted', 'revoked']]) {
    const store = createStore(fakeArea());
    if (from === 'granted') await grant(store, NOW.toISOString());
    const harness = injectHarness();
    register(harness.runtime, {
      store,
      queue: null,
      alarms: null,
      storage: harness.storage,
      scripting: harness.scripting,
      tabs: harness.tabs,
      log: harness.log,
    });

    harness.change(consentChange(from, to));
    await tick();
    assert.equal(harness.queries.length, 0, `вкладки искали при состоянии «${to}»`);
    assert.equal(harness.calls.length, 0, `вставка была при состоянии «${to}»`);
  }
});

test('вставка в открытые вкладки: повторная запись согласия не вставляет второй раз', async () => {
  const store = createStore(fakeArea());
  await grant(store, NOW.toISOString());
  const harness = injectHarness();
  register(harness.runtime, {
    store,
    queue: null,
    alarms: null,
    storage: harness.storage,
    scripting: harness.scripting,
    tabs: harness.tabs,
    log: harness.log,
  });

  harness.change(consentChange('granted', 'granted'));
  await tick();
  assert.equal(harness.calls.length, 0, 'вставка повторилась на перезаписи того же согласия');

  // А вот переход из «не задано» в «дано» — повод.
  harness.change(consentChange('unset', 'granted'));
  await tick();
  assert.equal(harness.calls.length, 4, 'переход в «дано» обязан вставить скрипты в обе вкладки');
});

test('вставка в открытые вкладки: сбой в одной вкладке не мешает остальным и виден в журнале', async () => {
  const store = createStore(fakeArea());
  await grant(store, NOW.toISOString());
  const harness = injectHarness({
    tabsList: [{ id: 1 }, { id: 'нет-числа' }, { id: 2 }],
    failingTabs: [1],
  });
  register(harness.runtime, {
    store,
    queue: null,
    alarms: null,
    storage: harness.storage,
    scripting: harness.scripting,
    tabs: harness.tabs,
    log: harness.log,
  });

  harness.change(consentChange('unset', 'granted'));
  await tick();

  assert.deepEqual(
    harness.calls.filter((c) => c.files[0] === 'src/content/loader.js').map((c) => c.target.tabId),
    [2],
    'вторая вкладка должна быть обработана, несмотря на сбой в первой',
  );
  assert.equal(harness.logs.length, 1, 'сбой обязан попасть в журнал');
  assert.match(harness.logs[0], /вставка в открытую вкладку не удалась/);
});

test('вставка в открытые вкладки: без API scripting или tabs расширение работает как раньше', async () => {
  const store = createStore(fakeArea());
  await grant(store, NOW.toISOString());
  const harness = injectHarness();
  // Так выглядит браузер без scripting API (или стенд, который его не даёт):
  // ошибки нет, вставки нет, человек перезагрузит страницу руками.
  register(harness.runtime, { store, queue: null, alarms: null, storage: harness.storage, log: harness.log });
  harness.change(consentChange('unset', 'granted'));
  await tick();
  assert.equal(harness.queries.length, 0);

  // И если сам поиск вкладок падает (окно закрыли ровно в этот момент) — тоже не беда.
  const broken = injectHarness();
  broken.tabs.query = async () => {
    throw new Error('окно закрыто');
  };
  register({ ...broken.runtime }, {
    store,
    queue: null,
    alarms: null,
    storage: broken.storage,
    scripting: broken.scripting,
    tabs: broken.tabs,
    log: broken.log,
  });
  broken.change(consentChange('unset', 'granted'));
  await tick();
  assert.equal(broken.calls.length, 0);
  assert.match(broken.logs.join(' '), /список открытых вкладок не получен/);
});
