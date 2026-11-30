// Тесты конверта (§5 SPEC): сборка и проверка готового конверта.
//
// Главная проверка здесь — не «поля на месте», а «чужое поле не пролезет»:
// §5 обещает, что конверт — единственное, что уходит с устройства, и это обещание
// должно упираться в код, а не в аккуратность вызывающего.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import {
  CHANNELS,
  ENVELOPE_FIELDS,
  ENVELOPE_VERSION,
  MODES,
  PRICE_FIELDS,
  buildEnvelope,
  isEnvelope,
} from '../src/lib/envelope.js';
import { makePair } from '../src/lib/pair.js';

const SKU = '55ed76e6da8941c0bab1218787e45877000200010001';
const ZKEY = 'lavka:108603@ucf3x0';
const TS = '2026-11-29T21:00:03+03:00';
const HOUR = '2026-11-29T21';
// Номер пары — из тех, что выдаёт pair.js (uuid v4); берём фиксированный,
// чтобы тест конверта не зависел от генератора случайных чисел.
const PAIR_ID = '6f1c0a2e-3b4d-4c5e-8a9b-0d1e2f3a4b5c';

function input(over = {}) {
  return {
    shop: 'lavka',
    sku: SKU,
    zone: ZKEY,
    gh5Coarse: 'ucf3x',
    prices: { mine: 25900, base: 14500, clean: 12500, catalog: 12500 },
    unit: 'шт.',
    amountValue: 10,
    ts: TS,
    hour: HOUR,
    ...over,
  };
}

// ── Список полей ──────────────────────────────────────────────────────────────

test('набор полей конверта — ровно те 17 из §5, в том же порядке', () => {
  assert.deepEqual([...ENVELOPE_FIELDS], [
    'v',
    'shop',
    'sku',
    'zone',
    'gh5_coarse',
    'price_minor',
    'unit',
    'amount_value',
    'channel',
    'ts',
    'hour',
    'install_h',
    'day_n',
    'device',
    'flags',
    'pair_id',
    'mode',
  ]);
});

// Спека лежит в контейнере, а не в публичном репозитории, поэтому проверка
// «список в коде = список в §5» работает там, где спека есть, и пропускается
// у волонтёра, который склонировал только client/.
const SPEC = new URL('../../docs/SPEC.md', import.meta.url);
const specText = existsSync(SPEC) ? readFileSync(SPEC, 'utf8') : null;

test('список полей в коде совпадает со списком в §5 спеки', { skip: specText ? false : 'спека вне публичного репозитория' }, () => {
  const section = specText.slice(specText.indexOf('## 5. Конверт данных'));
  const block = /```json\n([\s\S]*?)```/.exec(section);
  assert.ok(block, 'в §5 не найден блок json с контрактом');
  const contract = JSON.parse(block[1]);

  assert.deepEqual(Object.keys(contract).sort(), [...ENVELOPE_FIELDS].sort());
  assert.deepEqual(Object.keys(contract.price_minor).sort(), [...PRICE_FIELDS].sort());
});

test('в конверте только те цены, что описаны в §5', () => {
  assert.deepEqual([...PRICE_FIELDS], ['mine', 'base', 'clean', 'catalog']);
});

// ── Сборка ────────────────────────────────────────────────────────────────────

test('конверт собирается из наблюдения и проходит собственную проверку', () => {
  const envelope = buildEnvelope(input());
  assert.equal(isEnvelope(envelope), true);
  assert.equal(envelope.v, ENVELOPE_VERSION);
  assert.equal(envelope.shop, 'lavka');
  assert.equal(envelope.sku, SKU);
  assert.equal(envelope.zone, ZKEY);
  assert.equal(envelope.gh5_coarse, 'ucf3x');
  assert.deepEqual(envelope.price_minor, { mine: 25900, base: 14500, clean: 12500, catalog: 12500 });
  assert.equal(envelope.unit, 'шт.');
  assert.equal(envelope.amount_value, 10);
  assert.equal(envelope.ts, TS);
  assert.equal(envelope.hour, HOUR);
});

