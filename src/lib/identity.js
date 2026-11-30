// Всё, что описывает установку, а не наблюдение: псевдоним `install_h` и номер дня
// наблюдения `day_n` (§5, §6 SPEC).
//
// `install_h = HMAC(salt_local, install_key)`, где запись читается так, как её читают
// в криптографии: первый аргумент — ключ, второй — сообщение. То есть ключ HMAC — это
// соль, а сообщение — ключ установки. Обе величины случайны и обе остаются на
// устройстве: сервер видит только hex от результата и не может ни вернуть соль
// обратно, ни связать установки между собой (серверного «pepper» не существует).
//
// Зачем это вообще: по `install_h` сервер считает `distinct_install_h` — число разных
// людей, увидевших цену в одной и той же зоне и в один и тот же час (§4.5). Один
// человек при этом даёт один голос в час: на клиенте ключ дедупликации
// (shop, sku, zkey, hour) схлопывает повторные заходы (§6, `time.js`).
//
// Модуль не обращается к браузеру на верхнем уровне: `crypto` передаётся параметром
// (в тестах — тот же WebCrypto из Node, он даёт независимую сверку с `node:crypto`).

import { KEYS } from './storage.js';
import { isoLocal } from './time.js';

const SALT_BYTES = 32;
const KEY_BYTES = 32;
const HEX_BYTES_RE = /^[0-9a-f]{64}$/;

// Длина псевдонима в hex-знаках: 16 знаков = 64 бита. Больше не нужно — это не
// секрет, а метка; меньше нельзя — при 10 волонтёрах (§9) вероятность совпадения
// двух установок должна быть ничтожной.
export const INSTALL_H_HEX = 16;
const INSTALL_H_RE = new RegExp(`^[0-9a-f]{${INSTALL_H_HEX}}$`);

const DAY_MS = 24 * 60 * 60 * 1000;

function requireCrypto(crypto) {
  if (!crypto || !crypto.subtle || typeof crypto.getRandomValues !== 'function') {
    throw new Error('identity: нужен WebCrypto (crypto.subtle и getRandomValues)');
  }
  return crypto;
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Случайные байты в hex — соль и ключ установки.
export function randomHex(bytes, crypto = globalThis.crypto) {
  const c = requireCrypto(crypto);
  const buffer = new Uint8Array(bytes);
  c.getRandomValues(buffer);
  return toHex(buffer);
}

export function isInstallH(value) {
  return typeof value === 'string' && INSTALL_H_RE.test(value);
}

// Псевдоним установки. Считается один раз и кладётся в хранилище: соль — секрет,
// который нельзя пересчитывать, а HMAC от неё — не секрет, но и не то, что стоит
// считать на каждый конверт (в пачке их бывает 500).
//
// Если соль уже есть, а `install_h` стёрт (например, после отзыва согласия
// `clearAll` убрал всё), псевдоним не восстанавливается: соли тоже нет, и новая
// установка получает новый псевдоним. Это и нужно — «после отзыва устройство для
// сервера новое» (§7).
export async function installHash(store, { crypto = globalThis.crypto } = {}) {
  const known = await store.get(KEYS.installH, null);
  if (isInstallH(known)) return known;

  const salt = await ensureRandomHex(store, KEYS.salt, SALT_BYTES, crypto);
  const key = await ensureRandomHex(store, KEYS.installKey, KEY_BYTES, crypto);
  const hash = await hmacHex(salt, key, crypto);
  await store.set(KEYS.installH, hash);
  return hash;
}

async function ensureRandomHex(store, name, bytes, crypto) {
  const existing = await store.get(name, null);
  if (typeof existing === 'string' && HEX_BYTES_RE.test(existing)) return existing;
  const fresh = randomHex(bytes, crypto);
  await store.set(name, fresh);
  return fresh;
}

// HMAC-SHA-256(salt, install_key) → первые `INSTALL_H_HEX` hex-знаков.
// Вынесено отдельно, потому что это единственное место с криптографией: тест
// сверяет результат с независимой реализацией (`node:crypto`), а не сам с собой.
export async function hmacHex(saltHex, messageHex, crypto = globalThis.crypto) {
  const c = requireCrypto(crypto);
  const encoder = new TextEncoder();
  const key = await c.subtle.importKey(
    'raw',
    encoder.encode(saltHex),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await c.subtle.sign('HMAC', key, encoder.encode(messageHex));
  return toHex(new Uint8Array(mac)).slice(0, INSTALL_H_HEX);
}

// Номер дня наблюдения (реш. 3a от 30.11.2026): первый день наблюдения — 1-й,
// дальше +1 каждые сутки от его начала. Хранится момент первого наблюдения, а не
// счётчик: счётчик пришлось бы увеличивать по будильнику, и в день без наблюдений
// он бы «замирал», то есть показывал не то, что обещает имя поля.
//
// Часы устройства могли уехать назад (перевод времени, ручная правка): номер дня
// тогда не уменьшается, а остаётся прежним — отрицательного `day_n` в конверте
// быть не может, контракт §5 требует положительное целое.
export async function dayNumber(store, now) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError('dayNumber: нужен валидный Date');
  }
  const saved = await store.get(KEYS.dayStart, null);
  const savedMs = typeof saved === 'string' ? Date.parse(saved) : NaN;
  if (Number.isNaN(savedMs)) {
    await store.set(KEYS.dayStart, isoLocal(now));
    await store.set(KEYS.dayN, 1);
    return 1;
  }
  const days = Math.floor((now.getTime() - savedMs) / DAY_MS) + 1;
  // Номер дня не уменьшается. Одного ограничения «не меньше единицы» мало: при
  // откате часов на вторые сутки расчёт дал бы 2 после уже выданной тройки, и
  // сервер решил бы, что наблюдение сделано в другой день (замечание ревью
  // 30.11.2026). Поэтому помним последнее выданное значение и не опускаемся ниже.
  const last = await store.get(KEYS.dayN, null);
  const value = Math.max(Number.isInteger(last) ? last : 1, days, 1);
  if (value !== last) await store.set(KEYS.dayN, value);
  return value;
}
