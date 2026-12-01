// Канареечный адрес: доказательство, что личное не покидает расширение
// (критерий §9.5 SPEC, пункт 4 чек-листа публикации §12).
//
// Канарейка — это адрес, которого нет ни у кого, кроме этого теста: улица, дом,
// квартира, координаты до сантиметра, телефон и почта. Каждая часть проверяется
// отдельной строкой, потому что искать надо не «там, где мы помним», а по всему
// тексту, который покидает расширение: собранный конверт, тело запроса к приёмнику.
// Тест нарочно не перечисляет поля — контракт §5 стерегут другие тесты, а этот
// отвечает на один вопрос: встретился ли в исходящих данных хоть один канареечный
// кусок. Если встретился — значит сборка тащит наружу больше, чем обещано в README.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createStore } from '../src/lib/storage.js';
import { grant } from '../src/lib/consent.js';
import { createHandler, MESSAGE_PRODUCTS, MESSAGE_STATE } from '../src/background.js';
import { createQueue } from '../src/lib/queue.js';
import { receiverUrl } from '../src/lib/config.js';
import { ENVELOPE_FIELDS } from '../src/lib/envelope.js';
import { geohash } from '../src/lib/zone.js';
import { envelopeFromObservation } from '../src/background.js';
import {
  CAPTURED,
  ID as SHOP_ID,
  parseCaptured,
  productsFromState,
  zoneFromState,
} from '../src/adapters/lavka.js';

const ADDRESS = 'Москва, Канареечная аллея, дом 77, корпус 3, квартира 13';
const PHONE = '+7 999 123-45-67';
const EMAIL = 'kanareyka-77@example.invalid';
const LAT = 55.7001234;
const LON = 37.6001234;

// Что искать в любом исходящем тексте. «Канареечная» — без номера дома: если адрес
// разрежут или переклеят, эта часть всё равно найдётся. Координаты — строкой, как
// они выглядели бы в JSON.
const CANARIES = Object.freeze([
  ADDRESS,
  'Канареечная',
  'квартира 13',
  PHONE,
  EMAIL,
  String(LAT),
  String(LON),
]);

const EGG = {
  id: '55ed76e6da8941c0bab1218787e45877000200010001',
  longTitle: 'Яйцо куриное СО «Из Лавки»',
  amount: '10 шт.',
  currentPrice: 130,
  oldPrice: 145,
  available: true,
  discountPricing: { discountCategory: 'targeted_promo' },
};

// Состояние страницы ровно в той форме, в какой его читает адаптер, но с канареечным
// адресом вместо настоящего: телефон и почта тут нарочно — магазин их хранит рядом с
// адресом, и именно они первыми просочились бы, если бы адаптер отдавал адрес целиком.
const STATE = {
  storage: { depotType: 'regular' },
  startup: { depotId: '108603' },
  currentAddress: {
    name: ADDRESS,
    fullAddress: ADDRESS,
    phone: PHONE,
    email: EMAIL,
    lat: LAT,
    lon: LON,
    geoPoint: { lat: LAT, lon: LON },
  },
  products: { regular: [EGG], supermarket: [], cafe: [] },
};

const TS = '2026-12-01T21:00:03+03:00';
const NOW = new Date(2026, 11, 1, 21, 0, 3);
const HOUR = '2026-12-01T21';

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
      for (const key of Array.isArray(keys) ? keys : [keys]) delete bag[key];
    },
    bag,
  };
}

function assertNoCanary(text, what) {
  const haystack = String(text);
  for (const canary of CANARIES) {
    assert.ok(
      !haystack.includes(canary),
      `${what}: наружу ушёл канареечный кусок «${canary}»`,
    );
  }
}

