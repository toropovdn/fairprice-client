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
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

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

// ---- значки ----
//
// Значок — единственное, что человек видит в панели браузера, и единственная часть
// расширения, которую нельзя проверить тестом «на смысл». Поэтому проверяется всё, что
// вообще проверяемо без глаз: формат под каждую платформу, настоящие размеры из заголовка
// файла, состав цветов после распаковки и то, что положенные в репозиторий файлы —
// ровно то, что даёт генератор (иначе иконка «из редактора» тихо разойдётся с кодом).

// Разбор PNG вручную: заголовок проверяем по байтам, содержимое — после распаковки.
// Фильтры строк (0–4) снимаются по стандарту PNG; иначе пиксели не сравнить.
function decodePNG(buffer) {
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  assert.equal(buffer[24], 8, 'ожидалось 8 бит на канал');
  assert.equal(buffer[25], 6, 'ожидался RGBA: значку нужна прозрачность');
  const chunks = [];
  for (let offset = 8; offset < buffer.length; ) {
    const length = buffer.readUInt32BE(offset);
    if (buffer.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      chunks.push(buffer.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks));
  const stride = width * 4;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? out[y * stride + x - 4] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      const upLeft = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[y * stride + x] = value & 0xff;
    }
  }
  return { width, height, data: out };
}

test('значок: у Chrome пиксели, у Firefox вектор, а размеры в заголовке — настоящие', async () => {
  const chrome = manifestOf('chrome');
  const firefox = manifestOf('firefox');
  const sizes = ['16', '32', '48', '128'];

  assert.deepEqual(Object.keys(chrome.icons ?? {}).sort((a, b) => a - b), sizes, 'Chrome: набор размеров значка');
  assert.deepEqual(Object.keys(firefox.icons ?? {}).sort((a, b) => a - b), sizes, 'Firefox: набор размеров значка');

  // Chrome вектор не принимает вовсе: в справке прямо сказано «WebP and SVG files are not
  // supported». Если SVG когда-нибудь уедет в сборку Chrome, об этом должен сказать тест,
  // а не отказ магазина через неделю.
  for (const [size, file] of Object.entries(chrome.icons)) {
    assert.ok(!file.endsWith('.svg'), `Chrome: значок ${size} в векторе, а Chrome его не принимает`);
    assert.equal(path.extname(file), '.png', `Chrome: значок ${size} не PNG`);
  }
  // Firefox вектор масштабирует (MDN: «the browser scales your icon appropriately»).
  assert.ok(Object.values(firefox.icons).every((file) => file.endsWith('.svg')), 'Firefox: ожидался вектор');

  for (const variant of VARIANTS) {
    const dir = path.join(root, `dist-${variant}`);
    const files = new Set(walk(dir));
    const manifest = manifestOf(variant);
    for (const [size, file] of Object.entries(manifest.icons ?? {})) {
      assert.ok(files.has(file), `${variant}: значок ${file} объявлен, а в пакете его нет`);
      if (!file.endsWith('.png')) continue;
      const image = decodePNG(readFileSync(path.join(dir, file)));
      assert.equal(image.width, Number(size), `${variant}: ${file} шириной ${image.width}, а объявлен как ${size}`);
      assert.equal(image.height, Number(size), `${variant}: ${file} высотой ${image.height}, а объявлен как ${size}`);

      // Значок должен быть нарисован, а не оказаться пустым квадратом: у выбранного варианта
      // закрашено ~74% (плита со скруглёнными углами), цвета — тёмно-синий, белый и янтарный.
      const seen = new Set();
      let opaque = 0;
      for (let i = 0; i < image.data.length; i += 4) {
        if (image.data[i + 3] < 200) continue;
        opaque += 1;
        seen.add(`${image.data[i]},${image.data[i + 1]},${image.data[i + 2]}`);
      }
      const share = opaque / (image.width * image.height);
      assert.ok(share > 0.5 && share < 0.9, `${variant}: закрашено ${(share * 100).toFixed(0)}% — не похоже на выбранный значок`);
      assert.ok(seen.size >= 3, `${variant}: ${file} нарисован одним цветом (${[...seen].join(' / ')})`);
      assert.ok(seen.has('16,35,59') && seen.has('255,255,255') && seen.has('245,159,0'), `${variant}: ${file} потерял цвет из палитры: ${[...seen].join(' / ')}`);
    }
  }
});

test('вектор описывает тот же рисунок, что и пиксели, и повторяется генератором', async () => {
  const icons = await import(pathToFileURL(path.join(root, 'tools', 'make-icons.mjs')).href);
  const chosen = icons.VARIANTS.find((variant) => variant.id === icons.CHOSEN);
  assert.ok(chosen, `выбранного варианта ${icons.CHOSEN} нет в рисунках`);

  const svgFile = path.join(root, 'dist-firefox', 'src', 'icons', 'icon.svg');
  const svg = readFileSync(svgFile, 'utf8');
  assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'), 'без xmlns Firefox вектор не прочитает');
  assert.ok(svg.includes('viewBox="0 0 128 128"'), 'в векторе нет системы координат');
  const shapes = (svg.match(/<(rect|circle|line|polygon|path)\b/g) ?? []).length;
  assert.equal(shapes, chosen.scene.length, 'в векторе не столько фигур, сколько в самом рисунке');

  // Файлы в репозитории обязаны быть ровно тем, что даёт генератор: иначе рисунок
  // «в редакторе» и рисунок в коде разойдутся, и иконку нельзя будет пересобрать.
  const out = mkdtempSync(path.join(tmpdir(), 'fp-icons-'));
  try {
    execFileSync(process.execPath, ['tools/make-icons.mjs', '--out', out, '--quiet'], { cwd: root });
    for (const name of readdirSync(out).sort()) {
      const fresh = readFileSync(path.join(out, name));
      const committed = readFileSync(path.join(root, 'src', 'icons', name));
      assert.ok(fresh.equals(committed), `src/icons/${name} разошёлся с тем, что рисует генератор`);
    }
    assert.equal(readdirSync(out).length, 5, 'генератор должен выдавать четыре размера и вектор');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
