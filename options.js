// Страница настроек (онбординг). Без сетевых запросов и без inline-скриптов (MV3).
// Геолокацию не запрашиваем: ключ зоны берётся из данных страницы магазина
// (решение от 29.11.2026, docs/SPEC.md §6), поэтому браузерных API здесь не нужно.

import { defaultStore } from './src/lib/storage.js';
import { readStatus, grant, revoke } from './src/lib/consent.js';

const STATE_LABEL = {
  unset: 'не задано',
  granted: 'дано',
  denied: 'отказано',
  revoked: 'отозвано',
};

function byId(id) {
  return document.getElementById(id);
}

function setStatus(id, text) {
  const node = byId(id);
  if (node) node.textContent = text;
}

async function refreshConsent(store) {
  const state = await readStatus(store);
  const node = byId('consent-state');
  if (node) node.textContent = STATE_LABEL[state] ?? state;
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

  const grantBtn = byId('grant-btn');
  const revokeBtn = byId('revoke-btn');

  if (grantBtn) grantBtn.addEventListener('click', () => onGrant(store));
  if (revokeBtn) revokeBtn.addEventListener('click', () => onRevoke(store));

  refreshConsent(store).catch((error) => {
    setStatus('consent-status', `Не удалось прочитать состояние: ${error.message}`);
  });
}

if (typeof document !== 'undefined') init();
