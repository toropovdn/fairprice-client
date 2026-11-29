import test from 'node:test';
import assert from 'node:assert/strict';

import { isoLocal, hourFromTs, observationKey } from '../src/lib/time.js';

test('isoLocal: локальное время со смещением устройства', () => {
  const date = new Date(2026, 10, 29, 21, 0, 3); // 29.11.2026 21:00:03 по местному
  const ts = isoLocal(date);
  assert.match(ts, /^2026-11-29T21:00:03[+-]\d{2}:\d{2}$/);
});

test('hourFromTs: часовая корзина — это отрезанный ts, а не второй расчёт', () => {
  assert.equal(hourFromTs('2026-11-29T21:00:03+03:00'), '2026-11-29T21');
  assert.equal(hourFromTs(isoLocal(new Date(2026, 10, 29, 21, 0, 3))), '2026-11-29T21');
});

test('hourFromTs: мусор → null, а не половина строки', () => {
  assert.equal(hourFromTs(null), null);
  assert.equal(hourFromTs(''), null);
  assert.equal(hourFromTs('2026-11-29'), null);
  assert.equal(hourFromTs('не дата вовсе'), null);
  assert.equal(hourFromTs('2026-11-29Txx:00:00+03:00'), null);
});

test('hourFromTs: два наблюдения в один час → одна корзина', () => {
  const a = hourFromTs('2026-11-29T21:00:03+03:00');
  const b = hourFromTs('2026-11-29T21:59:59+03:00');
  assert.equal(a, b);
  assert.notEqual(a, hourFromTs('2026-11-29T22:00:00+03:00'));
});

test('observationKey: собирается из тех же полей, что и на сервере', () => {
  assert.equal(
    observationKey({ shop: 'lavka', sku: 'abc123', zkey: 'lavka:108603@ucf3x0', hour: '2026-11-29T21' }),
    'lavka|abc123|lavka:108603@ucf3x0|2026-11-29T21',
  );
});

test('observationKey: без любой части ключа нет', () => {
  assert.equal(observationKey({ shop: 'lavka', sku: 'a', zkey: 'z' }), null);
  assert.equal(observationKey({ sku: 'a', zkey: 'z', hour: 'h' }), null);
  assert.equal(observationKey({ shop: 'lavka', sku: '', zkey: 'z', hour: 'h' }), null);
  assert.equal(observationKey(), null);
});

test('observationKey: разные часы → разные ключи, тот же час → тот же', () => {
  const base = { shop: 'lavka', sku: 'abc123', zkey: 'lavka:108603@ucf3x0' };
  assert.equal(
    observationKey({ ...base, hour: '2026-11-29T21' }),
    observationKey({ ...base, hour: '2026-11-29T21' }),
  );
  assert.notEqual(
    observationKey({ ...base, hour: '2026-11-29T21' }),
    observationKey({ ...base, hour: '2026-11-29T22' }),
  );
});

test('observationKey: разные зоны → разные ключи', () => {
  const base = { shop: 'lavka', sku: 'abc123', hour: '2026-11-29T21' };
  assert.notEqual(
    observationKey({ ...base, zkey: 'lavka:108603@ucf3x0' }),
    observationKey({ ...base, zkey: 'lavka:2024052301@ucf3x0' }),
  );
});
