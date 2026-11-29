import test from 'node:test';
import assert from 'node:assert/strict';

import { createStore, KEYS } from '../src/lib/storage.js';
import {
  CONSENT_STATES,
  readStatus,
  grant,
  deny,
  isCollecting,
  revoke,
  pendingRevoke,
} from '../src/lib/consent.js';
import { createHandler } from '../src/background.js';

const AT = '2026-01-01T00:00:00.000Z';

// Фейковый storage area: get(null) отдаёт весь «мешок», get(key) — {key: value} или {}.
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
  };
}

function makeStore(initial = {}) {
  return createStore(fakeArea(initial));
}

test('CONSENT_STATES: четыре состояния', () => {
  assert.deepEqual(CONSENT_STATES, ['unset', 'granted', 'denied', 'revoked']);
});

test('свежий store → readStatus unset, isCollecting false', async () => {
  const store = makeStore();
  assert.equal(await readStatus(store), 'unset');
  assert.equal(await isCollecting(store), false);
});

test('grant → granted, isCollecting true', async () => {
  const store = makeStore();
  const entry = await grant(store, AT);
  assert.deepEqual(entry, { v: 1, state: 'granted', at: AT });
  assert.equal(await readStatus(store), 'granted');
  assert.equal(await isCollecting(store), true);
});

test('deny → denied, isCollecting false', async () => {
  const store = makeStore();
  await deny(store, AT);
  assert.equal(await readStatus(store), 'denied');
  assert.equal(await isCollecting(store), false);
});

test('revoke: удаляет наблюдения, оставляет только consent и revoke-задачу', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await store.set(KEYS.queue, [{ type: 'envelope' }, { type: 'envelope' }, { type: 'revoke' }]);
  await store.set(KEYS.lastProduct, { shop: 'lavka', product: { sku: 'x' } });
  await store.set(KEYS.address, { lat: 55.7558, lon: 37.6173 });
  await store.set(KEYS.zone, { zkey: 'lavka:108603@ucf3x0' });
  await store.set(KEYS.salt, 'произвольная соль');
  await store.set(KEYS.installKey, 'ключ устройства');
  await area.set({ 'other:key': 'чужие данные' });

  const result = await revoke(store, AT);
  assert.equal(result.observations, 3); // два envelope + last_product
  assert.equal(result.removedKeys, 7); // consent, queue, last_product, address, zone, salt, install_key
  assert.equal(result.installH, null); // соли не было → серверных строк нет

  const bag = area.snapshot();
  assert.deepEqual(Object.keys(bag).sort(), ['fp:consent', 'fp:queue', 'other:key']);
  assert.deepEqual(bag['fp:consent'], { v: 1, state: 'revoked', at: AT });
  assert.deepEqual(bag['fp:queue'], [{ type: 'revoke', install_h: null, at: AT }]);
  assert.equal(bag['other:key'], 'чужие данные');

  assert.equal(await isCollecting(store), false);
  assert.deepEqual(await pendingRevoke(store), { type: 'revoke', install_h: null, at: AT });
});

test('revoke: install_h из хранилища уходит в задачу', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await store.set(KEYS.installH, 'h-abc123');

  const result = await revoke(store, AT);
  assert.equal(result.installH, 'h-abc123');
  assert.deepEqual(area.snapshot()['fp:queue'], [{ type: 'revoke', install_h: 'h-abc123', at: AT }]);
  assert.deepEqual(await pendingRevoke(store), { type: 'revoke', install_h: 'h-abc123', at: AT });
});

test('revoke: без install_h в задаче null', async () => {
  const store = makeStore();
  await grant(store, AT);
  const result = await revoke(store, AT);
  assert.equal(result.installH, null);
  assert.deepEqual(await pendingRevoke(store), { type: 'revoke', install_h: null, at: AT });
});

test('revoke: повторный отзыв сохраняет install_h из висящей задачи', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await store.set(KEYS.installH, 'h');

  const first = await revoke(store, AT);
  assert.equal(first.installH, 'h');
  assert.deepEqual(area.snapshot()['fp:queue'], [{ type: 'revoke', install_h: 'h', at: AT }]);

  // KEYS.installH уже стёрт первым отзывом; настоящий install_h берём из очереди.
  const second = await revoke(store, AT);
  assert.equal(second.installH, 'h');
  assert.deepEqual(area.snapshot()['fp:queue'], [{ type: 'revoke', install_h: 'h', at: AT }]);
  assert.deepEqual(await pendingRevoke(store), { type: 'revoke', install_h: 'h', at: AT });
});

test('revoke: без install_h повторный отзыв оставляет null', async () => {
  const store = makeStore();
  await grant(store, AT);

  const first = await revoke(store, AT);
  assert.equal(first.installH, null);

  const second = await revoke(store, AT);
  assert.equal(second.installH, null);
  assert.deepEqual(await pendingRevoke(store), { type: 'revoke', install_h: null, at: AT });
});

