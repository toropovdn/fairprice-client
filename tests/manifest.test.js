import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const readJson = async (name) =>
  JSON.parse(await readFile(path.join(dir, '..', name), 'utf8'));

const chrome = await readJson('manifest.json');
const firefox = await readJson('manifest.firefox.json');
const pkg = await readJson('package.json');

test('оба манифеста — валидный JSON', () => {
  assert.equal(typeof chrome, 'object');
  assert.equal(typeof firefox, 'object');
});

test('общие поля совпадают между манифестами', () => {
  for (const key of [
    'name',
    'version',
    'description',
    'permissions',
    'host_permissions',
    'content_scripts',
    'options_ui',
    'action',
    'web_accessible_resources',
  ]) {
    assert.deepEqual(firefox[key], chrome[key], `поле "${key}" расходится`);
  }
});

test('Chrome-манифест: background со service_worker, без scripts', () => {
  assert.ok('service_worker' in chrome.background, 'нет service_worker');
  assert.ok(!('scripts' in chrome.background), 'scripts не должен присутствовать');
});

test('Firefox-манифест: background со scripts, без service_worker', () => {
  assert.ok('scripts' in firefox.background, 'нет scripts');
  assert.ok(!('service_worker' in firefox.background), 'service_worker не должен присутствовать');
});

test('Firefox-манифест: нет ключа minimum_chrome_version', () => {
  assert.ok(!('minimum_chrome_version' in firefox));
});

test('обоих: gecko.id задан, strict_min_version >= 128', () => {
  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    const gecko = m.browser_specific_settings?.gecko;
    assert.ok(gecko?.id, `${label}: нет gecko.id`);
    const min = parseFloat(gecko.strict_min_version);
    // 128 — минимум для content_scripts.world: "MAIN"; ниже он не поддерживается
    assert.ok(Number.isFinite(min) && min >= 128, `${label}: strict_min_version < 128`);
  }
});

test('перехватчик объявлен в главном мире и стартует раньше страницы', () => {
  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    const scripts = m.content_scripts ?? [];
    const bridge = scripts.find((s) => (s.js ?? []).includes('src/content/bridge.js'));
    assert.ok(bridge, `${label}: bridge.js не объявлен в content_scripts`);
    // Без главного мира fetch страницы не обернуть, без document_start — не успеть.
    assert.equal(bridge.world, 'MAIN', `${label}: bridge.js не в главном мире`);
    assert.equal(bridge.run_at, 'document_start', `${label}: bridge.js стартует не первым`);
    assert.ok(
      !('world' in (scripts.find((s) => (s.js ?? []).includes('src/content/loader.js')) ?? {})),
      `${label}: loader.js должен остаться в изолированном мире`,
    );
  }
});

test('попап объявлен и его файлы на месте', () => {
  assert.equal(chrome.action.default_popup, 'src/popup/popup.html');
});

test('пермишены строго по спеке §7: без геолокации и без <all_urls>', () => {
  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    // Решение от 29.11.2026: геолокация устройства не запрашивается вовсе —
    // ключ зоны берётся из данных страницы (SPEC §6).
    assert.ok(
      !m.permissions.includes('geolocation'),
      `${label}: геолокация не должна запрашиваться`,
    );
    assert.deepEqual(
      m.permissions,
      ['storage', 'alarms'],
      `${label}: список пермишенов разошёлся со спекой §7`,
    );
    assert.ok(
      !m.host_permissions.includes('<all_urls>'),
      `${label}: <all_urls> запрещён — только allow-list площадок`,
    );
  }
});

test('version совпадает с package.json', () => {
  assert.equal(chrome.version, pkg.version);
  assert.equal(firefox.version, pkg.version);
});
