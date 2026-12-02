// Перехватчик страницы: что именно он передаёт в расширение и что не передаёт.
//
// Это граница, где адрес доставки физически рядом: тело запроса страницы содержит
// адрес, а тела ответов — данные склада. Проверяется настоящий файл
// `src/content/bridge.js` (он классический скрипт, поэтому запускается в изолированном
// контексте `node:vm` с заглушками браузера), а не его пересказ: обещание «тело запроса
// целиком не пересылается» иначе проверялось бы по комментарию в коде.
//
// Тест ловит три ошибки, каждая из которых тихая: пересылку тела запроса, чтение ответа
// чужого хоста (путь совпадает — хост нет) и полное отсутствие пересылки, из-за которого
// расширение просто перестанет видеть цены.

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(path.join(here, '..', 'src', 'content', 'bridge.js'), 'utf8');

const PAGE = 'https://lavka.yandex.ru/lavka';
const ADDRESS = 'Москва, Канареечная аллея, дом 77, корпус 3, квартира 13';
const PHONE = '+7 999 123-45-67';
const LAT = 55.7001234;
const LON = 37.6001234;
// Что перехватчик не имеет права передавать дальше. Координаты сюда НЕ входят: пара
// чисел position.location передаётся намеренно — из неё локально считается грубая ячейка
// зоны. Проверяется другое: что адрес и телефон из тела запроса остаются странице.
const PRIVATE = [ADDRESS, 'Канареечная', 'квартира 13', PHONE];

const PRODUCT_PATH = '/api/v1/providers/v1/product';
const SERVICE_PATH = '/api/v1/providers/v2/service-info';
const UPSALE_PATH = '/api/v1/providers/v2/upsale/product-card';

// Тело запроса страницы: именно так выглядит запрос, в котором лежит адрес доставки.
function pageRequestBody() {
  return JSON.stringify({
    position: { location: [LON, LAT] },
    currentAddress: { name: ADDRESS, phone: PHONE, geoPoint: { lat: LAT, lon: LON } },
    cart: [{ sku: '1', count: 2 }],
  });
}

function fakeResponse(body) {
  return {
    clone() {
      return { text: async () => body };
    },
  };
}

// Заглушки браузера: ровно то, к чему обращается bridge.js.
function runBridge({ href = PAGE, respond = () => fakeResponse('{"ok":true}'), listening = true } = {}) {
  const url = new URL(href);
  const posted = [];
  const seen = [];
  const listeners = {};

  class FakeXhr {
    constructor() {
      this.listeners = {};
      this.responseText = '';
      this.responseType = '';
    }
    open(method, target) {
      this.__url = String(target);
    }
    send() {
      // Настоящий XHR отвечает сам; здесь ответ задаёт тест.
      this.responseText = respond(this.__url)?.responseText ?? '';
      for (const listener of this.listeners.load ?? []) listener();
    }
    addEventListener(name, fn) {
      (this.listeners[name] ??= []).push(fn);
    }
  }

  const window = {
    fetch: async (input) => {
      const target = typeof input === 'string' ? input : (input && input.url) || '';
      seen.push(target);
      return respond(target);
    },
    postMessage: (message) => posted.push(message),
    addEventListener: (name, fn) => {
      (listeners[name] ??= []).push(fn);
    },
  };
  window.XMLHttpRequest = FakeXhr;

  // Заглушку history отдаём наружу: переход внутри приложения перехватывается в том же мире.
  const history = { pushState() {}, replaceState() {} };
  const context = vm.createContext({
    window,
    location: { href, origin: url.origin, host: url.host },
    history,
    XMLHttpRequest: FakeXhr,
    URL,
    console: { log() {}, warn() {} },
  });
  vm.runInContext(SOURCE, context, { filename: 'bridge.js' });

  // Стенд моста повторяет настоящий порядок: изолированный мир поднимается позже и,
  // подписавшись, шлёт сигнал «слушаю». По умолчанию считаем, что слушатель уже есть
  // (так ведёт себя браузер к моменту первых ответов площадки); тесты про очередь
  // зовут с listening: false и шлют сигнал сами.
  const listening_ = (data, extra = {}) => {
    for (const fn of listeners.message ?? []) {
      fn({ source: window, origin: url.origin, data, ...extra });
    }
  };
  if (listening) listening_({ __fp: 'fp:listening' });

  return { window, posted, seen, history, ready: listening_, listeners };
}