test('revoke: повторный вызов не бросает, observations 0', async () => {
  const store = makeStore();
  await revoke(store, AT);
  const again = await revoke(store, AT);
  assert.equal(again.observations, 0);
});

test('revoke: повторный отзыв поверх накопленных данных', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await revoke(store, AT); // первый отзыв на пустом хранилище
  await grant(store, AT); // согласие снова дано (revoke-задачу grant не трогает)
  await store.set(KEYS.queue, [{ type: 'envelope' }]); // перезаписываем очередь наблюдением
  await store.set(KEYS.lastProduct, { shop: 'lavka', product: { sku: 'y' } });

  const result = await revoke(store, AT);
  assert.equal(result.observations, 2);

  const bag = area.snapshot();
  assert.deepEqual(Object.keys(bag).sort(), ['fp:consent', 'fp:queue']);
  assert.deepEqual(bag['fp:consent'], { v: 1, state: 'revoked', at: AT });
  assert.deepEqual(bag['fp:queue'], [{ type: 'revoke', install_h: null, at: AT }]);
});

test('grant: не снимает висящую задачу revoke', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await store.set(KEYS.installH, 'h');
  await revoke(store, AT);

  await grant(store, AT);
  assert.deepEqual(area.snapshot()['fp:queue'], [{ type: 'revoke', install_h: 'h', at: AT }]);
  assert.equal(await pendingRevoke(store).then((t) => t && t.install_h), 'h');
});

test('grant: очередь не трогает (envelope и revoke остаются как есть)', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await store.set(KEYS.queue, [
    { type: 'envelope', id: 1 },
    { type: 'revoke', install_h: 'h' },
  ]);

  await grant(store, AT);
  assert.deepEqual(area.snapshot()['fp:queue'], [
    { type: 'envelope', id: 1 },
    { type: 'revoke', install_h: 'h' },
  ]);
});

test('deny: удаляет envelope и lastProduct, оставляет запись согласия', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await store.set(KEYS.queue, [{ type: 'envelope', id: 1 }, { type: 'revoke' }]);
  await store.set(KEYS.lastProduct, { shop: 'lavka', product: { sku: 'z' } });

  const entry = await deny(store, AT);
  assert.deepEqual(entry, { v: 1, state: 'denied', at: AT });

  const bag = area.snapshot();
  assert.deepEqual(bag['fp:consent'], { v: 1, state: 'denied', at: AT });
  assert.equal('fp:last_product' in bag, false);
  assert.deepEqual(bag['fp:queue'], [{ type: 'revoke' }]); // наблюдения стёрты, revoke не наш
  assert.equal(await readStatus(store), 'denied');
});

test('pendingRevoke: пусто → null', async () => {
  const store = makeStore();
  assert.equal(await pendingRevoke(store), null);
});

const VALID = {
  type: 'fp:product',
  shop: 'lavka',
  product: { sku: 'sku-1', priceMinor: 19900, unit: 'шт', promoFlags: [] },
};

test('background: без согласия нет записи и ответ no_consent', async () => {
  const area = fakeArea();
  const store = createStore(area);
  const handle = createHandler({ store });

  const res = await handle(VALID);
  assert.deepEqual(res, { ok: false, error: 'no_consent' });
  assert.equal('fp:last_product' in area.snapshot(), false);
});

test('background: после отзыва нет записи и ответ no_consent', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await revoke(store, AT);
  const handle = createHandler({ store });

  const res = await handle(VALID);
  assert.deepEqual(res, { ok: false, error: 'no_consent' });
  assert.equal('fp:last_product' in area.snapshot(), false);
});

test('background: после deny нет записи и ответ no_consent', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await deny(store, AT);
  const handle = createHandler({ store });

  const res = await handle(VALID);
  assert.deepEqual(res, { ok: false, error: 'no_consent' });
  assert.equal('fp:last_product' in area.snapshot(), false);
});

test('background: после grant пишет last_product и отвечает ok', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  const handle = createHandler({ store });

  const res = await handle(VALID);
  assert.deepEqual(res, { ok: true });

  const saved = area.snapshot()['fp:last_product'];
  assert.equal(saved.shop, 'lavka');
  assert.equal(saved.product.sku, 'sku-1');
});

test('background: гонка — отзыв между проверкой согласия и записью', async () => {
  const area = fakeArea();
  const base = createStore(area);
  await grant(base, AT);

  // Фейковый store: прямо перед записью last_product переводим согласие в
  // revoked — как будто отзыв пришёл ровно в await между isCollecting и set.
  let race = true;
  const store = {
    get: (...args) => base.get(...args),
    remove: (...args) => base.remove(...args),
    async set(key, value) {
      if (race && key === KEYS.lastProduct) {
        race = false;
        await base.set(KEYS.consent, { v: 1, state: 'revoked', at: AT });
      }
      return base.set(key, value);
    },
  };

  const handle = createHandler({ store });
  const res = await handle(VALID);
  assert.deepEqual(res, { ok: false, error: 'no_consent' });
  assert.equal('fp:last_product' in area.snapshot(), false);
});