test('поля в конверте названы по-серверному: snake_case, а не имена внутри клиента', () => {
  const envelope = buildEnvelope(input());
  assert.deepEqual(Object.keys(envelope), [...ENVELOPE_FIELDS]);
  for (const wrong of ['gh5Coarse', 'amountValue', 'installH', 'dayN', 'pairId']) {
    assert.equal(wrong in envelope, false, `${wrong} не должен попадать в конверт`);
  }
});

test('чего нет — то null, а не выдумка: остальное приходит параметрами', () => {
  const envelope = buildEnvelope(input());
  for (const field of ['install_h', 'day_n', 'pair_id', 'device', 'mode']) {
    assert.equal(envelope[field], null, field);
  }
  assert.equal(envelope.channel, 'web');
  assert.deepEqual(envelope.flags, []);
});

test('механизм чистой цены не выдумывается: нет чистой цены — нет и mode', () => {
  // Реш. 30.11.2026: источника каталожной цены в POC нет, значит и описывать
  // механизм нечего. 'catalog' в записи без каталожного запроса — ложь в данных,
  // на которой потом построятся агрегаты.
  assert.equal(buildEnvelope(input()).mode, null);
  assert.equal(buildEnvelope(input({ prices: { mine: 25900 } })).mode, null);
  // Если механизм всё-таки назван, он обязан быть из списка.
  assert.equal(buildEnvelope(input({ mode: 'catalog' })).mode, 'catalog');
  assert.throws(() => buildEnvelope(input({ mode: 'clean-profile' })), TypeError);
});

test('устройство описывается только ОС и браузером — без версий и модели', () => {
  const envelope = buildEnvelope(input({ device: { os: 'android', browser: 'firefox' } }));
  assert.deepEqual(envelope.device, { os: 'android', browser: 'firefox' });
  assert.throws(() => buildEnvelope(input({ device: { os: 'android', browser: 'firefox', model: 'Pixel' } })), TypeError);
  assert.throws(() => buildEnvelope(input({ device: { os: 'android' } })), TypeError);
  assert.throws(() => buildEnvelope(input({ device: 'android' })), TypeError);
});

test('флаги скидок переносятся списком, пустой список — допустим', () => {
  const envelope = buildEnvelope(input({ flags: ['discount:targeted_promo', 'card_price'] }));
  assert.deepEqual(envelope.flags, ['discount:targeted_promo', 'card_price']);
  assert.throws(() => buildEnvelope(input({ flags: 'discount:targeted_promo' })), TypeError);
  assert.throws(() => buildEnvelope(input({ flags: [''] })), TypeError);
});

test('одиночное наблюдение — без чистой цены и без номера пары (§4.2)', () => {
  const envelope = buildEnvelope(input({ prices: { mine: 25900, base: 14500 } }));
  assert.equal(isEnvelope(envelope), true);
  assert.equal(envelope.price_minor.clean, null);
  assert.equal(envelope.price_minor.catalog, null);
  assert.equal(envelope.pair_id, null);
});

test('принятая пара переносится в конверт вместе с номером пары', () => {
  const pair = makePair({
    mine: { sku: SKU, zkey: ZKEY, ts: TS, priceMinor: 25900, unit: 'шт.' },
    clean: { sku: SKU, zkey: ZKEY, ts: TS, priceMinor: 12500, unit: 'шт.' },
  });
  assert.equal(pair.ok, true);
  assert.equal(pair.deltaMinor, 13400);
  assert.equal(pair.markupPct, 107.2);

  const envelope = buildEnvelope(input({ pairId: pair.pairId }));
  assert.equal(envelope.pair_id, pair.pairId);
  assert.equal(isEnvelope(envelope), true);
});

test('зоны нет — конверт всё равно пишется: одиночное наблюдение без дельты (§6)', () => {
  const envelope = buildEnvelope(input({ zone: null, gh5Coarse: null }));
  assert.equal(envelope.zone, null);
  assert.equal(envelope.gh5_coarse, null);
  assert.equal(isEnvelope(envelope), true);
});

