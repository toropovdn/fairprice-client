// Страница настроек (онбординг). Без сетевых запросов и без inline-скриптов
// (MV3). На этапе импорта браузерные API не требуются: init() вызывается только
// если есть document.

import { defaultStore, KEYS } from './src/lib/storage.js';
import { normalizeCoords, resolveZone } from './src/lib/zone.js';
import { readStatus, grant, revoke } from './src/lib/consent.js';

const SHOP = 'lavka';

const STATE_LABEL = {
  unset: 'не задано',
  granted: 'дано',
  denied: 'отказано',
  revoked: 'отозвано',
};

// Диагностика: как браузер сейчас оценивает разрешение на геолокацию.
const GEO_PERMISSION_LABEL = {
  granted: 'разрешено',
  prompt: 'будет запрошено',
  denied: 'запрещено',
};

// Символические имена кодов ошибки GeolocationPositionError.
const GEO_ERROR_NAME = {
  1: 'PERMISSION_DENIED',
  2: 'POSITION_UNAVAILABLE',
  3: 'TIMEOUT',
};

const GEO_PERMISSION_HINT =
  'Проверьте разрешение на геолокацию: chrome://settings/content/location и разрешение для браузера в настройках системы';

function byId(id) {
  return document.getElementById(id);
}

function setStatus(id, text) {
  const node = byId(id);
  if (node) node.textContent = text;
}

// Обёртка над navigator.geolocation в промис.
function geolocate() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('геолокация недоступна в этом браузере'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) => {
        const error = new Error(err && err.message ? err.message : 'не удалось получить координаты');
        // Код (1/2/3) нужен для диагностики: без него причину не отличить.
        if (err && typeof err.code === 'number') error.geoCode = err.code;
        reject(error);
      },
      // Зоне хватает ~11 м (округление до 4 знаков), поэтому высокой точности не
      // просим: дешевле, быстрее и не тянет спутники. Свежее получаса не нужно.
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
  });
}

async function refreshConsent(store) {
  const state = await readStatus(store);
  const node = byId('consent-state');
  if (node) node.textContent = STATE_LABEL[state] ?? state;
}

// Диагностика разрешения: только показываем состояние, ничего не блокируем.
async function refreshGeolocationPermission() {
  if (!navigator.permissions || !navigator.permissions.query) {
    setStatus('geo-permission', 'неизвестно');
    return;
  }
  try {
    const status = await navigator.permissions.query({ name: 'geolocation' });
    setStatus('geo-permission', GEO_PERMISSION_LABEL[status.state] ?? status.state);
  } catch {
    // Запрос состояния не удался — это не мешает работе, просто «неизвестно».
    setStatus('geo-permission', 'неизвестно');
  }
}

// Текст ошибки для «Зона»: с кодом и именем для ошибок геолокации.
function formatZoneError(error) {
  const code = error && typeof error.geoCode === 'number' ? error.geoCode : null;
  if (code === null) {
    // Прежний текст: сюда попадают ошибки без кода (например, API недоступен).
    return `Не получилось определить зону: ${error.message}. Разрешите доступ к геолокации и попробуйте снова.`;
  }
  const name = GEO_ERROR_NAME[code] ?? 'UNKNOWN';
  let text = `Не получилось определить зону. Код ошибки: ${code} (${name}). ${error.message}`;
  if (code === 1) text += ` ${GEO_PERMISSION_HINT}`;
  return text;
}

async function onDetectZone(store) {
  const btn = byId('zone-btn');
  setStatus('zone-status', 'Определяем…');
  if (btn) btn.disabled = true;
  try {
    const raw = await geolocate();
    const coords = normalizeCoords(raw);
    const zone = resolveZone({ shop: SHOP, coords });
    if (!zone) {
      setStatus('zone-status', 'Не удалось построить ключ зоны.');
      return;
    }
    const savedAt = new Date().toISOString();
    await store.set(KEYS.address, coords);
    await store.set(KEYS.zone, {
      zkey: zone.zkey,
      gh5Coarse: zone.gh5Coarse,
      source: zone.source,
      savedAt,
    });
    setStatus('zone-status', `Ключ зоны: ${zone.zkey}`);
  } catch (error) {
    setStatus('zone-status', formatZoneError(error));
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function onGrant(store) {
  try {
    await grant(store, new Date().toISOString());
    await refreshConsent(store);
    setStatus('consent-status', 'Согласие дано.');
  } catch (error) {
    setStatus('consent-status', `Не удалось сохранить согласие: ${error.message}. Попробуйте ещё раз.`);
  }
}

async function onRevoke(store) {
  try {
    const { observations } = await revoke(store, new Date().toISOString());
    await refreshConsent(store);
    setStatus('consent-status', `удалено ${observations} наблюдений`);
  } catch (error) {
    // Сбой хранилища не должен выглядеть как выполненный отзыв.
    setStatus('consent-status', `Не удалось выполнить отзыв: ${error.message}. Данные не удалены, попробуйте ещё раз.`);
  }
}

function init() {
  const store = defaultStore();

  const zoneBtn = byId('zone-btn');
  const grantBtn = byId('grant-btn');
  const revokeBtn = byId('revoke-btn');

  if (zoneBtn) zoneBtn.addEventListener('click', () => onDetectZone(store));
  if (grantBtn) grantBtn.addEventListener('click', () => onGrant(store));
  if (revokeBtn) revokeBtn.addEventListener('click', () => onRevoke(store));

  refreshConsent(store).catch((error) => {
    setStatus('consent-status', `Не удалось прочитать состояние: ${error.message}`);
  });

  refreshGeolocationPermission();
}

if (typeof document !== 'undefined') init();
