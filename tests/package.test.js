// Упаковка для магазинов: то, что уедет в Chrome Web Store и на AMO (§8, шаг 8).
//
// Проверяется не «скрипт не упал», а три вещи, каждая из которых ломает публикацию
// молча: (1) в пакете нет лишнего — тестов, инструментов, текстов карточек; список
// попадания разрешающий, поэтому новый файл в корне сам в пакет не уедет;
// (2) всё, на что ссылается манифест и страницы, в пакете есть — иначе расширение
// падает уже у человека; (3) у каждой платформы свой `background` и свой manifest.json.
//
// Сборка запускается как в жизни — тем же скриптом, что зовёт человек, и в те же
// папки `dist-*` (они в .gitignore): проверять «сборку вообще», а не её копию.

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// То же правило, что в `tools/make-package.mjs`: в пакет идёт только исполняемое.
const RUNTIME = ['manifest.json', 'options.html', 'options.css', 'options.js', 'src'];

const built = execFileSync(process.execPath, ['tools/make-package.mjs'], {
  cwd: root,
  encoding: 'utf8',
});
const VARIANTS = ['chrome', 'firefox'];

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

function manifestOf(variant) {
  return JSON.parse(readFileSync(path.join(root, `dist-${variant}`, 'manifest.json'), 'utf8'));
}

function matches(patterns, file) {
  return patterns.some((pattern) => {
    const rx = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
    return rx.test(file);
  });
}

test('сборка делает две папки и говорит об этом', () => {
  for (const variant of VARIANTS) {
    assert.ok(built.includes(`dist-${variant}`), `сборка молчит про dist-${variant}: ${built}`);
    assert.ok(statSync(path.join(root, `dist-${variant}`)).isDirectory());
  }
});

test('в пакете только исполняемое: ни тестов, ни инструментов, ни текстов карточек', () => {
  for (const variant of VARIANTS) {
    const dir = path.join(root, `dist-${variant}`);
    const top = readdirSync(dir).sort();
    assert.deepEqual(top, [...RUNTIME].sort(), `${variant}: состав верхнего уровня разошёлся со списком`);

    const files = walk(dir);
    for (const file of files) {
      assert.ok(!file.endsWith('.test.js'), `${variant}: в пакет попал тест ${file}`);
      assert.ok(!/^(tests|tools|store|dist-)/.test(file), `${variant}: в пакет попало лишнее: ${file}`);
      assert.ok(!/^(README|PRIVACY)\.md$/.test(file), `${variant}: в пакет попала документация ${file}`);
      assert.ok(file !== 'manifest.firefox.json', `${variant}: в пакете второй манифест`);
    }
  }
});

test('манифест каждой платформы ссылается только на файлы, которые в пакете есть', () => {
  for (const variant of VARIANTS) {
    const dir = path.join(root, `dist-${variant}`);
    const files = new Set(walk(dir));
    const manifest = manifestOf(variant);

    const referenced = [
      ...(manifest.content_scripts ?? []).flatMap((entry) => entry.js ?? []),
      ...(manifest.background?.service_worker ? [manifest.background.service_worker] : []),
      ...(manifest.background?.scripts ?? []),
      ...(manifest.action?.default_popup ? [manifest.action.default_popup] : []),
      ...(manifest.options_ui?.page ? [manifest.options_ui.page] : []),
    ];
    assert.ok(referenced.length >= 4, `${variant}: манифест почти ни на что не ссылается`);

    for (const file of referenced) {
      assert.ok(files.has(file), `${variant}: манифест ссылается на ${file}, а в пакете его нет`);
    }

    // Ресурсы для динамического import() заданы шаблоном: проверяем, что шаблон
    // находит хотя бы один живой файл — иначе content script молча ничего не загрузит.
    const resources = (manifest.web_accessible_resources ?? []).flatMap((entry) => entry.resources ?? []);
    for (const resource of resources) {
      assert.ok(
        [...files].some((file) => matches([resource], file)),
        `${variant}: шаблон ${resource} не находит ни одного файла в пакете`,
      );
    }
  }
});

test('страницы расширения ссылаются на свои скрипты и стили, и они в пакете', () => {
  for (const variant of VARIANTS) {
    const dir = path.join(root, `dist-${variant}`);
    const files = new Set(walk(dir));
    const pages = [...files].filter((file) => file.endsWith('.html'));
    assert.ok(pages.length >= 2, `${variant}: в пакете меньше двух страниц (${pages.join(', ')})`);

    for (const page of pages) {
      const html = readFileSync(path.join(dir, page), 'utf8');
      const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
      const local = refs.filter((ref) => !/^(https?:|data:|#|mailto:)/.test(ref));
      assert.ok(local.length >= 1, `${variant}: ${page} ни на что не ссылается`);
      for (const ref of local) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(page), ref));
        assert.ok(files.has(target), `${variant}: ${page} ссылается на ${ref}, а в пакете нет ${target}`);
      }
    }
  }
});

test('у каждой платформы свой background, а версия и идентификатор — общие', () => {
  const chrome = manifestOf('chrome');
  const firefox = manifestOf('firefox');

  assert.ok('service_worker' in chrome.background, 'Chrome: нет service_worker');
  assert.ok(!('scripts' in chrome.background), 'Chrome: scripts недопустим');
  assert.ok('scripts' in firefox.background, 'Firefox: нет scripts');
  assert.ok(!('service_worker' in firefox.background), 'Firefox: service_worker не поддерживается');

  // Версия и идентификатор — те же: пакеты одной сборки, расходиться им незачем.
  assert.equal(chrome.version, firefox.version, 'версии сборок разошлись');
  assert.equal(chrome.browser_specific_settings.gecko.id, firefox.browser_specific_settings.gecko.id);
});