// ── Отсутствие опознавательного: писать нечего ───────────────────────────────

test('без опознавательного поля конверта нет — возвращается null, а не пустышка', () => {
  const cases = {
    shop: input({ shop: null }),
    sku: input({ sku: undefined }),
    ts: input({ ts: '' }),
    hour: input({ hour: null }),
    prices: input({ prices: null }),
    'моя цена': input({ prices: { base: 14500, clean: 12500 } }),
  };
  for (const [name, value] of Object.entries(cases)) {
    assert.equal(buildEnvelope(value), null, name);
  }
});

test('чужая цена без своей конверта не образует', () => {
  assert.equal(buildEnvelope(input({ prices: { clean: 12500, catalog: 12500 } })), null);
});

// ── Недопустимое значение: ошибка, а не тишина ───────────────────────────────

test('чужое поле входа не прячется: адрес в конверт не пролезет', () => {
  assert.throws(
    () => buildEnvelope(input({ address: 'ул. Примерная, 1, кв. 2' })),
    /неизвестные поля входа: address/,
  );
  assert.throws(() => buildEnvelope(input({ prices: { mine: 25900, base: 14500, competitor: 99 } })), /неизвестные поля цены/);
});

test('режимы и каналы — только из своих списков', () => {
  assert.deepEqual([...MODES], ['catalog']);
  assert.deepEqual([...CHANNELS], ['web', 'lab']);
  assert.throws(() => buildEnvelope(input({ mode: 'cookie-strip' })), /недопустимое поле mode/);
  assert.throws(() => buildEnvelope(input({ mode: 'clean-profile' })), /недопустимое поле mode/);
  assert.throws(() => buildEnvelope(input({ channel: 'lab2' })), /недопустимое поле channel/);
  assert.equal(buildEnvelope(input({ channel: 'lab' })).channel, 'lab');
});

test('цена: целое число копеек больше нуля', () => {
  for (const bad of [0, -1, 12.5, '12500', NaN]) {
    assert.throws(() => buildEnvelope(input({ prices: { mine: bad } })), TypeError, String(bad));
  }
});

test('мера — из закрытого списка, и только вместе с числом', () => {
  assert.throws(() => buildEnvelope(input({ unit: 'мешок' })), /недопустимое поле unit/);
  assert.throws(() => buildEnvelope(input({ unit: 'шт.', amountValue: null })), /unit и amount_value/);
  assert.throws(() => buildEnvelope(input({ amountValue: 10, unit: null })), /unit и amount_value/);
  const noMeasure = buildEnvelope(input({ unit: null, amountValue: null }));
  assert.equal(noMeasure.unit, null);
  assert.equal(noMeasure.amount_value, null);
  assert.equal(isEnvelope(noMeasure), true);
});

test('ключ зоны проверяется той же формой, что у приёмника', () => {
  assert.throws(() => buildEnvelope(input({ zone: 'LAVKA:108603@ucf3x0' })), /недопустимое поле zone/);
  assert.throws(() => buildEnvelope(input({ zone: 'lavka:108603' })), /недопустимое поле zone/);
  assert.throws(() => buildEnvelope(input({ gh5Coarse: 'ucf3x0' })), /недопустимое поле gh5Coarse/);
});

test('час обязан быть вырезкой из ts, а не вторым расчётом', () => {
  assert.throws(() => buildEnvelope(input({ hour: '2026-11-29T22' })), /hour не совпадает с ts/);
  assert.throws(() => buildEnvelope(input({ hour: '21' })), /недопустимое поле hour/);
});

test('номер пары — uuid, выдуманная строка не принимается', () => {
  assert.throws(() => buildEnvelope(input({ pairId: 'пара-1' })), /недопустимое поле pairId/);
  assert.throws(() => buildEnvelope(input({ pairId: PAIR_ID.replace('4c5e', '1c5e') })), TypeError);
});

