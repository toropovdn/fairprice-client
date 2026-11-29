import test from 'node:test';
import assert from 'node:assert/strict';

import {
  geohash,
  GH_PRECISION,
  normalizeCoords,
  normalizeDepotId,
  zoneKeyFromDepot,
  coarseFromCoords,
  resolveZone,
} from '../src/lib/zone.js';

const ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

// Вектор намеренно СИНТЕТИЧЕСКИЙ (реш. 30.11.2026). Из разбора HAR 29.11.2026
// были известны координаты адреса доставки, но публичный репозиторий не место для
// чужих координат: 4 знака после запятой — это ~11 м, то есть конкретный дом.
// Значения geohash получены здесь этим же кодом и независимо перепроверены второй
// реализацией алгоритма (Python) — как и раньше с реальным вектором.
const REAL = { lat: 55.11111, lon: 37.22222, depotId: '108603', gh6: 'ucf3x0', gh5: 'ucf3x' };

test('geohash: известные векторы', () => {
  assert.equal(geohash(57.64911, 10.40744, 6), 'u4pruy');
  // Общеизвестная точка (центр Москвы) из документации алгоритма — не адрес.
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

test('geohash: вектор реального адреса', () => {
  assert.equal(geohash(REAL.lat, REAL.lon, 6), REAL.gh6);
  assert.equal(geohash(REAL.lat, REAL.lon, 5), REAL.gh5);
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

test('normalizeDepotId: строка и число, ведущие пробелы срезаются', () => {
  assert.equal(normalizeDepotId('108603'), '108603');
  assert.equal(normalizeDepotId(108603), '108603'); // число → строка
  assert.equal(normalizeDepotId('  108603  '), '108603');
  assert.equal(normalizeDepotId('2024052301'), '2024052301');
  assert.equal(normalizeDepotId('depot-1_2.3'), 'depot-1_2.3');
});

test('normalizeDepotId: мусор → null', () => {
  assert.equal(normalizeDepotId(null), null);
  assert.equal(normalizeDepotId(undefined), null);
  assert.equal(normalizeDepotId(''), null);
  assert.equal(normalizeDepotId('   '), null);
  assert.equal(normalizeDepotId(NaN), null);
  assert.equal(normalizeDepotId(Infinity), null);
  assert.equal(normalizeDepotId({}), null);
  assert.equal(normalizeDepotId('x'.repeat(65)), null); // длиннее 64
  assert.equal(normalizeDepotId('склад'), null); // не латиница
  assert.equal(normalizeDepotId('a b'), null); // пробел внутри
  assert.equal(normalizeDepotId('108603:213'), null); // двоеточие запрещено
  assert.equal(normalizeDepotId('108603@ucf3x0'), null); // @ запрещён — сломал бы формат
});

test('zoneKeyFromDepot: реальный вектор', () => {
  assert.equal(
    zoneKeyFromDepot('lavka', REAL.depotId, REAL.lat, REAL.lon),
    `lavka:${REAL.depotId}@${REAL.gh6}`,
  );
});

test('zoneKeyFromDepot: depotId числом даёт тот же ключ', () => {
  assert.equal(
    zoneKeyFromDepot('lavka', 108603, REAL.lat, REAL.lon),
    zoneKeyFromDepot('lavka', REAL.depotId, REAL.lat, REAL.lon),
  );
});

test('zoneKeyFromDepot: shop нормализуется по пробелам, негодный shop → null', () => {
  assert.equal(
    zoneKeyFromDepot('  lavka  ', REAL.depotId, REAL.lat, REAL.lon),
    `lavka:${REAL.depotId}@${REAL.gh6}`,
  );
  assert.equal(zoneKeyFromDepot('', REAL.depotId, REAL.lat, REAL.lon), null);
  assert.equal(zoneKeyFromDepot('bad shop', REAL.depotId, REAL.lat, REAL.lon), null);
  assert.equal(zoneKeyFromDepot(null, REAL.depotId, REAL.lat, REAL.lon), null);
});

// Регистр совпадает с приёмником: ZKEY_RE в src/background.js флаг /i не имеет,
// поэтому 'LAVKA...' здесь собираться не должен — иначе батч молча отвергнется.
test('zoneKeyFromDepot: shop в верхнем регистре отвергается, а не собирается', () => {
  assert.equal(zoneKeyFromDepot('LAVKA', REAL.depotId, REAL.lat, REAL.lon), null);
  assert.equal(zoneKeyFromDepot('Lavka', REAL.depotId, REAL.lat, REAL.lon), null);
  assert.equal(resolveZone({ shop: 'LAVKA', depotId: REAL.depotId, coords: { lat: REAL.lat, lon: REAL.lon } }), null);
});

// Главное решение от 29.11.2026: ключ строго составной. Нет любой части — нет ключа.
test('zoneKeyFromDepot: строго обе части — без depotId ключа нет', () => {
  assert.equal(zoneKeyFromDepot('lavka', null, REAL.lat, REAL.lon), null);
  assert.equal(zoneKeyFromDepot('lavka', '', REAL.lat, REAL.lon), null);
  assert.equal(zoneKeyFromDepot('lavka', 'плохой id', REAL.lat, REAL.lon), null);
});

test('zoneKeyFromDepot: строго обе части — без координат ключа нет', () => {
  assert.equal(zoneKeyFromDepot('lavka', REAL.depotId), null);
  assert.equal(zoneKeyFromDepot('lavka', REAL.depotId, undefined, undefined), null);
  assert.equal(zoneKeyFromDepot('lavka', REAL.depotId, null, null), null);
  assert.equal(zoneKeyFromDepot('lavka', REAL.depotId, NaN, 37.22222), null);
});

test('zoneKeyFromDepot: координаты вне диапазона → null, без исключения', () => {
  assert.equal(zoneKeyFromDepot('lavka', REAL.depotId, 91, 37.22222), null);
  assert.equal(zoneKeyFromDepot('lavka', REAL.depotId, 55.11111, -181), null);
  assert.equal(zoneKeyFromDepot('lavka', REAL.depotId, 200, 0), null);
});

test('coarseFromCoords: geohash5 и null без координат', () => {
  assert.equal(coarseFromCoords(55.7558, 37.6173), 'ucfv0');
  assert.equal(coarseFromCoords(REAL.lat, REAL.lon), REAL.gh5);
  assert.equal(coarseFromCoords(null, 37.6173), null);
  assert.equal(coarseFromCoords(55.7558, undefined), null);
});

test('coarseFromCoords: координата вне диапазона → null без исключения', () => {
  assert.equal(coarseFromCoords(200, 0), null);
  assert.equal(coarseFromCoords(0, -181), null);
  assert.equal(coarseFromCoords(91, 0), null);
});

test('resolveZone: реальный вектор', () => {
  assert.deepEqual(
    resolveZone({
      shop: 'lavka',
      depotId: REAL.depotId,
      coords: { lat: REAL.lat, lon: REAL.lon },
    }),
    { zkey: `lavka:${REAL.depotId}@${REAL.gh6}`, gh5Coarse: REAL.gh5, source: 'depot' },
  );
});

test('resolveZone: любая недостающая часть → null', () => {
  assert.equal(resolveZone({ shop: 'lavka', coords: { lat: REAL.lat, lon: REAL.lon } }), null);
  assert.equal(resolveZone({ shop: 'lavka', depotId: REAL.depotId }), null);
  assert.equal(resolveZone({ shop: 'lavka', depotId: REAL.depotId, coords: { lat: 200, lon: 0 } }), null);
  assert.equal(resolveZone({ shop: 'lavka' }), null);
  assert.equal(resolveZone({}), null);
  assert.equal(resolveZone(), null);
});

test('resolveZone: ключ одной формы независимо от типа depotId', () => {
  const a = resolveZone({ shop: 'lavka', depotId: '108603', coords: { lat: REAL.lat, lon: REAL.lon } });
  const b = resolveZone({ shop: 'lavka', depotId: 108603, coords: { lat: REAL.lat, lon: REAL.lon } });
  assert.equal(a.zkey, b.zkey); // иначе пары «моя/чистая» молча не склеятся
});

test('приватность: в результате нет точных координат', () => {
  const resolved = resolveZone({
    shop: 'lavka',
    depotId: REAL.depotId,
    coords: { lat: REAL.lat, lon: REAL.lon },
  });
  const serialized = JSON.stringify(resolved);
  assert.ok(!serialized.includes('55.11111'), `утечка lat: ${serialized}`);
  assert.ok(!serialized.includes('37.22222'), `утечка lon: ${serialized}`);
  assert.ok(!serialized.includes('55.1111'), `утечка lat: ${serialized}`);
});

test('raw → normalize: 4 знака, нет утечки сырых координат, вход не мутирован', () => {
  const raw = { lat: 55.11111321, lon: 37.22222876 };
  const coords = normalizeCoords(raw);
  assert.deepEqual(coords, { lat: 55.1111, lon: 37.2222 });
  assert.deepEqual(raw, { lat: 55.11111321, lon: 37.22222876 }); // вход не изменён

  const resolved = resolveZone({ shop: 'lavka', depotId: REAL.depotId, coords });
  assert.equal(resolved.zkey, `lavka:${REAL.depotId}@${REAL.gh6}`);
  assert.equal(resolved.gh5Coarse, REAL.gh5);

  const serialized = JSON.stringify(resolved);
  assert.ok(!serialized.includes('55.11111321'), `утечка lat: ${serialized}`);
  assert.ok(!serialized.includes('37.22222876'), `утечка lon: ${serialized}`);
});
