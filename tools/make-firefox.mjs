// Сборка Firefox-варианта расширения fairprice.
//
// Почему два манифеста:
//   Chrome (MV3) требует background.service_worker и не понимает background.scripts;
//   Firefox не поддерживает service_worker вообще, ему нужен background.scripts
//   (плюс type:"module"). Один манифест на обе платформы невозможен, поэтому держим
//   manifest.json (Chrome) и manifest.firefox.json (Firefox), а этот скрипт собирает
//   Firefox-версию в dist-firefox/, подменяя манифест.
//
// Запуск: node tools/make-firefox.mjs

import { cp, copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)); // client/tools
const root = path.resolve(here, '..'); // client/
const outDir = path.join(root, 'dist-firefox');

// Что не тащим в сборку.
const EXCLUDE_DIRS = new Set(['tests', 'tools', 'dist-firefox', 'node_modules', '.git']);
const EXCLUDE_FILES = new Set(['manifest.firefox.json']);

function keep(src) {
  const base = path.basename(src);
  if (EXCLUDE_DIRS.has(base)) return false;
  if (EXCLUDE_FILES.has(base)) return false;
  if (base.endsWith('.test.js')) return false;
  return true;
}

async function countFiles(dir) {
  let n = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += await countFiles(path.join(dir, entry.name));
    else n += 1;
  }
  return n;
}

async function main() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // Копируем по одному элементу верхнего уровня: fs.cp не умеет копировать
  // каталог в собственный подкаталог (dist-firefox лежит внутри client/).
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!keep(entry.name)) continue;
    await cp(path.join(root, entry.name), path.join(outDir, entry.name), {
      recursive: true,
      filter: keep,
    });
  }

  // Chrome-манифест скопировался как есть — заменяем его на Firefox-вариант.
  await copyFile(path.join(root, 'manifest.firefox.json'), path.join(outDir, 'manifest.json'));

  const total = await countFiles(outDir);
  console.log(`Собрано в: ${outDir}`);
  console.log(`Файлов: ${total}`);
}

await main();