test('день наблюдения — целое больше нуля', () => {
  assert.equal(buildEnvelope(input({ dayN: 3 })).day_n, 3);
  for (const bad of [0, -3, 1.5, '3']) {
    assert.throws(() => buildEnvelope(input({ dayN: bad })), TypeError, String(bad));
  }
});

test('псевдоним установки — непустая строка или null', () => {
  assert.equal(buildEnvelope(input({ installH: 'a1b2c3d4' })).install_h, 'a1b2c3d4');
  assert.throws(() => buildEnvelope(input({ installH: '   ' })), TypeError);
  assert.throws(() => buildEnvelope(input({ installH: 42 })), TypeError);
});

test('на входе не объект — ошибка, а не молчание', () => {
  assert.throws(() => buildEnvelope(null), TypeError);
  assert.throws(() => buildEnvelope('наблюдение'), TypeError);
  assert.throws(() => buildEnvelope([]), TypeError);
});

// ── Проверка готового конверта ───────────────────────────────────────────────

test('isEnvelope отбрасывает лишнее, пропущенное и подменённое', () => {
  const envelope = buildEnvelope(input({ device: { os: 'android', browser: 'firefox' } }));

  assert.equal(isEnvelope({ ...envelope, address: 'ул. Примерная, 1' }), false, 'лишнее поле');
  const { flags, ...withoutFlags } = envelope;
  assert.equal(isEnvelope(withoutFlags), false, 'пропущенное поле');
  assert.equal(isEnvelope({ ...envelope, v: 2 }), false, 'чужая версия контракта');
  assert.equal(isEnvelope({ ...envelope, price_minor: { ...envelope.price_minor, mine: '25900' } }), false, 'цена строкой');
  assert.equal(isEnvelope({ ...envelope, zone: 'lavka:108603' }), false, 'сломанный ключ зоны');
  assert.equal(isEnvelope({ ...envelope, unit: 'мешок' }), false, 'мера не из списка');
  assert.equal(isEnvelope({ ...envelope, mode: 'cookie-strip' }), false, 'режим вне списка');
});

test('isEnvelope не зависит от порядка ключей, но зависит от значений', () => {
  const envelope = buildEnvelope(input());
  const reordered = Object.fromEntries(Object.entries(envelope).reverse());
  assert.equal(isEnvelope(reordered), true);
  assert.equal(isEnvelope({ ...envelope, sku: `${SKU}-другой` }), true, 'форма верна');
  assert.equal(isEnvelope({ ...envelope, shop: '' }), false, 'пустой магазин');
});

test('пустая строка — это значение, а не «нет данных»: у необязательных полей она падает', () => {
  // Замечание ревью 30.11.2026: `flags: ''` молча становилось пустым списком,
  // а `mode: ''` — значением по умолчанию, то есть опечатка вызывающего
  // превращалась в конверт с другим смыслом.
  const cases = {
    zone: { zone: '' },
    gh5Coarse: { gh5Coarse: '' },
    unit: { unit: '' },
    amountValue: { amountValue: '' },
    channel: { channel: '' },
    installH: { installH: '' },
    dayN: { dayN: '' },
    device: { device: '' },
    flags: { flags: '' },
    pairId: { pairId: '' },
    mode: { mode: '' },
    prices: { prices: '' },
  };
  for (const [name, over] of Object.entries(cases)) {
    assert.throws(() => buildEnvelope(input(over)), TypeError, name);
  }
});

test('а у опознавательных пустая строка — это «писать нечего»', () => {
  assert.equal(buildEnvelope(input({ shop: '' })), null);
  assert.equal(buildEnvelope(input({ sku: '' })), null);
  assert.equal(buildEnvelope(input({ ts: '' })), null);
  assert.equal(buildEnvelope(input({ hour: '' })), null);
});

test('isEnvelope не пропускает не-объекты и пустой объект', () => {
  for (const bad of [null, undefined, 0, 'конверт', [], {}]) {
    assert.equal(isEnvelope(bad), false, String(bad));
  }
});