// Объекты из контекста `vm` принадлежат другому миру: у них свои прототипы, и
// `deepStrictEqual` на них падает при совпадающих значениях. Поэтому сравниваем
// «простое» значение — так тест падает только на расхождении данных.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function onlyCapture(posted) {
  const captured = posted.filter((message) => message && message.__fp === 'fp:capture');
  assert.equal(captured.length, 1, `ожидалось одно сообщение-перехват, пришло ${captured.length}`);
  return captured[0];
}

function assertNoPrivate(value, what) {
  const text = JSON.stringify(value);
  for (const needle of PRIVATE) {
    assert.ok(!text.includes(needle), `${what}: перехватчик передал кусок адреса «${needle}»`);
  }
}

test('fetch площадки: пересылается тело ответа и пара чисел из запроса, но не адрес', async () => {
  const body = JSON.stringify({ product: { id: '55ed', currentPrice: 130 } });
  const { window, posted } = runBridge({ respond: () => fakeResponse(body) });

  await window.fetch(PRODUCT_PATH, { method: 'POST', body: pageRequestBody() });

  const capture = onlyCapture(posted);
  assert.equal(capture.kind, 'product');
  assert.deepEqual(plain(capture.position), [LON, LAT], 'из запроса берутся ровно две координаты');
  assert.equal(capture.body.product.currentPrice, 130, 'тело ответа должно доехать: иначе цен не будет');

  // Главное: адрес и телефон из тела запроса дальше не уходят — ни в сообщении, ни в чём-либо ещё.
  assertNoPrivate({ capture, posted }, 'перехват fetch');
  // Координаты — единственное, что берётся из запроса: они лежат отдельным полем, а не внутри тела,
  // и в теле ответа их нет (иначе они уехали бы в хранилище вместе с товарами).
  assert.ok(!JSON.stringify(capture.body).includes(String(LAT)), 'координаты не должны лежать в теле');
  assert.ok(!JSON.stringify(capture.body).includes(String(LON)), 'координаты не должны лежать в теле');
});

test('fetch чужого хоста с тем же путём: не пересылается ничего', async () => {
  const { window, posted } = runBridge();

  await window.fetch(`https://evil.example${PRODUCT_PATH}`, { method: 'POST', body: pageRequestBody() });

  assert.deepEqual(
    posted.filter((message) => message && message.__fp === 'fp:capture'),
    [],
    'ответ чужого хоста читать незачем: путь совпал, а хост другой',
  );
});

test('fetch на другой путь площадки: пересылается только объявленное', async () => {
  const { window, posted } = runBridge();

  await window.fetch('/api/v1/providers/v1/orders', { method: 'POST', body: pageRequestBody() });

  assert.deepEqual(posted.filter((message) => message && message.__fp === 'fp:capture'), [], 'неизвестный путь');
});

test('объявленные адреса площадки пересылаются все три', async () => {
  const { window, posted } = runBridge();

  for (const target of [PRODUCT_PATH, SERVICE_PATH, UPSALE_PATH]) {
    await window.fetch(target, { method: 'POST', body: pageRequestBody() });
  }

  const kinds = posted.filter((m) => m && m.__fp === 'fp:capture').map((m) => m.kind);
  assert.deepEqual(kinds, ['product', 'service-info', 'upsale']);
});

