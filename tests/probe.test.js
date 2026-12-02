// Замер имён запросов (реш. 2.a от 02.12.2026): чистая часть и настоящая проводка загрузчика.
//
// Что здесь проверяется и почему именно так.
//
// 1. Чистая часть (`src/lib/probe.js`) — имя пути из строки адреса. Это то место, где в
//    замер мог бы утечь адрес доставки: в параметрах запроса площадки он и лежит. Поэтому
//    отдельно проверяется, что строка параметров не попадает в имя ни при каких условиях,
//    что чужой хост не называется даже именем и что известные три адреса отсеиваются.
//
// 2. Проводка загрузчика — настоящим импортом, а не в `node:vm`. В vm адаптеры не грузятся
//    (динамический import внутри vm без флага не работает), а здесь важно ровно это: что
//    загрузчик, подняв настоящий адаптер, отдаёт имя в background, отсеивает известное и не
//    повторяет одно имя дважды. Без такой проверки замер мог бы молча ничего не делать —
//    и владелец, обойдя разделы, увидел бы пустой список и не узнал бы почему.

import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { KNOWN_PATHS, MAX_PROBE_PATH_LEN, knownPath, probePath } from '../src/lib/probe.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Корень пакета: getURL отдаёт путь от него («src/lib/groups.js»), а не от src/.
const ROOT = path.resolve(here, '..');
const HOST = 'lavka.yandex.ru';
const CATALOG = '/api/v1/providers/v1/catalog';

test('имя пути: строка параметров в замер не попадает', () => {
  const url = `${CATALOG}?position[location][0]=37.6&position[location][1]=55.7&address=${encodeURIComponent('Москва, Канареечная аллея, 77')}`;
  assert.equal(probePath(url, HOST), CATALOG);
  assert.equal(probePath(`${CATALOG}#fragment`, HOST), CATALOG, 'якорь — тоже не имя');
});

test('имя пути: чужой хост не называется даже именем', () => {
  assert.equal(probePath(`https://evil.example${CATALOG}`, HOST), null);
  assert.equal(probePath(`https://lavka.yandex.ru.evil.example${CATALOG}`, HOST), null);
});

test('имя пути: известные адреса и корень отсеиваются', () => {
  for (const known of KNOWN_PATHS) {
    assert.equal(probePath(known, HOST), null, `${known} и так под перехватом`);
    assert.equal(knownPath(known), true);
  }
  assert.equal(probePath('/', HOST), null);
  assert.equal(probePath('', HOST), null);
  assert.equal(probePath(null, HOST), null);
  assert.equal(probePath(42, HOST), null);
});

test('имя пути: слишком длинное имя не берётся', () => {
  const long = `/${'a'.repeat(MAX_PROBE_PATH_LEN)}`;
  assert.equal(probePath(long, HOST), null, 'имя длиннее предела — это уже не имя адреса');
  assert.equal(probePath(`/${'a'.repeat(10)}`, HOST), `/${'a'.repeat(10)}`);
});

// Загрузчик запускается настоящим импортом: адаптер грузится динамически (в vm это
// невозможно), поэтому проверяется вся цепочка «мост назвал имя → загрузчик отфильтровал →
// ушло в background». Глобальные имена ставим сами: loader.js — классический скрипт, он
// живёт в браузере, где window, location и document есть, а в Node их нет.
async function runLoader() {
  const sent = [];
  const listeners = [];
  const window = {
    addEventListener(name, fn) {
      listeners.push({ name, fn });
    },
    postMessage() {},
  };
  window.top = window;

  globalThis.window = window;
  globalThis.location = { href: `https://${HOST}/lavka`, origin: `https://${HOST}`, host: HOST };
  globalThis.document = { getElementById: () => null };
  globalThis.browser = {
    runtime: {
      getURL: (relative) => pathToFileURL(path.join(ROOT, relative)).href,
      async sendMessage(message) {
        sent.push(message);
        return { ok: true, saved: 1 };
      },
    },
  };
  // Отметка «уже стоит» ставится модулем на верхнем уровне, а импорт кэшируется по адресу:
  // без сброса второй запуск вышел бы сразу, ничего не зарегистрировав.
  delete globalThis.__fpLoaderInstalled;

  const target = pathToFileURL(path.join(ROOT, 'src', 'content', 'loader.js')).href;
  await import(`${target}?probe=${listeners.length}-${sent.length}-${Math.random()}`);
  // Даём отработать динамическим импортам загрузчика (groups.js, probe.js, адаптер).
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));

  const fire = (data) => {
    for (const listener of listeners.filter((item) => item.name === 'message')) {
      listener.fn({ source: window, origin: `https://${HOST}`, data });
    }
  };
  return { sent, listeners, fire };
}

test('загрузчик: имя незнакомого адреса уходит в background один раз', async () => {
  const { sent, listeners, fire } = await runLoader();
  assert.ok(
    listeners.some((item) => item.name === 'message'),
    'загрузчик не подписался на сообщения — значит адаптер не поднялся и замер не работает',
  );

  fire({ __fp: 'fp:seen', kind: 'seen', path: `${CATALOG}?position[location][0]=37.6` });
  fire({ __fp: 'fp:seen', kind: 'seen', path: CATALOG });
  // Известный адрес: он и так под перехватом, в замере ему делать нечего.
  fire({ __fp: 'fp:seen', kind: 'seen', path: KNOWN_PATHS[0] });
  // Чужой хост: страница могла бы прислать такое сообщение сама.
  fire({ __fp: 'fp:seen', kind: 'seen', path: `https://evil.example${CATALOG}` });

  const seen = sent.filter((message) => message && message.type === 'fp:seen');
  assert.deepEqual(seen, [{ type: 'fp:seen', path: CATALOG }], 'одно имя — одно сообщение, и без параметров');
});

test('загрузчик: сообщение замера не подменяет перехват', async () => {
  const { sent, fire } = await runLoader();

  // Перехваченный ответ, в котором разобрать нечего: загрузчик обязан не принять его за
  // имя и вообще не путать два канала — у них разные метки (`fp:capture` и `fp:seen`).
  fire({ __fp: 'fp:capture', kind: 'product', position: null, body: {} });

  assert.deepEqual(sent.filter((message) => message && message.type === 'fp:seen'), []);
});
