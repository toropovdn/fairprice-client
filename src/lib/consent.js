// Согласие и локальный отзыв.
//
// Работает с store, переданным аргументом (см. ./storage.js). На верхнем уровне
// к браузеру не обращаемся. Запись согласия: { v: 1, state, at }, где at —
// ISO-строка, переданная аргументом (детерминированность тестов).

import { KEYS } from './storage.js';

export const CONSENT_STATES = Object.freeze(['unset', 'granted', 'denied', 'revoked']);

const VERSION = 1;

function record(state, at) {
  return { v: VERSION, state, at };
}

export async function readStatus(store) {
  const entry = await store.get(KEYS.consent);
  if (!entry || typeof entry !== 'object') return 'unset';
  return CONSENT_STATES.includes(entry.state) ? entry.state : 'unset';
}

// Перезаписывает очередь переданным списком задач; пустой список удаляет ключ
// целиком, чтобы не держать мусор. Используется при отказе (deny).
async function keepQueue(store, tasks) {
  if (!tasks.length) await store.remove(KEYS.queue);
  else await store.set(KEYS.queue, tasks);
}

// grant только фиксирует согласие и очередь не трогает: висящую задачу revoke
// снимать нельзя. Цепочка revoke → grant до отправки очереди (шаг 6) иначе
// потеряла бы серверное удаление — соль уже стёрта, новый install_h будет другим,
// а старые строки на сервере останутся. Пусть серверную часть отзовёт задача.
export async function grant(store, at) {
  const entry = record('granted', at);
  await store.set(KEYS.consent, entry);
  return entry;
}

// Отказ: ставим denied и стираем локальные наблюдения (envelope-задачи и карту
// observations), саму запись согласия оставляем. Задачу для сервера не ставим:
// без согласия данные и так не уходили (см. гейт в background.js).
export async function deny(store, at) {
  const entry = record('denied', at);
  await store.set(KEYS.consent, entry);
  const queue = await store.get(KEYS.queue, []);
  if (Array.isArray(queue)) {
    await keepQueue(store, queue.filter((task) => !(task && task.type === 'envelope')));
  }
  await store.remove(KEYS.observations);
  await store.remove(KEYS.lastRead);
  return entry;
}

export async function isCollecting(store) {
  return (await readStatus(store)) === 'granted';
}

export async function revoke(store, at) {
  // install_h связывает устройство с серверными строками; появляется вместе с
  // солью (перед первой отправкой, шаг 6). Читаем его по приоритету: висящая
  // задача revoke → KEYS.installH → null. Второй отзыв подряд застаёт
  // KEYS.installH уже стёртым (clearAll), поэтому настоящий install_h берём из
  // задачи первого отзыва — иначе серверу после повторного отзыва будет нечего
  // удалять.
  const queue = await store.get(KEYS.queue, []);
  const observed = await store.get(KEYS.observations, null);
  const pending = Array.isArray(queue)
    ? queue.find((task) => task && task.type === 'revoke') ?? null
    : null;
  const storedH = await store.get(KEYS.installH, null);
  const installH = pending?.install_h ?? storedH ?? null;

  // Считаем локальные наблюдения, пока хранилище ещё цело. Шаг 3 пишет
  // дедуплицированные наблюдения в KEYS.observations (одна запись на товар в час),
  // поэтому именно размер этой карты и есть число наблюдений.
  const envelopes = Array.isArray(queue)
    ? queue.filter((task) => task && task.type === 'envelope').length
    : 0;
  const observedCount =
    observed && typeof observed === 'object' ? Object.keys(observed).length : 0;
  const observations = envelopes + observedCount;

  // Удаляем всё своё, затем оставляем ровно две записи: отозванное согласие и
  // единственную задачу revoke. install_h уходит на сервер, чтобы он удалил строки
  // своего хранилища (устройство без соли всё равно остаётся анонимным).
  // «удалено N наблюдений» показывает локальную часть; серверную часть добавит
  // ответ POST /v1/revoke на шаге 6.
  const removedKeys = await store.clearAll();
  await store.set(KEYS.consent, record('revoked', at));
  await store.set(KEYS.queue, [{ type: 'revoke', install_h: installH, at }]);
  return { removedKeys, observations, installH };
}

export async function pendingRevoke(store) {
  const queue = await store.get(KEYS.queue, []);
  if (!Array.isArray(queue)) return null;
  return queue.find((task) => task && task.type === 'revoke') ?? null;
}