test('XMLHttpRequest: тот же маршрут, тот же ответ, чужая страница остаётся в стороне', () => {
  const { window, posted } = runBridge({ respond: () => ({ responseText: '{"product":{"id":"55ed"}}' }) });

  const xhr = new window.XMLHttpRequest();
  xhr.open('POST', SERVICE_PATH);
  xhr.send(pageRequestBody());

  const capture = onlyCapture(posted);
  assert.equal(capture.kind, 'service-info');
  assert.deepEqual(plain(capture.position), [LON, LAT]);
  assertNoPrivate({ capture, posted }, 'перехват XHR');

  const foreign = new window.XMLHttpRequest();
  foreign.open('POST', `https://evil.example${SERVICE_PATH}`);
  foreign.send(pageRequestBody());
  assert.equal(posted.filter((m) => m && m.__fp === 'fp:capture').length, 1, 'чужой хост не перехватываем');
});

test('переход внутри приложения: изолированный мир получает только сигнал, без данных', () => {
  const { history, posted } = runBridge();
  assert.deepEqual(posted, [], 'до перехода сообщений нет');

  history.pushState({}, '', '/lavka/product/55ed');

  assert.deepEqual(
    plain(posted),
    [{ __fp: 'fp:capture', kind: 'nav', position: null, body: null }],
    'на переходе уходит только сигнал: перечитать страницу, без координат и тел',
  );
});

// ── Замер имён запросов (реш. 2.a от 02.12.2026) ──────────────────────────────────────
// Имя пути нужно, чтобы вписать в перехват адрес, которого мы не знаем. Проверяется, что
// имя уходит: один раз на документ, без строки параметров (в ней едет адрес доставки), без
// тела запроса и никогда — для чужого хоста.

function seenMessages(posted) {
  return posted.filter((message) => message && message.__fp === 'fp:seen');
}

test('замер: имя незнакомого адреса уходит один раз и без строки параметров', async () => {
  const { window, posted } = runBridge();

  const target = '/api/v1/providers/v1/catalog?position[location][0]=37.6&position[location][1]=55.7';
  await window.fetch(target, { method: 'POST', body: pageRequestBody() });
  await window.fetch(target, { method: 'POST', body: pageRequestBody() });

  const names = seenMessages(posted);
  assert.equal(names.length, 1, 'имя одного адреса называется один раз, а не на каждый запрос');
  assert.equal(names[0].path, '/api/v1/providers/v1/catalog', 'в замер идёт путь без параметров');
  assert.equal(names[0].body, undefined, 'тела запроса в замере нет и быть не должно');
  assert.ok(!JSON.stringify(names[0]).includes('position'), 'в замер уехала строка параметров запроса');
  assertNoPrivate({ names }, 'замер имён');
});

test('замер: чужой хост не называется даже именем', async () => {
  const { window, posted } = runBridge();

  await window.fetch('https://evil.example/api/v1/providers/v1/catalog');

  assert.deepEqual(seenMessages(posted), [], 'имя чужого запроса не уходит: он нам не нужен и названным');
});

test('замер: имя приходит и от XMLHttpRequest', () => {
  const { window, posted } = runBridge();

  const xhr = new window.XMLHttpRequest();
  xhr.open('GET', '/api/v1/providers/v1/category-list?limit=20');
  xhr.send();

  const names = seenMessages(posted);
  assert.equal(names.length, 1);
  assert.equal(names[0].path, '/api/v1/providers/v1/category-list');
});

test('замер: корень сайта не значится, а относительный адрес называется как путь', async () => {
  const { window, posted } = runBridge();

  await window.fetch('https://lavka.yandex.ru/');
  assert.deepEqual(seenMessages(posted), [], 'корень сайта — не имя запроса: пути у него нет');

  // Относительный адрес — настоящий запрос того же сайта, поэтому называется как путь. Отличить
  // его от мусора нечем и незачем: страница запрашивала именно этот адрес, и имя у него есть.
  await window.fetch('api/v1/providers/v1/catalog');
  const names = seenMessages(posted);
  assert.equal(names.length, 1);
  assert.equal(names[0].path, '/api/v1/providers/v1/catalog');
});

// ── Очередь до первого слушателя (реш. 3.b от 01.12.2026) ──────────────────────────────
// Мост стартует на document_start, изолированный мир — на document_idle. Ответ площадки,
// пришедший в этот промежуток, раньше пропадал молча: замер стенда показывал 3 товара из 5.
// Тесты ниже держат обе стороны договора: накопленное не теряется и не отдаётся дважды.

