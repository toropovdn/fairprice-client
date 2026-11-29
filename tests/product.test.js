import test from 'node:test';
import assert from 'node:assert/strict';

import {
  toMinor,
  parseAmount,
  discountFlag,
  normalizeProduct,
  normalizeProducts,
} from '../src/lib/product.js';

// Реальный товар из разбора HAR от 29.11.2026 (карточка, ул. Обручева).
const EGG = {
  id: '55ed76e6da8941c0bab1218787e45877000200010001',
  title: 'Яйцо СО <notr>Из Лавки</notr>',
  longTitle: 'Яйцо куриное СО «Из Лавки»',
  amount: '10 шт.',
  currentPrice: 130,
  oldPrice: 145,
  available: true,
  discountPricing: {
    labelColor: '#fc5230',
    discountCategory: 'targeted_promo',
    discountAnalyticsCategories: [{ percentageValue: '10', discountId: '846645' }],
  },
  snippetImage: { url: 'https://avatars.mds.yandex.net/...' },
};

test('toMinor: рубли → копейки, мусор → null', () => {
  assert.equal(toMinor(130), 13000);
  assert.equal(toMinor(44), 4400);
  assert.equal(toMinor(0), null);
  assert.equal(toMinor(-5), null);
  assert.equal(toMinor(null), null);
  assert.equal(toMinor(NaN), null);
  assert.equal(toMinor('130'), null);
});

test('parseAmount: реальные формы меры', () => {
  assert.deepEqual(parseAmount('10 шт.'), { amountValue: 10, unit: 'шт.' });
  assert.deepEqual(parseAmount('20 шт.'), { amountValue: 20, unit: 'шт.' });
  assert.deepEqual(parseAmount('1 л'), { amountValue: 1, unit: 'л' });
  assert.deepEqual(parseAmount('180 г'), { amountValue: 180, unit: 'г' });
  assert.deepEqual(parseAmount('200 мл'), { amountValue: 200, unit: 'мл' });
  assert.deepEqual(parseAmount('1,5 л'), { amountValue: 1.5, unit: 'л' });
});

// Решение 1b: единицы НЕ пересчитываем — «1 л» остаётся литром.
test('parseAmount: единицы не приводятся к базовым', () => {
  assert.deepEqual(parseAmount('1 л'), { amountValue: 1, unit: 'л' });
  assert.notDeepEqual(parseAmount('1 л'), { amountValue: 1000, unit: 'мл' });
});

test('parseAmount: неразобранное не выдумываем', () => {
  assert.deepEqual(parseAmount(''), { amountValue: null, unit: null });
  assert.deepEqual(parseAmount(null), { amountValue: null, unit: null });
  assert.deepEqual(parseAmount(42), { amountValue: null, unit: null });
  assert.deepEqual(parseAmount('без меры'), { amountValue: null, unit: 'без меры' });
});

test('discountFlag: известные категории → метка', () => {
  assert.equal(discountFlag({ discountCategory: 'targeted_promo' }), 'discount:targeted_promo');
  assert.equal(discountFlag({ discountCategory: 'delisted_discount' }), 'discount:delisted_discount');
  assert.equal(discountFlag({ discountCategory: 'Targeted_Promo' }), 'discount:targeted_promo');
});

test('discountFlag: пусто или мусор → метки нет', () => {
  assert.equal(discountFlag({}), null);
  assert.equal(discountFlag({ discountCategory: null }), null);
  assert.equal(discountFlag({ discountCategory: '' }), null);
  assert.equal(discountFlag({ discountCategory: 'со пробелом' }), null);
  assert.equal(discountFlag({ discountCategory: 'x'.repeat(33) }), null);
  assert.equal(discountFlag(null), null);
});

test('normalizeProduct: реальный товар из HAR', () => {
  assert.deepEqual(normalizeProduct(EGG, { shop: 'lavka' }), {
    shop: 'lavka',
    sku: '55ed76e6da8941c0bab1218787e45877000200010001',
    priceMinor: 13000,
    baseMinor: 14500,
    unit: 'шт.',
    amountValue: 10,
    flags: ['discount:targeted_promo'],
  });
});

// Главное свойство: наружу уходит ровно то, что перечислено, и ничего сверх.
test('normalizeProduct: ничего лишнего не просачивается', () => {
  const out = normalizeProduct(EGG, { shop: 'lavka' });
  assert.deepEqual(Object.keys(out).sort(), [
    'amountValue',
    'baseMinor',
    'flags',
    'priceMinor',
    'shop',
    'sku',
    'unit',
  ]);
  const serialized = JSON.stringify(out);
  for (const leak of ['Яйцо', 'title', 'snippetImage', 'avatars', 'labelColor', 'percentageValue']) {
    assert.ok(!serialized.includes(leak), `утечка ${leak}: ${serialized}`);
  }
});

test('normalizeProduct: без base поле остаётся null, а не выдумывается', () => {
  const out = normalizeProduct({ ...EGG, oldPrice: undefined }, { shop: 'lavka' });
  assert.equal(out.baseMinor, null);
});

test('normalizeProduct: непригодное → null', () => {
  assert.equal(normalizeProduct(null, { shop: 'lavka' }), null);
  assert.equal(normalizeProduct(EGG, {}), null); // нет shop
  assert.equal(normalizeProduct({ ...EGG, id: '' }, { shop: 'lavka' }), null);
  assert.equal(normalizeProduct({ ...EGG, id: 'a b' }, { shop: 'lavka' }), null);
  assert.equal(normalizeProduct({ ...EGG, id: '123' }, { shop: 'lavka' }), null); // короче 6
  assert.equal(normalizeProduct({ ...EGG, currentPrice: 0 }, { shop: 'lavka' }), null);
  assert.equal(normalizeProduct({ ...EGG, currentPrice: '130' }, { shop: 'lavka' }), null);
  assert.equal(normalizeProduct({ ...EGG, available: false }, { shop: 'lavka' }), null);
});

test('normalizeProducts: мусор отбрасывается, порядок сохраняется', () => {
  const list = [
    EGG,
    null,
    { ...EGG, id: 'abcdef123456', currentPrice: 90, oldPrice: 100 },
    { id: 'bad', currentPrice: 10 },
  ];
  const out = normalizeProducts(list, { shop: 'lavka' });
  assert.equal(out.length, 2);
  assert.equal(out[0].sku, EGG.id);
  assert.equal(out[1].priceMinor, 9000);
});

test('normalizeProducts: дубликаты по sku схлопываются, первый победил', () => {
  const out = normalizeProducts(
    [EGG, { ...EGG, currentPrice: 999 }],
    { shop: 'lavka' },
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].priceMinor, 13000);
});

test('normalizeProducts: не массив → пустой список, а не исключение', () => {
  assert.deepEqual(normalizeProducts(null, { shop: 'lavka' }), []);
  assert.deepEqual(normalizeProducts(undefined, { shop: 'lavka' }), []);
  assert.deepEqual(normalizeProducts({}, { shop: 'lavka' }), []);
});
