// Сборка готовых пакетов расширения для магазинов.
//
// Почему два манифеста: Chrome (MV3) требует `background.service_worker` и не понимает
// `background.scripts`; Firefox не поддерживает `service_worker` вообще, ему нужен
// `background.scripts` (плюс `type:"module"`). Один манифест на обе платформы невозможен,
// поэтому в репозитории лежат `manifest.json` (Chrome) и `manifest.firefox.json` (Firefox),
// а этот скрипт собирает две готовые папки, подменяя манифест.
//
// Список того, что попадает в пакет, — **разрешающий** (см. `RUNTIME`), а не
// запрещающий. Запрещающий список протекает молча: новый файл в корне (например,
// `store/` с текстами карточек или свежая заметка) сам собой уедет в магазин, и никто
// этого не заметит. Здесь наоборот: неизвестный файл не попадает в пакет, пока его не
// впишут в список осознанно. Тем же правилом в пакет не попадают тесты, инструменты и
// документация — в магазин идёт только то, что исполняется в браузере.
//
// Запуск: node tools/make-package.mjs            (обе сборки)
//         node tools/make-package.mjs firefox    (только одна)

import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)); // client/tools
const root = path.resolve(here, '..'); // client/

// Что исполняется в браузере. Порядок не важен, полнота — важна: файл, забытый здесь,
// отсутствует в сборке, и расширение падает уже у человека, а не в тесте.
const RUNTIME = Object.freeze([
  'manifest.json',
  'options.html',
  'options.css',
  'options.js',
  'src',
]);

const VARIANTS = Object.freeze({
  chrome: { out: 'dist-chrome', manifest: null },
  firefox: { out: 'dist-firefox', manifest: 'manifest.firefox.json' },
});

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function countFiles(dir) {
  let n = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    n += entry.isDirectory() ? await countFiles(path.join(dir, entry.name)) : 1;
  }
  return n;
}

async function build(name) {
  const variant = VARIANTS[name];
  const outDir = path.join(root, variant.out);

  // Список сверяем до сборки: пустой пакет собирать бессмысленно, а «собралось, но
  // без манифеста» магазин объяснит отказом, по которому ничего не понятно.
  for (const entry of RUNTIME) {
    if (!(await exists(path.join(root, entry)))) {
      throw new Error(`в сборку ${name} нечего положить: нет ${entry}`);
    }
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // Копируем по одному элементу верхнего уровня: `fs.cp` не умеет копировать каталог
  // в собственный подкаталог (dist-* лежат внутри client/).
  for (const entry of RUNTIME) {
    await cp(path.join(root, entry), path.join(outDir, entry), { recursive: true });
  }

  // Chrome-манифест скопировался как есть. Firefox-вариант подменяет его — иначе
  // Firefox откажется грузить расширение из-за service_worker.
  if (variant.manifest) {
    await cp(path.join(root, variant.manifest), path.join(outDir, 'manifest.json'));
  }

  return { outDir, files: await countFiles(outDir) };
}

const only = process.argv[2];
const names = only ? [only] : Object.keys(VARIANTS);
const unknown = names.filter((name) => !VARIANTS[name]);
if (unknown.length) {
  throw new Error(`неизвестная сборка: ${unknown.join(', ')}; есть: ${Object.keys(VARIANTS).join(', ')}`);
}

for (const name of names) {
  const { outDir, files } = await build(name);
  console.log(`Собрано в: ${outDir} (файлов: ${files})`);
}
