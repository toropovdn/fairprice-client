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

test('обоих: gecko.id задан, strict_min_version >= 127', () => {
  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    const gecko = m.browser_specific_settings?.gecko;
    assert.ok(gecko?.id, `${label}: нет gecko.id`);
    const min = parseFloat(gecko.strict_min_version);
    assert.ok(Number.isFinite(min) && min >= 127, `${label}: strict_min_version < 127`);
  }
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