// Конверт собирается той же функцией, что работает в бою (`background.js`), — иначе
// тест проверял бы мою копию сборки, а не то, что уходит с устройства.
function envelopeFromPage() {
  const zone = zoneFromState(STATE, SHOP_ID);
  return envelopeFromObservation({
    observation: {
      shop: SHOP_ID,
      sku: EGG.id,
      zkey: zone.zkey,
      gh5Coarse: zone.gh5Coarse,
      ts: TS,
      hour: HOUR,
      priceMinor: 13000,
      baseMinor: 14500,
      unit: 'шт.',
      amountValue: 10,
      flags: ['discount:targeted_promo'],
    },
    installH: '0123456789abcdef',
    dayN: 3,
    device: { os: 'android', browser: 'firefox' },
  });
}

test('товар со страницы несёт только поля контракта, но не название и не адрес', () => {
  const products = productsFromState(STATE, SHOP_ID);
  assert.equal(products.length, 1, 'товар активного канала должен читаться');
  assert.deepEqual(
    Object.keys(products[0]).sort(),
    ['amountValue', 'baseMinor', 'flags', 'priceMinor', 'shop', 'sku', 'unit'],
    'в записи товара появилось новое поле — оно уйдёт в конверт',
  );
  assertNoCanary(JSON.stringify(products), 'запись товара');
});

test('зона: даркстор и ячейка ~1,2 км, но не координаты', () => {
  const zone = zoneFromState(STATE, SHOP_ID);
  assert.ok(zone, 'зона должна собираться: даркстор и координаты на месте');
  assert.equal(zone.zkey.split('@')[0], 'lavka:108603');
  assert.equal(zone.zkey.split('@')[1], geohash(LAT, LON, 6), 'ячейка зоны — ровно 6 знаков');

  // Точная ячейка (10 знаков ≈ метр) сделала бы ключ зоны адресом: её внутри быть не должно.
  assert.ok(!zone.zkey.includes(geohash(LAT, LON, 10)), 'в ключе зоны видна точная ячейка');
  assert.equal(zone.gh5Coarse, geohash(LAT, LON, 5), 'грубая ячейка — 5 знаков');
  assertNoCanary(JSON.stringify(zone), 'зона');
});

test('собранный конверт: поля ровно по §5 и ни одного канареечного куска', () => {
  const envelope = envelopeFromPage();
  assert.ok(envelope, 'конверт должен собираться');
  assert.deepEqual(Object.keys(envelope), ENVELOPE_FIELDS, 'порядок и состав полей разошлись с §5');
  assertNoCanary(JSON.stringify(envelope), 'конверт');
  assert.equal(envelope.install_h, '0123456789abcdef', 'псевдоним установки должен доехать: по нему удаляют');
});

test('тело запроса к приёмнику: без адреса, без координат, без куки и Referer', async () => {
  const store = createStore(fakeArea());
  await grant(store); // без согласия очередь конверты не берёт — это отдельный тест, не этот

  const calls = [];
  const queue = createQueue({
    store,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    },
  });

  const envelope = envelopeFromPage();
  const queued = await queue.enqueue([envelope]);
  assert.equal(queued.queued, 1, 'конверт должен встать в очередь');

  const result = await queue.flush();
  assert.equal(result.sent, 1, 'конверт должен уйти');
  assert.equal(calls.length, 1, 'должен быть ровно один запрос');
  assert.equal(calls[0].url, receiverUrl('envelopes'), 'запрос ушёл не на тот маршрут');

  const body = calls[0].init.body;
  assert.equal(typeof body, 'string', 'тело должно быть строкой JSON');
  assertNoCanary(body, 'тело запроса');

  const payload = JSON.parse(body);
  assert.deepEqual(Object.keys(payload).sort(), ['envelopes', 'v'], 'в теле лишние поля');
  assert.equal(payload.v, 1, 'версия формата пачки');
  assert.deepEqual(Object.keys(payload.envelopes[0]), ENVELOPE_FIELDS);

  // Куки и Referer: без этого в заголовках уехали бы адрес страницы и сессия.
  assert.equal(calls[0].init.credentials, 'omit', 'запрос должен идти без куки');
  assert.equal(calls[0].init.referrerPolicy, 'no-referrer', 'Referer отправлять нельзя');
});

