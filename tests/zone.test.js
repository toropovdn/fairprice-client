import test from 'node:test';
import assert from 'node:assert/strict';

import {
  geohash,
  GH_PRECISION,
  normalizeCoords,
  zoneKeyFromHint,
  zoneKeyFromCoords,
  coarseFromCoords,
  resolveZone,
} from '../src/lib/zone.js';

const ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

test('geohash: известные векторы', () => {
  assert.equal(geohash(57.64911, 10.40744, 6), 'u4pruy');
  assert.equal(geohash(55.7558, 37.6173, 6), 'ucfv0n');
  assert.equal(geohash(55.7558, 37.6173, 5), 'ucfv0');
});

test('geohash: независимые эталонные векторы', () => {
  assert.equal(geohash(0, 0, 6), 's00000');
  assert.equal(geohash(0, 0, 1), 's');
  assert.equal(geohash(90, 180, 6), 'zzzzzz');
  assert.equal(geohash(-90, -180, 6), '000000');
  assert.equal(geohash(57.64911, 10.40744, 11), 'u4pruydqqvj');
  assert.equal(geohash(-33.8688, 151.2093, 6), 'r3gx2f');
  assert.equal(geohash(45, -90, 5), 'f0000');
});

test('geohash: длина и алфавит символов', () => {
  const hash = geohash(55.7558, 37.6173, 6);
  assert.equal(hash.length, 6);
  for (const ch of hash) assert.ok(ALPHABET.includes(ch), `символ вне алфавита: ${ch}`);
});

test('geohash: мусорный вход → TypeError', () => {
  assert.throws(() => geohash(NaN, 0, 6), TypeError);
  assert.throws(() => geohash(0, Infinity, 6), TypeError);
  assert.throws(() => geohash(91, 0, 6), TypeError);
  assert.throws(() => geohash(0, 181, 6), TypeError);
  assert.throws(() => geohash(0, 0, 0), TypeError);
  assert.throws(() => geohash(0, 0, 13), TypeError);
  assert.throws(() => geohash(0, 0, 3.5), TypeError);
});

test('geohash: precision 0 и 13 → TypeError', () => {
  assert.throws(() => geohash(0, 0, 0), TypeError);
  assert.throws(() => geohash(0, 0, 13), TypeError);
});

test('GH_PRECISION', () => {
  assert.deepEqual(GH_PRECISION, { zone: 6, coarse: 5 });
});

test('normalizeCoords: округление до 4 знаков', () => {
  assert.deepEqual(normalizeCoords({ lat: 55.75584, lon: 37.61729 }), {
    lat: 55.7558,
    lon: 37.6173,
  });
});

test('normalizeCoords: возвращает новый объект и не мутирует вход', () => {
  const input = { lat: 55.7558, lon: 37.6173 };
  const out = normalizeCoords(input);
  assert.notEqual(out, input);
  assert.deepEqual(input, { lat: 55.7558, lon: 37.6173 });
});

test('normalizeCoords: координата вне диапазона → TypeError', () => {
  assert.throws(() => normalizeCoords({ lat: 90.1, lon: 0 }), TypeError);
  assert.throws(() => normalizeCoords({ lat: 0, lon: -180.5 }), TypeError);
  assert.throws(() => normalizeCoords({ lat: '55', lon: 37 }), TypeError);
  assert.throws(() => normalizeCoords(), TypeError);
});

test('zoneKeyFromHint', () => {
  assert.equal(zoneKeyFromHint('lavka', '213'), 'lavka:213');
  assert.equal(zoneKeyFromHint('  lavka  ', '  213  '), 'lavka:213');
  assert.equal(zoneKeyFromHint('lavka', '   '), null);
  assert.equal(zoneKeyFromHint('', '213'), null);
  assert.equal(zoneKeyFromHint('lavka', null), null);
  assert.equal(zoneKeyFromHint(null, '213'), null);
});

