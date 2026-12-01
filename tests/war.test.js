// Список публичных файлов расширения против графа импортов (найдено 01.12.2026).
//
// Что было: Chrome отказывался отдавать странице `src/lib/product.js` и `src/lib/zone.js`,
// потому что в `web_accessible_resources` их не было. Адаптер `src/adapters/lavka.js`
// подтягивает их сам, поэтому не загружался целиком — и расширение не читало цену
// **ни на одной странице**, включая живую. Ни один тест этого не видел: в Node нет
// модели разрешений браузера, и такой отказ там невозможен по построению. Нашёл стенд
// проверок в браузере (`server/lab`, прогон §9.1), и нашёл на первом же запуске.
//
// Поэтому проверка теперь ходит по графу импортов, а не по списку, который кто-то
// помнит: из контент-скриптов собираются все файлы, которые они могут загрузить
// (обычные `import`, динамические `import()`, а также строки внутри `runtime.getURL(...)` —
// так загружаются адаптеры и `groups.js`), и каждый такой файл обязан подходить под
// шаблон из `web_accessible_resources`. Забыть файл в манифесте теперь нельзя: тест
// называет его по имени.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '..');

const manifests = {
  chrome: JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')),
  firefox: JSON.parse(await readFile(path.join(root, 'manifest.firefox.json'), 'utf8')),
};

// Шаблон манифеста (`src/lib/*.js`) в регулярное выражение. Экранируем всё, кроме `*`,
// иначе точка в `product.js` начнёт означать «любой символ» и тест пропустит лишнее.
export function patternToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

export function publicPatterns(manifest) {
  const list = manifest?.web_accessible_resources;
  assert.ok(Array.isArray(list) && list.length, 'в манифесте нет web_accessible_resources');
  return list.flatMap((entry) => entry.resources ?? []);
}

// Что файл может загрузить:
//   • статические и динамические импорты (`import`, `import()`);
//   • строки, которые отдаются в `runtime.getURL(...)` — через них контент-скрипт берёт
//     модули своего пакета (именно этот путь и сломался);
//   • пути вида `src/…js` вообще: список адаптеров в `loader.js` — это таблица
//     `{ path: 'src/adapters/lavka.js' }`, из которой путь попадает в `getURL` уже
//     переменной. Без литералов адаптеры в граф не попадут, и проверка станет пустой.
export function importedPaths(source) {
  const found = new Set();
  for (const re of [
    /(?:^|[\s;(])import\s*\(\s*['"]([^'"]+)['"]/g,
    /(?:^|[\s;])import\s+[^'";]*from\s*['"]([^'"]+)['"]/g,
    /getURL\(\s*['"]([^'"]+)['"]/g,
    /['"](src\/[\w./-]+\.js)['"]/g,
  ]) {
    for (const match of source.matchAll(re)) found.add(match[1]);
  }
  return [...found];
}

function isRelative(spec) {
  return spec.startsWith('./') || spec.startsWith('../');
}

// Обход графа: начинаем с контент-скриптов, дальше идём по импортам и по строкам getURL.
export async function walkContentScriptGraph(manifest, base = root) {
  const entries = [];
  for (const script of manifest.content_scripts ?? []) {
    for (const file of script.js ?? []) entries.push(file);
  }

  const seen = new Set();
  const queue = [...entries];
  const unreadable = [];
  while (queue.length) {
    const file = path.posix.normalize(queue.shift());
    if (seen.has(file)) continue;
    seen.add(file);

    let source;
    try {
      source = await readFile(path.join(base, file), 'utf8');
    } catch {
      unreadable.push(file);
      continue;
    }

    for (const spec of importedPaths(source)) {
      if (isRelative(spec)) {
        queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
      } else if (/^src\/[\w./-]+\.js$/.test(spec)) {
        // Путь от корня пакета — так устроен `runtime.getURL('src/lib/groups.js')`.
        queue.push(spec);
      } else if (spec.startsWith('src/adapters/')) {
        queue.push(spec);
      }
    }
  }

  return { files: [...seen].sort(), unreadable };
}

function matchesAny(file, patterns) {
  return patterns.some((pattern) => patternToRegExp(pattern).test(file));
}

for (const [name, manifest] of Object.entries(manifests)) {
  test(`${name}: каждый файл из графа контент-скриптов объявлен публичным`, async () => {
    const patterns = publicPatterns(manifest);
    const { files, unreadable } = await walkContentScriptGraph(manifest);

    assert.deepEqual(unreadable, [], `не прочитались файлы контент-скриптов: ${unreadable.join(', ')}`);
    assert.ok(files.length >= 4, `слишком маленький граф: ${files.join(', ')}`);

    // Сам контент-скрипт объявлен в `content_scripts` и потому публичным быть не обязан:
    // его вставляет браузер, а не страница. Остальное обязано подходить под шаблон.
    const declared = new Set(
      (manifest.content_scripts ?? []).flatMap((script) => script.js ?? []),
    );
    const missing = files.filter((file) => !declared.has(file) && !matchesAny(file, patterns));

    assert.deepEqual(
      missing,
      [],
      `нет в web_accessible_resources: ${missing.join(', ')} — Chrome откажется их отдавать, ` +
        'адаптер не загрузится, и расширение не прочитает цену',
    );
  });

  test(`${name}: каждый шаблон публичных файлов что-то значит`, async () => {
    const patterns = publicPatterns(manifest);
    const { files } = await walkContentScriptGraph(manifest);

    for (const pattern of patterns) {
      assert.ok(
        files.some((file) => patternToRegExp(pattern).test(file)),
        `шаблон "${pattern}" не покрывает ни одного файла из графа — лишний доступ или опечатка`,
      );
    }

    // Публичными объявляются только модули внутри пакета: ни `..`, ни абсолютных путей,
    // иначе расширение отдавало бы странице что угодно.
    for (const pattern of patterns) {
      assert.ok(!pattern.startsWith('/') && !pattern.includes('..'), `недопустимый шаблон: ${pattern}`);
      assert.ok(pattern.endsWith('.js'), `публичным объявлен не скрипт: ${pattern}`);
    }
  });
}

test('граф контент-скриптов действительно доходит до адаптера и его зависимостей', async () => {
  const { files } = await walkContentScriptGraph(manifests.chrome);
  for (const expected of [
    'src/content/loader.js',
    'src/content/bridge.js',
    'src/adapters/lavka.js',
    'src/lib/groups.js',
    'src/lib/product.js',
    'src/lib/zone.js',
  ]) {
    assert.ok(files.includes(expected), `в графе нет ${expected}: обход сломался, а не код`);
  }
});

test('файлы из графа существуют на диске', async () => {
  const { files } = await walkContentScriptGraph(manifests.chrome);
  for (const file of files) {
    await stat(path.join(root, file));
  }
});