test('перехваченный ответ отдаёт дальше только товары и зону', () => {
  const out = parseCaptured({
    kind: CAPTURED.SERVICE_INFO,
    // Координаты приходят в теле запроса страницы: lat и lon в обратном порядке.
    position: [LON, LAT],
    body: { depotId: '108603' },
  });

  assert.deepEqual(Object.keys(out).sort(), ['products', 'zone'], 'в разборе появилось новое поле');
  assert.ok(out.zone, 'зона должна собираться из перехваченного ответа');
  assertNoCanary(JSON.stringify(out), 'разобранный перехваченный ответ');
});

// Тело ответа страницы адрес содержит: магазин кладёт туда адрес доставки рядом с товарами.
// Значит самое опасное место — не сборка конверта, а момент, когда перехваченное тело
// доезжает до фона. Проверяем границу целиком: сообщение с телом, продукт с лишними полями
// и зона из канареечных координат — и после этого ни в хранилище, ни в очереди, ни в ответе
// попапу канареечного адреса быть не должно.
test('перехваченное тело с адресом доезжает до фона: адрес не оседает ни в хранилище, ни в запросе', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, '2026-12-01T21:00:00+03:00');

  const calls = [];
  const queue = createQueue({
    store,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    },
  });
  const handle = createHandler({ store, now: () => NOW, queue });

  const zone = zoneFromState(STATE, SHOP_ID);
  const reply = await handle({
    type: MESSAGE_PRODUCTS,
    shop: SHOP_ID,
    zone,
    // Продукт как его отдаёт адаптер, но с лишними полями со страницы: название, адрес, телефон.
    products: [
      {
        shop: SHOP_ID,
        sku: EGG.id,
        priceMinor: 13000,
        baseMinor: 14500,
        unit: 'шт.',
        amountValue: 10,
        flags: ['discount:targeted_promo'],
        longTitle: 'Яйцо куриное СО «Из Лавки»',
        currentAddress: { name: ADDRESS, phone: PHONE, geoPoint: { lat: LAT, lon: LON } },
      },
    ],
    // Тело ответа, из которого всё это прочитано, приходит тем же сообщением.
    raw: { product: { id: EGG.id }, currentAddress: { name: ADDRESS, phone: PHONE } },
    position: [LON, LAT],
  });

  assertNoCanary(JSON.stringify(reply), 'ответ обработчика');
  assertNoCanary(JSON.stringify(area.bag), 'хранилище после наблюдения');

  assert.equal(calls.length, 1, 'наблюдение должно уехать одним запросом');
  assertNoCanary(calls[0].init.body, 'тело запроса');
  const envelope = JSON.parse(calls[0].init.body).envelopes[0];
  assert.deepEqual(Object.keys(envelope), ENVELOPE_FIELDS, 'в запрос должен уехать конверт §5');
  assert.equal(envelope.zone, zone.zkey, 'зона — даркстор и ячейка');
  assert.ok(!envelope.zone.includes(geohash(LAT, LON, 10)), 'в конверт попала точная ячейка, а не грубая');
});

test('состояние для попапа собирается без адреса и без координат', async () => {
  const area = fakeArea();
  const store = createStore(area);
  await grant(store, '2026-12-01T21:00:00+03:00');
  const handle = createHandler({ store, now: () => NOW });

  await handle({
    type: MESSAGE_PRODUCTS,
    shop: SHOP_ID,
    zone: zoneFromState(STATE, SHOP_ID),
    products: [
      {
        shop: SHOP_ID,
        sku: EGG.id,
        priceMinor: 13000,
        baseMinor: 14500,
        unit: 'шт.',
        amountValue: 10,
        flags: [],
        currentAddress: { name: ADDRESS, phone: PHONE },
      },
    ],
  });

  const state = await handle({ type: MESSAGE_STATE });
  assert.equal(state.ok, true);
  assertNoCanary(JSON.stringify(state), 'состояние попапа');
});
