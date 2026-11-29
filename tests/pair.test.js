// Тесты шва «чистой» цены и гейта сопоставимости (§4.2, §4.3 SPEC).
//
// Каждая причина отказа проверяется отдельно: гейт — это единственное, что стоит
// между «ценой лично для вас» и сравнением двух разных товаров или адресов,
// поэтому важно не «пара не прошла», а «пара не прошла вот почему».

import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_DRIFT_MIN, REASONS, makePair, pairGate } from '../src/lib/pair.js';
import { isoLocal } from '../src/lib/time.js';

const SKU = '55ed76e6da8941c0bab1218787e45877000200010001';
const ZKEY = 'lavka:108603@ucf3x0';
const MY_TS = '2026-11-29T21:00:03+03:00';

function obs(over = {}) {
  return {
    shop: 'lavka',
    sku: SKU,
    zkey: ZKEY,
    ts: MY_TS,
    priceMinor: 25900,
    unit: 'шт.',
    ...over,
  };
}

// Сдвиг времени через isoLocal из time.js, а не своей сборкой строки: тогда тест
// не может разойтись с тем, как время формируется в конверте.
function shifted(minutes) {
  return isoLocal(new Date(Date.parse(MY_TS) + minutes * 60000));
}

test('пара принимается: тот же товар, тот же zkey, время рядом', () => {
  const gate = pairGate({ mine: obs(), clean: obs({ ts: shifted(5), priceMinor: 12500 }) });
  assert.equal(gate.ok, true);
  assert.equal(gate.reason, REASONS.OK);
  assert.equal(gate.driftMin, 5);
});

test('предел расхождения включительный: ровно 30 минут проходит', () => {
  assert.equal(MAX_DRIFT_MIN, 30);
  assert.equal(pairGate({ mine: obs(), clean: obs({ ts: shifted(30) }) }).ok, true);
  assert.equal(pairGate({ mine: obs(), clean: obs({ ts: shifted(-30) }) }).ok, true);
});

test('сверх предела — отказ с причиной too_far и посчитанным расхождением', () => {
  const gate = pairGate({ mine: obs(), clean: obs({ ts: shifted(31) }) });
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, REASONS.TOO_FAR);
  assert.equal(gate.driftMin, 31);
});

test('секунды учитываются: 30 минут и 1 секунда — уже слишком далеко', () => {
  const gate = pairGate({ mine: obs(), clean: obs({ ts: shifted(30.0166667) }) });
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, REASONS.TOO_FAR);
});

test('чужой zkey отбрасывается, даже если время совпало секунда в секунду', () => {
  const gate = pairGate({
    mine: obs(),
    clean: obs({ zkey: 'lavka:2024052301@ucf3x0', priceMinor: 12500 }),
  });
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, REASONS.ZKEY_MISMATCH);
});

test('zkey проверяется строкой целиком: другая ячейка адреса — тоже отказ', () => {
  const gate = pairGate({ mine: obs(), clean: obs({ zkey: 'lavka:108603@ucf3z9' }) });
  assert.equal(gate.reason, REASONS.ZKEY_MISMATCH);
});

test('другой товар — отказ: сравнивать разные SKU нельзя, даже при совпадающем zkey', () => {
  const gate = pairGate({ mine: obs(), clean: obs({ sku: `${SKU}-другой` }) });
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, REASONS.SKU_MISMATCH);
});

test('разная мера — отказ: килограмм против штуки не сравнивается', () => {
  const gate = pairGate({ mine: obs({ unit: 'кг' }), clean: obs({ unit: 'шт.' }) });
  assert.equal(gate.reason, REASONS.UNIT_MISMATCH);
});

test('мера есть у одной стороны — тоже отказ: подтвердить равенство нечем', () => {
  const gate = pairGate({ mine: obs({ unit: 'шт.' }), clean: obs({ unit: null }) });
  assert.equal(gate.reason, REASONS.UNIT_MISMATCH);
});

test('меры нет у обеих сторон — это не расхождение, пара проходит', () => {
  const gate = pairGate({ mine: obs({ unit: null }), clean: obs({ unit: null }) });
  assert.equal(gate.ok, true);
});

test('время не читается — «не проверяемо», а не «совпало»', () => {
  for (const bad of [undefined, null, '', 'вчера вечером', 42, {}]) {
    const gate = pairGate({ mine: obs(), clean: obs({ ts: bad }) });
    assert.equal(gate.ok, false, `ts=${String(bad)}`);
    assert.equal(gate.reason, REASONS.BAD_TIME);
  }
});

