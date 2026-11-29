import test from 'node:test';
import assert from 'node:assert/strict';

import lavka, {
  ID,
  SSR_STATE_ID,
  CAPTURED,
  activeDepotType,
  productsFromState,
  zoneFromState,
  parseCaptured,
} from '../src/adapters/lavka.js';

// Фикстура повторяет реальную структуру из HAR от 29.11.2026 (список категории).
const EGG = {
  id: '55ed76e6da8941c0bab1218787e45877000200010001',
  longTitle: 'Яйцо куриное СО «Из Лавки»',
  amount: '10 шт.',
  currentPrice: 130,
  oldPrice: 145,
  available: true,
  discountPricing: { discountCategory: 'targeted_promo' },
};

const MILK = {
  id: 'bfdbbe7d680a495a9dace14824938073000200020001',
  longTitle: 'Молоко 2,5% «Из Лавки» ультрапастеризованное',
  amount: '1 л',
  currentPrice: 116,
  oldPrice: 129,
  available: true,
  discountPricing: { discountCategory: 'targeted_promo' },
};

const OTHER_DEPOT = {
  id: 'aaaaaaaaaaaaaaaaaaaa00000000000000000001',
  amount: '1 шт.',
  currentPrice: 999,
  oldPrice: 1000,
  available: true,
};

const STATE = {
  storage: { depotType: 'regular' },
  startup: { depotId: '108603' },
  currentAddress: { lat: 55.11111, lon: 37.22222, geoPoint: { lat: 55.11111, lon: 37.22222 } },
  products: { regular: [EGG, MILK], supermarket: [OTHER_DEPOT], cafe: [] },
};

test('канал по умолчанию — regular', () => {
  assert.equal(activeDepotType(STATE), 'regular');
  assert.equal(activeDepotType({}), 'regular');
  assert.equal(activeDepotType(null), 'regular');
});

test('productsFromState: только активный канал, чужой даркстор не подмешивается', () => {
  const out = productsFromState(STATE, ID);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((p) => p.sku), [EGG.id, MILK.id]);
  // товар из supermarket не должен попасть: у него другой даркстор
  assert.ok(!out.some((p) => p.sku === OTHER_DEPOT.id));
});

test('productsFromState: канал supermarket → свой список', () => {
  const state = { ...STATE, storage: { depotType: 'supermarket' } };
  const out = productsFromState(state, ID);
  assert.equal(out.length, 1);
  assert.equal(out[0].sku, OTHER_DEPOT.id);
});

test('productsFromState: нет состояния → пусто', () => {
  assert.deepEqual(productsFromState(null, ID), []);
  assert.deepEqual(productsFromState({}, ID), []);
  assert.deepEqual(productsFromState({ products: {} }, ID), []);
});

test('zoneFromState: реальный вектор', () => {
  assert.deepEqual(zoneFromState(STATE, ID), {
    zkey: 'lavka:108603@ucf3x0',
    gh5Coarse: 'ucf3x',
    source: 'depot',
  });
});

test('zoneFromState: координаты берутся и без geoPoint', () => {
  const state = { ...STATE, currentAddress: { lat: 55.11111, lon: 37.22222 } };
  assert.equal(zoneFromState(state, ID).zkey, 'lavka:108603@ucf3x0');
});

test('zoneFromState: неполная зона → null, а не «почти зона»', () => {
  assert.equal(zoneFromState({ ...STATE, startup: {} }, ID), null);
  assert.equal(zoneFromState({ ...STATE, currentAddress: {} }, ID), null);
  assert.equal(zoneFromState(null, ID), null);
});

test('parseCaptured: карточка товара', () => {
  const out = parseCaptured({ kind: CAPTURED.PRODUCT, body: { product: EGG } }, ID);
  assert.equal(out.products.length, 1);
  assert.equal(out.products[0].priceMinor, 13000);
  assert.equal(out.products[0].baseMinor, 14500);
  assert.equal(out.zone, null);
});

test('parseCaptured: сопутствующие товары (items[].value)', () => {
  const out = parseCaptured(
    { kind: CAPTURED.UPSALE, body: { items: [{ value: EGG }, { value: MILK }, { value: null }] } },
    ID,
  );
  assert.deepEqual(out.products.map((p) => p.sku), [EGG.id, MILK.id]);
});

test('parseCaptured: service-info даёт зону из depotId и координат запроса', () => {
  const out = parseCaptured(
    { kind: CAPTURED.SERVICE_INFO, position: [37.22222, 55.11111], body: { depotId: '108603' } },
    ID,
  );
  assert.deepEqual(out.zone, { zkey: 'lavka:108603@ucf3x0', gh5Coarse: 'ucf3x', source: 'depot' });
  assert.deepEqual(out.products, []);
});

test('parseCaptured: service-info без координат → зоны нет', () => {
  const out = parseCaptured({ kind: CAPTURED.SERVICE_INFO, body: { depotId: '108603' } }, ID);
  assert.equal(out.zone, null);
});

test('parseCaptured: неизвестный вид и мусор не ломают разбор', () => {
  assert.deepEqual(parseCaptured({ kind: 'что-то', body: { items: [EGG] } }, ID), {
    products: [],
    zone: null,
  });
  assert.deepEqual(parseCaptured({}, ID), { products: [], zone: null });
  assert.deepEqual(parseCaptured(null, ID), { products: [], zone: null });
  assert.deepEqual(parseCaptured({ kind: CAPTURED.PRODUCT, body: null }, ID), {
    products: [],
    zone: null,
  });
});

test('адаптер: match только по своему хосту', () => {
  assert.equal(lavka.match('https://lavka.yandex.ru/catalog/technical/category/milk_products'), true);
  assert.equal(lavka.match('https://lavka.yandex.ru/good/yajca-kurinye-so-iz-lavki-10-unit'), true);
  assert.equal(lavka.match('https://lavka.yandex.ru.evil.example/x'), false);
  assert.equal(lavka.match('https://vkusvill.ru/'), false);
});

test('адаптер: реализован и объявляет контракт целиком', () => {
  assert.equal(lavka.implemented, true);
  assert.equal(lavka.id, 'lavka');
  assert.equal(typeof lavka.match, 'function');
  assert.equal(typeof lavka.readProducts, 'function');
  assert.equal(typeof lavka.readZoneHint, 'function');
  assert.equal(typeof lavka.parseCaptured, 'function');
  assert.equal(typeof lavka.catalogPrice, 'function');
  // «Чистая» цена — шаг 4: пока честный null, а не выдуманное число.
  assert.equal(lavka.catalogPrice({ sku: EGG.id, zkey: 'lavka:108603@ucf3x0' }), null);
});

test('адаптер: parseCaptured делегирует в ту же логику', () => {
  const out = lavka.parseCaptured({ kind: CAPTURED.PRODUCT, body: { product: EGG } });
  assert.equal(out.products[0].sku, EGG.id);
});

test('SSR_STATE_ID совпадает с тегом на странице', () => {
  assert.equal(SSR_STATE_ID, 'storedehydratedstate-data');
});