test('zoneKeyFromHint: приведение hint и строгая валидация', () => {
  assert.equal(zoneKeyFromHint('lavka', 213), 'lavka:213'); // число → строка
  assert.equal(zoneKeyFromHint('lavka', 'a b'), null); // пробел внутри
  assert.equal(zoneKeyFromHint('lavka', 'x'.repeat(65)), null); // длиннее 64
  assert.equal(zoneKeyFromHint('lavka', 'зона'), null); // не латиница
  assert.equal(zoneKeyFromHint('lavka', 'lavka:213'), null); // двоеточие запрещено
  assert.equal(zoneKeyFromHint('bad shop', '213'), null); // негодный shop
  assert.equal(zoneKeyFromHint('lavka', NaN), null); // не-число и не-строка
});

test('zoneKeyFromCoords', () => {
  assert.equal(zoneKeyFromCoords(55.7558, 37.6173), 'gh6:ucfv0n');
});

test('coarseFromCoords: geohash5 и null без координат', () => {
  assert.equal(coarseFromCoords(55.7558, 37.6173), 'ucfv0');
  assert.equal(coarseFromCoords(null, 37.6173), null);
  assert.equal(coarseFromCoords(55.7558, undefined), null);
});

test('coarseFromCoords: координата вне диапазона → null без исключения', () => {
  assert.equal(coarseFromCoords(200, 0), null);
  assert.equal(coarseFromCoords(0, -181), null);
  assert.equal(coarseFromCoords(91, 0), null);
});

test('resolveZone: hint приоритетнее coords', () => {
  const resolved = resolveZone({
    shop: 'lavka',
    hint: '213',
    coords: { lat: 55.7558, lon: 37.6173 },
  });
  assert.equal(resolved.source, 'hint');
  assert.equal(resolved.zkey, 'lavka:213');
});

test('resolveZone: координаты вне диапазона = отсутствуют, hint сохраняет приоритет', () => {
  assert.deepEqual(resolveZone({ shop: 'lavka', hint: '213', coords: { lat: 200, lon: 0 } }), {
    zkey: 'lavka:213',
    gh5Coarse: null,
    source: 'hint',
  });
  assert.equal(resolveZone({ shop: 'lavka', coords: { lat: 200, lon: 0 } }), null);
});

test('resolveZone: только coords → gh6 + gh5Coarse', () => {
  const resolved = resolveZone({ shop: 'lavka', coords: { lat: 55.7558, lon: 37.6173 } });
  assert.deepEqual(resolved, { zkey: 'gh6:ucfv0n', gh5Coarse: 'ucfv0', source: 'coords' });
});

test('resolveZone: пусто → null', () => {
  assert.equal(resolveZone({ shop: 'lavka' }), null);
  assert.equal(resolveZone({}), null);
  assert.equal(resolveZone(), null);
});

test('приватность: в результате нет точных координат', () => {
  const resolved = resolveZone({ shop: 'lavka', coords: { lat: 55.7558, lon: 37.6173 } });
  const serialized = JSON.stringify(resolved);
  assert.ok(!serialized.includes('55.7558'), `утечка lat: ${serialized}`);
  assert.ok(!serialized.includes('37.6173'), `утечка lon: ${serialized}`);
});

test('raw → normalize: 4 знака, нет утечки сырых координат, вход не мутирован', () => {
  const raw = { lat: 55.75583123, lon: 37.61734987 };
  const coords = normalizeCoords(raw);
  assert.deepEqual(coords, { lat: 55.7558, lon: 37.6173 });
  assert.deepEqual(raw, { lat: 55.75583123, lon: 37.61734987 }); // вход не изменён

  const resolved = resolveZone({ shop: 'lavka', coords });
  assert.equal(resolved.zkey, 'gh6:ucfv0n');
  assert.equal(resolved.gh5Coarse, 'ucfv0');
  const serialized = JSON.stringify(resolved);
  assert.ok(!serialized.includes('55.75583'), `утечка lat: ${serialized}`);
  assert.ok(!serialized.includes('37.61734'), `утечка lon: ${serialized}`);
});
