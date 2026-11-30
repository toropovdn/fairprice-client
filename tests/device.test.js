import test from 'node:test';
import assert from 'node:assert/strict';

import { BROWSERS, OSES, detectBrowser, detectDevice, detectOs } from '../src/lib/device.js';

// Строки user-agent взяты такими, какими их присылают сами браузеры: тест на
// выдуманных строках проверял бы выдумку, а не поведение.
const UA = {
  firefoxAndroid:
    'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0',
  firefoxDesktop:
    'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
  chromeWindows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  chromeAndroid:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36',
  edgeWindows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0',
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  ipadOs:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
};

test('Firefox for Android — целевая площадка §9', () => {
  assert.deepEqual(detectDevice(UA.firefoxAndroid), { os: 'android', browser: 'firefox' });
});

test('Chrome на Windows и Chrome на Android', () => {
  assert.deepEqual(detectDevice(UA.chromeWindows), { os: 'windows', browser: 'chrome' });
  assert.deepEqual(detectDevice(UA.chromeAndroid), { os: 'android', browser: 'chrome' });
});

// Safari и Chrome обе содержат слово Safari, а Edge — слово Chrome: порядок правил
// и есть то, что здесь проверяется.
test('Edge не превращается в Chrome, Safari не превращается в Chrome', () => {
  assert.deepEqual(detectDevice(UA.edgeWindows), { os: 'windows', browser: 'edge' });
  assert.deepEqual(detectDevice(UA.safariIphone), { os: 'ios', browser: 'safari' });
  assert.deepEqual(detectDevice(UA.macSafari), { os: 'macos', browser: 'safari' });
});

test('iPadOS представляется как Macintosh, но остаётся ios', () => {
  assert.deepEqual(detectDevice(UA.ipadOs), { os: 'ios', browser: 'safari' });
});

// iOS-сборки называют себя иначе, и без отдельных правил обе попали бы в Safari,
// потому что содержат слово Safari (замечание ревью 30.11.2026).
test('iOS-сборки Edge и Firefox не превращаются в Safari', () => {
  const edgiOS =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/121.0 Mobile/15E148 Safari/604.1';
  const fxIOS =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/121.0 Mobile/15E148 Safari/605.1.15';

  assert.deepEqual(detectDevice(edgiOS), { os: 'ios', browser: 'edge' });
  assert.deepEqual(detectDevice(fxIOS), { os: 'ios', browser: 'firefox' });
});

test('Firefox на Linux', () => {
  assert.deepEqual(detectDevice(UA.firefoxDesktop), { os: 'linux', browser: 'firefox' });
});

test('неизвестное — null, а не «other»: пустое поле честнее выдуманного', () => {
  assert.deepEqual(detectDevice(''), { os: null, browser: null });
  assert.deepEqual(detectDevice('Mozilla/5.0 (нечто)'), { os: null, browser: null });
  assert.deepEqual(detectDevice(null), { os: null, browser: null });
  assert.deepEqual(detectDevice(undefined), { os: null, browser: null });
  assert.deepEqual(detectDevice(42), { os: null, browser: null });
  assert.equal(detectOs('   '), null);
  assert.equal(detectBrowser('\n'), null);
});

test('все обнаруженные значения — из закрытого списка', () => {
  for (const ua of Object.values(UA)) {
    const { os, browser } = detectDevice(ua);
    assert.ok(OSES.includes(os), `${ua}: os=${os} вне списка`);
    assert.ok(BROWSERS.includes(browser), `${ua}: browser=${browser} вне списка`);
  }
});

// Точных версий и моделей в конверте быть не должно: это превратило бы поле в
// отпечаток устройства, а оно задумано грубым (§5).
test('в результате нет версий и моделей устройства', () => {
  const values = Object.values(UA).flatMap((ua) => Object.values(detectDevice(ua)));
  for (const value of values) {
    assert.ok(!/\d/.test(value ?? ''), `в значении «${value}» есть цифры`);
  }
});
