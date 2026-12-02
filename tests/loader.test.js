// Загрузчик площадки: отметка «в этом документе я уже стою» и выход во фреймах.
//
// Зачем отдельный файл. С 02.12.2026 (реш. 1.b) загрузчик ставит не только браузер при
// загрузке документа, но и само расширение — в уже открытые вкладки, сразу после согласия.
// Значит, один документ может увидеть загрузчик дважды, и второй экземпляр обязан выйти
// сразу. Это не косметика: второй экземпляр завёл бы свои группы и отправил те же товары
// ещё раз, а приёмник считает строки — «одна установка» в агрегате стала бы «двумя», то
// есть наблюдение одного человека выглядело бы как два разных покупателя.
//
// Проверяется настоящий файл `src/content/loader.js` (он классический скрипт, поэтому
// запускается в контексте `node:vm` с заглушками браузера), причём запускается дважды в
// ОДНОМ контексте — ровно так, как это сделал бы браузер при повторной вставке.
//
// Адаптеры в vm недоступны (динамический `import` внутри vm без `--experimental-vm-modules`
// не работает), и это здесь не помеха, а часть проверки: отметка ставится ДО первой
// асинхронной паузы, поэтому второй запуск не имеет права дойти даже до попытки прочитать
// адаптер. Ловится именно это: ни одного нового вызова `getURL`, ни одной новой подписки,
// ни одного сообщения — ни в момент паузы, ни после неё.

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(path.join(here, '..', 'src', 'content', 'loader.js'), 'utf8');

const PAGE = 'https://lavka.yandex.ru/category/moloko';
// В vm первый же адаптер заканчивается сбоем импорта: «сколько адаптеров» здесь значит
// ровно «дошёл до первого». Это не мешает проверке — отметка ставится до паузы.

// Заглушки браузера: ровно то, к чему обращается loader.js.
function world({ frame = false, installed = false } = {}) {
  const calls = { getURL: [], listeners: [], posted: [], sent: [], warnings: [] };
  const window = {
    addEventListener(name, fn) {
      calls.listeners.push({ name, fn });
    },
    postMessage(message) {
      calls.posted.push(message);
    },
  };
  // Во фрейме window.top — не window; вне фрейма это тот же объект.
  window.top = frame ? { top: null } : window;

  const sandbox = {
    window,
    location: { href: PAGE, origin: 'https://lavka.yandex.ru' },
    console: { warn: (...args) => calls.warnings.push(args) },
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: { getElementById: () => null },
    browser: {
      runtime: {
        getURL(entry) {
          calls.getURL.push(entry);
          return entry;
        },
        async sendMessage(message) {
          calls.sent.push(message);
          return { ok: true, saved: 1 };
        },
      },
    },
  };
  if (installed) sandbox.__fpLoaderInstalled = true;
  return { sandbox: vm.createContext(sandbox), calls };
}

function install(sandbox) {
  vm.runInContext(SOURCE, sandbox, { filename: 'loader.js' });
}

// Загрузчик — классический скрипт с асинхронной оболочкой: синхронная часть (отметка,
// выход во фрейме) выполняется сразу, остальное — в микротасках. Пустой таймер их и
// отпускает: без него мы бы сравнивали состояние «в середине работы».
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function snapshot(calls) {
  return {
    getURL: calls.getURL.length,
    listeners: calls.listeners.length,
    posted: calls.posted.length,
    sent: calls.sent.length,
    warnings: calls.warnings.length,
  };
}

test('загрузчик: второй запуск после первого не делает ничего', async () => {
  const { sandbox, calls } = world();

  install(sandbox);
  assert.equal(sandbox.__fpLoaderInstalled, true, 'отметка «уже стою» не поставлена сразу');
  await settle();

  const before = snapshot(calls);
  // В vm `import` не работает и заканчивается названным сбоем: первый запуск доходит до
  // первого же адаптера и останавливается. Для этой проверки важно ровно одно — что он
  // дошёл до первой асинхронной паузы, а отметка уже стоит.
  assert.equal(before.getURL, 1, 'первый запуск должен дойти до чтения первого адаптера');
  assert.equal(before.warnings, 1, 'сбой обязан быть назван, а не проглочен');

  install(sandbox);
  await settle();
  assert.deepEqual(
    snapshot(calls),
    before,
    'второй экземпляр обязан выйти по отметке: ни чтения адаптеров, ни подписок, ни отправки',
  );
});

test('загрузчик: второй запуск в асинхронную паузу первого тоже не делает ничего', async () => {
  // Контроль: та же первая оболочка, но без второй вставки.
  const control = world();
  install(control.sandbox);
  await settle();
  const alone = snapshot(control.calls);

  const { sandbox, calls } = world();
  install(sandbox);
  // Первая оболочка уже просит первый адаптер и стоит на `await`: это ровно та пауза,
  // в которую попадает повторная вставка. Отметка к этому моменту обязана стоять.
  assert.equal(snapshot(calls).getURL, 1, 'первый запуск успевает запросить только первый адаптер');

  install(sandbox);
  await settle();
  assert.deepEqual(snapshot(calls), alone, 'повторная вставка в паузу не добавила ни одного шага');
});

test('загрузчик: во фрейме не работает и адаптеры не читает', () => {
  const { sandbox, calls } = world({ frame: true });
  install(sandbox);
  assert.equal(calls.getURL.length, 0, 'во фрейме читать адаптеры незачем: цен там нет');
  assert.equal(calls.listeners.length, 0);
  assert.equal(calls.posted.length, 0, 'во фрейме сигнал «слушаю» тоже не нужен');
  // Отметка при этом ставится: повторная вставка в тот же фрейм должна выйти так же быстро.
  assert.equal(sandbox.__fpLoaderInstalled, true);
});

test('загрузчик: с уже поставленной отметкой не трогает даже свои же адаптеры', () => {
  const { sandbox, calls } = world({ installed: true });
  install(sandbox);
  assert.equal(calls.getURL.length, 0);
  assert.equal(calls.listeners.length, 0);
  assert.equal(calls.posted.length, 0);
  assert.equal(sandbox.__fpLoaderInstalled, true);
});