test('чистой цены нет — отказ no_clean; мусор вместо моей — bad_input', () => {
  assert.equal(pairGate({ mine: obs(), clean: null }).reason, REASONS.NO_CLEAN);
  assert.equal(pairGate({ mine: obs(), clean: 'нет' }).reason, REASONS.NO_CLEAN);
  assert.equal(pairGate({ clean: obs() }).reason, REASONS.BAD_INPUT);
});

test('цена должна быть целым числом копеек больше нуля', () => {
  for (const bad of [0, -1, 12.5, '12500', null, undefined, NaN, Infinity]) {
    assert.equal(pairGate({ mine: obs({ priceMinor: bad }), clean: obs() }).reason, REASONS.BAD_INPUT);
    assert.equal(pairGate({ mine: obs(), clean: obs({ priceMinor: bad }) }).reason, REASONS.BAD_INPUT);
  }
});

test('Δ и наценка считаются от чистой цены, а не от моей', () => {
  // Кейс «125 ₽ vs 259 ₽» из §5: наценка против чистой = +107,2 %.
  const pair = makePair({ mine: obs({ priceMinor: 25900 }), clean: obs({ priceMinor: 12500 }) });
  assert.equal(pair.ok, true);
  assert.equal(pair.deltaMinor, 13400);
  assert.equal(pair.markupPct, 107.2);
});

test('наценка округляется до десятых долей процента', () => {
  // 400/12500 = 3,2 %; случай, где Math.round(v*10)/10 даёт 3.2000000000000004.
  const pair = makePair({ mine: obs({ priceMinor: 12900 }), clean: obs({ priceMinor: 12500 }) });
  assert.equal(pair.markupPct, 3.2);
  assert.equal(makePair({ mine: obs({ priceMinor: 14500 }), clean: obs({ priceMinor: 12500 }) }).markupPct, 16);
});

test('отрицательная наценка — не ошибка: чистая цена может быть выше моей', () => {
  const pair = makePair({ mine: obs({ priceMinor: 10000 }), clean: obs({ priceMinor: 12500 }) });
  assert.equal(pair.ok, true);
  assert.equal(pair.deltaMinor, -2500);
  assert.equal(pair.markupPct, -20);
});

test('равные цены дают нулевую дельту и проходят', () => {
  const pair = makePair({ mine: obs({ priceMinor: 12500 }), clean: obs({ priceMinor: 12500 }) });
  assert.equal(pair.ok, true);
  assert.equal(pair.deltaMinor, 0);
  assert.equal(pair.markupPct, 0);
});

test('номер пары выдаётся только принятой паре', () => {
  const rejected = makePair({ mine: obs(), clean: obs({ zkey: 'lavka:2024052301@ucf3x0' }) });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.pairId, null);
  assert.equal(rejected.deltaMinor, null);
  assert.equal(rejected.markupPct, null);

  const pair = makePair({ mine: obs(), clean: obs({ priceMinor: 12500 }) });
  assert.match(pair.pairId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('две пары получают разные номера', () => {
  const first = makePair({ mine: obs(), clean: obs({ priceMinor: 12500 }) });
  const second = makePair({ mine: obs(), clean: obs({ priceMinor: 12500 }) });
  assert.notEqual(first.pairId, second.pairId);
});

test('гейт не меняет входные наблюдения', () => {
  const mine = obs();
  const clean = obs({ ts: shifted(5), priceMinor: 12500 });
  const before = JSON.stringify([mine, clean]);
  pairGate({ mine, clean });
  makePair({ mine, clean });
  assert.equal(JSON.stringify([mine, clean]), before);
});

test('окно расхождения можно только сузить: ослабить его параметром нельзя (§4.2)', () => {
  const far = { mine: obs(), clean: obs({ ts: shifted(45) }) };
  assert.equal(pairGate(far).reason, REASONS.TOO_FAR);
  // Попытка разрешить 60 минут не срабатывает: предел 30 зафиксирован спекой,
  // иначе гейт пропустил бы пару с разъехавшимся «замороженным» временем.
  assert.equal(pairGate({ ...far, maxDriftMin: 60 }).reason, REASONS.TOO_FAR);
  assert.equal(pairGate({ ...far, maxDriftMin: Infinity }).reason, REASONS.TOO_FAR);

  // Сузить — можно: 5 минут вместо 30.
  const near = { mine: obs(), clean: obs({ ts: shifted(10) }) };
  assert.equal(pairGate(near).ok, true);
  assert.equal(pairGate({ ...near, maxDriftMin: 5 }).reason, REASONS.TOO_FAR);
});
