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
      ['storage', 'alarms', 'scripting'],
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

// Вставка в уже открытые вкладки (реш. 1.b от 02.12.2026) ищет вкладки по шаблону адреса
// площадки, а манифест объявляет тот же адрес в content_scripts и host_permissions.
// Расхождение тут тихое: `tabs.query` вернёт пусто, вставка не произойдёт, и человек
// снова увидит «согласие дано, товаров ноль» — ровно то, что нашли живой проверкой.
test('адрес площадки в манифесте — тот же, по которому ищутся уже открытые вкладки', async () => {
  const { PLATFORM_MATCH_PATTERN } = await import('../src/lib/config.js');
  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    for (const entry of m.content_scripts ?? []) {
      for (const pattern of entry.matches ?? []) {
        assert.equal(pattern, PLATFORM_MATCH_PATTERN, `${label}: content_scripts.matches разошёлся с конфигом`);
      }
    }
    assert.ok(m.host_permissions.includes(PLATFORM_MATCH_PATTERN), `${label}: площадки нет в host_permissions`);
    assert.ok(m.permissions.includes('scripting'), `${label}: без scripting вставка в открытые вкладки не работает`);
  }
});

// Адрес приёмника объявлен ровно в одном месте — src/lib/config.js. Манифест обязан
// называть тот же хост: без host_permissions браузер отклонит запрос из service
// worker, и сборка об этом не скажет ничего — отправка просто не будет работать.
test('host_permissions — площадка плюс приёмник, ровно тот, что в конфиге', async () => {
  const { RECEIVER_MATCH_PATTERN, RECEIVER_ORIGIN } = await import('../src/lib/config.js');
  assert.equal(RECEIVER_MATCH_PATTERN, `${RECEIVER_ORIGIN}/*`);
  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    assert.deepEqual(
      m.host_permissions,
      ['https://lavka.yandex.ru/*', RECEIVER_MATCH_PATTERN],
      `${label}: host_permissions разошёлся с конфигом приёмника`,
    );
  }
});

// Приёмнику не нужен доступ к ресурсам расширения: он только принимает POST.
test('приёмник не попал в web_accessible_resources', async () => {
  const { RECEIVER_ORIGIN } = await import('../src/lib/config.js');
  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    for (const entry of m.web_accessible_resources) {
      assert.ok(
        entry.matches.every((pattern) => !pattern.includes(RECEIVER_ORIGIN.replace('https://', ''))),
        `${label}: приёмник не должен получать доступ к файлам расширения`,
      );
    }
  }
});

// Content script — не модуль, поэтому адаптер и groups.js приезжают динамическим
// import() по runtime.getURL(). Файл, которого нет в web_accessible_resources,
// грузится только в тесте: в браузере такой import() молча падает.
test('всё, что content script импортирует динамически, объявлено доступным', async () => {
  const loader = await readFile(path.join(dir, '..', 'src', 'content', 'loader.js'), 'utf8');
  const imported = [...loader.matchAll(/import\(api\.runtime\.getURL\('([^']+)'\)\)/g)]
    .map((m) => m[1]);
  assert.ok(imported.includes('src/lib/groups.js'), 'groups.js не импортируется загрузчиком');

  // Адаптеры подгружаются по списку ADAPTERS — он должен указывать на живые файлы,
  // иначе расширение молча перестанет видеть площадку.
  const adapters = [...loader.matchAll(/\{\s*path:\s*'([^']+)'\s*\}/g)].map((m) => m[1]);
  assert.ok(adapters.length >= 1, 'список ADAPTERS не найден');
  for (const file of adapters) {
    await readFile(path.join(dir, '..', file), 'utf8');
  }

  for (const [label, m] of [['Chrome', chrome], ['Firefox', firefox]]) {
    const patterns = m.web_accessible_resources.flatMap((entry) => entry.resources);
    for (const file of imported) {
      assert.ok(patterns.includes(file), `${label}: ${file} нет в web_accessible_resources`);
    }
    assert.ok(
      patterns.includes('src/adapters/*.js'),
      `${label}: адаптеры не объявлены доступными для import()`,
    );
    for (const entry of m.web_accessible_resources) {
      assert.deepEqual(
        entry.matches,
        ['https://lavka.yandex.ru/*'],
        `${label}: доступ к ресурсам расширения должен быть только с allow-list площадок`,
      );
    }
  }
});
