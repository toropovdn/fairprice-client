import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { createStore, KEYS } from '../src/lib/storage.js';
import { INSTALL_H_HEX, dayNumber, hmacHex, installHash, isInstallH, randomHex } from '../src/lib/identity.js';
import { isoLocal } from '../src/lib/time.js';

const TS = '2026-11-30T21:00:03+03:00';
const HEX32 = /^[0-9a-f]{64}$/;

function fakeArea() {
  const bag = {};
  return {
    async get(key) {
      if (key === null || key === undefined) return { ...bag };
      return Object.prototype.hasOwnProperty.call(bag, key) ? { [key]: bag[key] } : {};
    },
    async set(items) {
      Object.assign(bag, items);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete bag[k];
    },
    bag,
  };
}

function setup() {
  const area = fakeArea();
  return { area, store: createStore(area) };
}

test('псевдоним установки: 16 hex-знаков, соль и ключ — по 32 байта', async () => {
  const { area, store } = await setup();
  const h = await installHash(store);

  assert.ok(isInstallH(h), `install_h должен быть ${INSTALL_H_HEX} hex-знаков, получено ${h}`);
  assert.equal(h.length, INSTALL_H_HEX);
  assert.match(area.bag['fp:salt'], HEX32);
  assert.match(area.bag['fp:install_key'], HEX32);
  assert.ok(!h.startsWith(area.bag['fp:salt'].slice(0, INSTALL_H_HEX)), 'псевдоним не должен быть началом соли');
});

// HMAC необратим: по псевдониму нельзя вернуть соль, поэтому соль и остаётся
// на устройстве, а наружу уходит только результат.
test('псевдоним не меняется при повторном вызове, соль не перегенерируется', async () => {
  const { area, store } = await setup();
  const first = await installHash(store);
  const salt = area.bag['fp:salt'];
  const second = await installHash(store);

  assert.equal(second, first);
  assert.equal(area.bag['fp:salt'], salt);
});

test('две установки дают разные псевдонимы', async () => {
  const a = await setup();
  const b = await setup();
  assert.notEqual(await installHash(a.store), await installHash(b.store));
});

// Независимая сверка: считаем HMAC сами через node:crypto, а не той же функцией.
// Тест на «сам с собой сойдётся» ничего не доказывает — эталон обязан быть извне.
test('HMAC-SHA-256 совпадает с независимой реализацией (node:crypto)', async () => {
  const salt = randomHex(32);
  const key = randomHex(32);

  const expected = createHmac('sha256', Buffer.from(salt, 'utf8'))
    .update(Buffer.from(key, 'utf8'))
    .digest('hex')
    .slice(0, INSTALL_H_HEX);

  assert.equal(await hmacHex(salt, key), expected);
  // Порядок аргументов важен: HMAC(salt, install_key) — ключ первым, и если их
  // поменять местами, получится другая строка (проверяем, что это так).
  assert.notEqual(expected, createHmac('sha256', Buffer.from(key, 'utf8'))
    .update(Buffer.from(salt, 'utf8'))
    .digest('hex')
    .slice(0, INSTALL_H_HEX));
});

test('соль и ключ установки — 32 байта случайных данных, и они разные', async () => {
  const a = randomHex(32);
  const b = randomHex(32);
  assert.match(a, HEX32);
  assert.match(b, HEX32);
  assert.notEqual(a, b);
  assert.equal(randomHex(8).length, 16);
});

test('без WebCrypto псевдоним не подделывается молча, а падает', async () => {
  const { store } = await setup();
  await assert.rejects(() => installHash(store, { crypto: {} }), /WebCrypto/);
  await assert.rejects(() => installHash(store, { crypto: null }), /WebCrypto/);
});

test('isInstallH отбрасывает пустое, короткое и не-hex', () => {
  assert.equal(isInstallH('0123456789abcdef'), true);
  assert.equal(isInstallH(''), false);
  assert.equal(isInstallH('0123456789abcde'), false);
  assert.equal(isInstallH('0123456789ABCDEF'), false);
  assert.equal(isInstallH(null), false);
  assert.equal(isInstallH('0123456789abcdeg'), false);
});

test('день наблюдения: первый вызов — 1, начало дня запоминается', async () => {
  const { area, store } = await setup();
  const at = new Date(2026, 10, 30, 21, 0, 3);
  assert.equal(await dayNumber(store, at), 1);
  assert.equal(area.bag['fp:day_start'], isoLocal(at));
  // Тот же день и через 23 часа — всё ещё первый день.
  assert.equal(await dayNumber(store, new Date(at.getTime() + 23 * 3600 * 1000)), 1);
  assert.equal(await dayNumber(store, new Date(at.getTime() + 25 * 3600 * 1000)), 2);
  assert.equal(await dayNumber(store, new Date(at.getTime() + 14 * 24 * 3600 * 1000)), 15);
});

test('часы устройства уехали назад: номер дня не уменьшается и не становится отрицательным', async () => {
  const { store } = await setup();
  const at = new Date(2026, 10, 30, 21, 0, 3);
  await dayNumber(store, at);
  assert.equal(await dayNumber(store, new Date(at.getTime() - 3 * 3600 * 1000)), 1);
});

// Одного ограничения «не меньше единицы» мало: откат часов на вторые сутки вернул бы
// двойку после уже выданной четвёрки, и сервер счёл бы это другим днём наблюдения
// (замечание ревью 30.11.2026).
test('номер дня не уменьшается и при откате часов на сутки', async () => {
  const { store } = await setup();
  const at = new Date(2026, 10, 30, 21, 0, 3);
  assert.equal(await dayNumber(store, at), 1);
  assert.equal(await dayNumber(store, new Date(at.getTime() + 3 * 24 * 3600 * 1000)), 4);
  assert.equal(await dayNumber(store, new Date(at.getTime() + 2 * 24 * 3600 * 1000)), 4);
  assert.equal(await dayNumber(store, new Date(at.getTime() + 4 * 24 * 3600 * 1000)), 5);
});

test('dayNumber требует валидный Date и не пишет мусор', async () => {
  const { area, store } = await setup();
  await assert.rejects(() => dayNumber(store, new Date('не дата')), TypeError);
  await assert.rejects(() => dayNumber(store, '2026-11-30'), TypeError);
  assert.equal(area.bag['fp:day_start'], undefined);
});

test('битая запись дня в хранилище не роняет счётчик', async () => {
  const { store } = await setup();
  await store.set(KEYS.dayStart, 'мусор');
  assert.equal(await dayNumber(store, new Date(2026, 10, 30, 21, 0, 3)), 1);
});
