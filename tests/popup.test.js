// Попап: что он показывает и что прячет.
//
// Файла тестов на попап до сих пор не было: его поведение проверялось глазами на живой
// странице. С 02.12.2026 (реш. 2.a) в попапе появился блок замера имён, и у него есть
// свойство, которое глазами проверяется плохо: блок обязан быть **скрыт**, когда список
// пуст. Ошибка тут выглядит как «у всех волонтёров в попапе висят непонятные строки
// api…», и заметить её можно было бы только после публикации.
//
// Проверяется настоящий `src/popup/popup.js` в подставном DOM: импорт модуля запускает ту
// же самую отрисовку, что и в браузере, а `runtime.sendMessage` отдаёт заранее заданное
// состояние — ровно то, что вернул бы background.

import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const POPUP = pathToFileURL(path.resolve(here, '..', 'src', 'popup', 'popup.js')).href;

// Подставной DOM: узлы по id, дети-массивы, ничего лишнего. Столько, сколько нужно
// popup.js, — и не больше: тест обязан падать, если попап начнёт требовать большего.
function fakeDom() {
  const nodes = new Map();
  const node = (id) => ({
    id,
    textContent: '',
    title: '',
    className: '',
    hidden: true,
    children: [],
    listeners: {},
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    },
    replaceChildren(...items) {
      this.children = items;
    },
    append(...items) {
      this.children.push(...items);
    },
  });
  return {
    nodes,
    document: {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, node(id));
        return nodes.get(id);
      },
      createElement: (tag) => node(`<${tag}>`),
    },
  };
}

// Импорт попапа с подставными браузером и DOM. `state` — ответ background на fp:state.
async function runPopup(state, consent = 'granted') {
  const dom = fakeDom();
  const sent = [];
  globalThis.document = dom.document;
  globalThis.browser = {
    runtime: {
      async sendMessage(message) {
        sent.push(message);
        if (message?.type === 'fp:state') return state;
        return { ok: true };
      },
      openOptionsPage() {},
    },
    storage: {
      local: {
        async get() {
          return { 'fp:consent': { status: consent } };
        },
        async set() {},
        async remove() {},
      },
    },
  };
  await import(`${POPUP}?popup=${Math.random()}`);
  // Попап рисует себя асинхронно (refresh не ждут при загрузке модуля).
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  return { dom, sent };
}

test('попап: замер имён показан, когда список непуст', async () => {
  const { dom } = await runPopup({
    ok: true,
    consent: true,
    lastRead: { zkey: 'lavka:108603@ucf3x0', hour: '2026-12-02T23', at: '2026-12-02T23:10:00+03:00', count: 1 },
    readStats: { day: '2026-12-02', count: 149, at: '2026-12-02T23:10:00+03:00' },
    probe: ['/api/v1/providers/v1/catalog', '/api/v1/providers/v2/other-list'],
    list: [],
  });

  const box = dom.nodes.get('probe-box');
  const list = dom.nodes.get('probe-list');
  assert.equal(box.hidden, false, 'блок замера обязан быть виден, когда имена есть');
  assert.deepEqual(
    list.children.map((item) => item.textContent),
    ['/api/v1/providers/v1/catalog', '/api/v1/providers/v2/other-list'],
    'каждый путь — отдельная строка: его надо выделить и переслать',
  );
  assert.equal(dom.nodes.get('seen').textContent, '149 (в 23:10)', 'счётчик живости читается из того же ответа');
});

test('попап: без имён блок замера скрыт', async () => {
  const { dom } = await runPopup({
    ok: true,
    consent: true,
    lastRead: null,
    readStats: null,
    probe: [],
    list: [],
  });

  assert.equal(dom.nodes.get('probe-box').hidden, true, 'пустой замер не должен показываться никому');
  assert.deepEqual(dom.nodes.get('probe-list').children, []);
});

test('попап: без согласия блока замера нет даже при непустом списке', async () => {
  // Так выглядит состояние сразу после отзыва: согласия нет, а список в ответе может
  // оказаться непустым, если отрисовка обогнала очистку хранилища.
  const { dom } = await runPopup(
    { ok: true, consent: false, lastRead: null, readStats: null, probe: ['/api/v1/x'], list: [] },
    'revoked',
  );

  assert.equal(dom.nodes.get('probe-box').hidden, true, 'без согласия попап не показывает ничего — и это главное');
});
