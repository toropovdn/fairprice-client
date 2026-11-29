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
  await store.set(KEYS.observations, {
    'lavka|sku-x|lavka:108603@ucf3x0|2026-01-01T00': { sku: 'sku-x', priceMinor: 13000 },
  });
  await store.set(KEYS.address, { lat: 55.7558, lon: 37.6173 });
  await store.set(KEYS.zone, { zkey: 'lavka:108603@ucf3x0' });
  await store.set(KEYS.salt, 'произвольная соль');
  await store.set(KEYS.installKey, 'ключ устройства');
  await area.set({ 'other:key': 'чужие данные' });

  const result = await revoke(store, AT);
  assert.equal(result.observations, 3); // два envelope + одна запись в observations
  assert.equal(result.removedKeys, 7); // consent, queue, observations, address, zone, salt, install_key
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
  await store.set(KEYS.observations, { 'lavka|sku-y|lavka:108603@ucf3x0|2026-01-01T00': { sku: 'sku-y' } });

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

test('deny: удаляет envelope, наблюдения и lastRead, оставляет запись согласия', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, AT);
  await store.set(KEYS.queue, [{ type: 'envelope', id: 1 }, { type: 'revoke' }]);
  await store.set(KEYS.observations, { 'lavka|sku-z|lavka:108603@ucf3x0|2026-01-01T00': { sku: 'sku-z' } });
  await store.set(KEYS.lastRead, { zkey: 'lavka:108603@ucf3x0' });

  const entry = await deny(store, AT);
  assert.deepEqual(entry, { v: 1, state: 'denied', at: AT });

  const bag = area.snapshot();
  assert.deepEqual(bag['fp:consent'], { v: 1, state: 'denied', at: AT });
  assert.equal('fp:observations' in bag, false);
  assert.equal('fp:last_read' in bag, false);
  assert.deepEqual(bag['fp:queue'], [{ type: 'revoke' }]); // наблюдения стёрты, revoke не наш
  assert.equal(await readStatus(store), 'denied');
});

test('pendingRevoke: пусто → null', async () => {
  const store = makeStore();
  assert.equal(await pendingRevoke(store), null);
});