test('очередь: ответы до сигнала «слушаю» не теряются, а уходят пачкой после него', async () => {
  const product = JSON.stringify({ product: { id: '55ed', currentPrice: 130 } });
  const { window, posted, ready, history } = runBridge({ listening: false, respond: () => fakeResponse(product) });

  await window.fetch(PRODUCT_PATH, { method: 'POST', body: pageRequestBody() });
  history.pushState({}, '', '/lavka/product/55ed');
  assert.deepEqual(posted, [], 'до сигнала наружу не уходит ничего: слушателя ещё нет');

  ready({ __fp: 'fp:listening' });

  // Порядок с 02.12.2026 (реш. 2.a) начинается с имени адреса: замер идёт через ту же
  // очередь, что и перехват, — отдельного канала у него нет и быть не должно.
  const kinds = posted.map((message) => message.kind);
  assert.deepEqual(kinds, ['seen', 'product', 'nav'], 'накопленное обязано доехать и в том же порядке');
  const product_ = posted.find((message) => message.kind === 'product');
  assert.equal(product_.body.product.currentPrice, 130, 'тело ответа — тоже: иначе цены не будет');
  assertNoPrivate({ posted }, 'отложенная пересылка');
});

test('очередь: после сигнала сообщения уходят сразу и повторно не отдаются', async () => {
  const { window, posted, ready } = runBridge({
    listening: false,
    respond: () => fakeResponse('{"product":{"id":"55ed"}}'),
  });

  const captures = () => posted.filter((message) => message && message.__fp === 'fp:capture').length;

  await window.fetch(PRODUCT_PATH, { method: 'POST', body: pageRequestBody() });
  ready({ __fp: 'fp:listening' });
  assert.equal(captures(), 1, 'накопленное ушло один раз');
  const afterFirst = posted.length;

  await window.fetch(SERVICE_PATH, { method: 'POST', body: pageRequestBody() });
  assert.equal(captures(), 2, 'после сигнала пересылка идёт сразу');
  assert.equal(posted.length, afterFirst + 2, 'вместе с ответом уходит и имя пути — тоже один раз');

  ready({ __fp: 'fp:listening' });
  assert.equal(posted.length, afterFirst + 2, 'повторный сигнал не должен отдавать одно и то же дважды');
});

test('очередь: чужое сообщение за сигнал не принимается', async () => {
  const { window, posted, listeners } = runBridge({ listening: false, respond: () => fakeResponse('{"ok":true}') });

  await window.fetch(PRODUCT_PATH, { method: 'POST', body: pageRequestBody() });

  // Так выглядит попытка страницы (или другого расширения) разбудить нас раньше времени:
  // подтверждаем, что сигнал обязан быть от своего окна и с известной меткой.
  for (const fn of listeners.message) {
    fn({ source: {}, origin: 'https://lavka.yandex.ru', data: { __fp: 'fp:listening' } });
    fn({ source: window, origin: 'https://evil.example', data: { __fp: 'fp:listening' } });
    fn({ source: window, origin: 'https://lavka.yandex.ru', data: { __fp: 'fp:capture' } });
    fn({ source: window, origin: 'https://lavka.yandex.ru', data: null });
  }
  assert.deepEqual(posted, [], 'чужие сообщения не открывают очередь');
});

test('очередь: без слушателя она не растёт бесконечно, а считает выброшенное', async () => {
  const { window, posted } = runBridge({ listening: false, respond: () => fakeResponse('{"ok":true}') });

  for (let i = 0; i < 60; i += 1) {
    await window.fetch(PRODUCT_PATH, { method: 'POST', body: pageRequestBody() });
  }

  assert.deepEqual(posted, [], 'наружу по-прежнему ничего: слушателя нет');
  // 60 ответов плюс одно имя пути (замер, реш. 2.a) — это 61 сообщение при потолке 50.
  // Имя пути здесь и есть самое старое, поэтому выбрасывается первым: замер уступает ценам.
  assert.equal(window.__fpDropped, 11, 'за потолком очереди (50) выброшенное обязано быть посчитано');
});
