// Service worker (background).
//
// Шаг 3: принимаем «мою» цену и зону со страницы и складываем их локально.
// Склейка пар и «чистая» цена — шаг 4, очередь и отправка — шаг 6. Наружу отсюда
// по-прежнему ничего не уходит: сетевой контакт появится вместе с очередью
// (контракт — docs/SPEC.md §5).
//
// Дедупликация (решение от 29.11.2026): на товар не больше одной записи в час.
// Ключ (shop, sku, zkey, hour) собирается из тех же полей, что и на сервере.
// Локально он схлопывает ТОЛЬКО заходы одного человека на устройстве; на сервере
// тот же ключ, наоборот, группирует наблюдения разных людей — и именно поэтому
// один человек даёт один голос в час, а не двести.

import { createStore, browserArea, KEYS } from './lib/storage.js';
import { isCollecting } from './lib/consent.js';
import { isoLocal, hourFromTs, observationKey } from './lib/time.js';
import { UNITS } from './lib/product.js';

export const MESSAGE_PRODUCTS = 'fp:products';
export const MESSAGE_STATE = 'fp:state';

// Площадки из allow-list (docs/SPEC.md §7). Расширяется одновременно с манифестом.
export const SHOPS = Object.freeze(['lavka']);

// Потолок на пачку: защита от того, что со страницы прилетит бесконечный список.
const MAX_BATCH = 500;

const SKU_RE = /^[A-Za-z0-9_-]{6,64}$/;
const FLAG_RE = /^[a-z0-9:_-]{1,64}$/i;
const ZKEY_RE = /^[a-z0-9_-]{1,32}:[A-Za-z0-9._-]{1,64}@[0-9b-hj-kmnp-z]{6}$/;
const GH5_RE = /^[0-9b-hj-kmnp-z]{5}$/;
// Единица меры — только из закрытого списка (реш. 1b от 30.11.2026), того же,
// что применяет product.js на клиенте. Приёмник не доверяет странице: набор
// должен совпадать с обеих сторон, иначе запись отвергается.
const UNITS_SET = new Set(UNITS);

// Сколько товаров из пачки отброшено — для лога, а не для хранилища.
const MAX_SKIPPED_LOG = 5;

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

// Проверка товара по контракту (§3). Содержимое приходит со страницы чужого сайта,
// поэтому проверяем всё, а не только наличие полей.
function isProduct(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.sku !== 'string' || !SKU_RE.test(value.sku)) return false;
  if (!isPositiveInt(value.priceMinor)) return false;
  if (value.baseMinor !== null && !isPositiveInt(value.baseMinor)) return false;
  if (value.unit !== null && (typeof value.unit !== 'string' || !UNITS_SET.has(value.unit))) return false;
  if (value.amountValue !== null && typeof value.amountValue !== 'number') return false;
  if (!Array.isArray(value.flags) || value.flags.some((f) => typeof f !== 'string' || !FLAG_RE.test(f))) {
    return false;
  }
  return true;
}

function isZone(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.zkey !== 'string' || !ZKEY_RE.test(value.zkey)) return false;
  if (value.gh5Coarse !== null && (typeof value.gh5Coarse !== 'string' || !GH5_RE.test(value.gh5Coarse))) {
    return false;
  }
  return true;
}

export function createHandler({ store, log = () => {}, now = () => new Date() }) {
  const allowed = new Set(SHOPS);

  async function writeBatch(message) {
    const { shop, zone, products } = message;
    if (typeof shop !== 'string' || !allowed.has(shop)) return { ok: false, error: 'unknown_shop' };
    if (!isZone(zone)) return { ok: false, error: 'bad_zone' };
    if (!Array.isArray(products) || products.length === 0) return { ok: false, error: 'bad_payload' };
    if (products.length > MAX_BATCH) return { ok: false, error: 'too_many_products' };

    // Одна битая позиция не имеет права унести всю пачку (реш. 2a от 30.11.2026):
    // битые отбрасываем и говорим об этом числами, остальное сохраняем.
    const valid = [];
    const rejected = [];
    for (const product of products) (isProduct(product) ? valid : rejected).push(product);
    const skipped = rejected.length;
    if (skipped) {
      // В лог — только два поля, и только у первых нескольких: логи не место для
      // содержимого чужой страницы.
      const sample = rejected.slice(0, MAX_SKIPPED_LOG).map((p) => ({
        sku: typeof p?.sku === 'string' ? p.sku.slice(0, 64) : null,
        unit: typeof p?.unit === 'string' ? p.unit.slice(0, 16) : null,
      }));
      log('[fairprice] пропущено товаров в пачке:', skipped, sample);
    }
    if (!valid.length) {
      // Сохранять нечего: ничего не пишем и не трогаем lastRead.
      return { ok: true, saved: 0, skipped };
    }

    // Гейт согласия: без согласия ничего не пишем. Иначе после отзыва в
    // хранилище снова появились бы данные, а серверная задача revoke — нет.
    if (!(await isCollecting(store))) return { ok: false, error: 'no_consent' };

    const ts = isoLocal(now());
    const hour = hourFromTs(ts);
    if (!hour) return { ok: false, error: 'bad_time' };

    const bag = await store.get(KEYS.observations, null);
    const observations = bag && typeof bag === 'object' ? bag : {};

    const keys = [];
    for (const product of valid) {
      const key = observationKey({ shop, sku: product.sku, zkey: zone.zkey, hour });
      if (!key) continue;
      // Перезаписываем по ключу: цена могла измениться, а нам нужна та, что
      // человек видел последней в этом часу.
      observations[key] = {
        shop,
        sku: product.sku,
        zkey: zone.zkey,
        gh5Coarse: zone.gh5Coarse,
        hour,
        ts,
        priceMinor: product.priceMinor,
        baseMinor: product.baseMinor,
        unit: product.unit,
        amountValue: product.amountValue,
        flags: product.flags,
      };
      keys.push(key);
    }

    await store.set(KEYS.observations, observations);
    await store.set(KEYS.lastRead, {
      shop,
      zkey: zone.zkey,
      gh5Coarse: zone.gh5Coarse,
      hour,
      at: ts,
      count: keys.length,
      keys,
    });

    // Компенсирующая проверка: между isCollecting() и записью есть await, и если
    // ровно в этот момент пришёл отзыв, он уже сделал clearAll при state 'revoked'.
    // Тогда наши записи нарушили бы инвариант «после отзыва в хранилище только
    // согласие и задача revoke». Перечитываем согласие и при отзыве убираем их.
    if (!(await isCollecting(store))) {
      await store.remove(KEYS.observations);
      await store.remove(KEYS.lastRead);
      return { ok: false, error: 'no_consent' };
    }

    log('[fairprice] observations', shop, keys.length, 'skipped', skipped);
    return { ok: true, saved: keys.length, skipped };
  }

  // Чтение для попапа: только своё, ничего не пишем. Без согласия данных нет.
  async function readState() {
    const lastRead = await store.get(KEYS.lastRead, null);
    const bag = await store.get(KEYS.observations, null);
    const observations = bag && typeof bag === 'object' ? Object.values(bag) : [];
    const granted = await isCollecting(store);
    if (!granted) return { ok: true, consent: false, lastRead: null, list: [] };

    const keys = Array.isArray(lastRead?.keys) ? new Set(lastRead.keys) : null;
    const list = keys
      ? observations.filter((o) => o && typeof o.zkey === 'string' && keys.has(
        observationKey({ shop: o.shop, sku: o.sku, zkey: o.zkey, hour: o.hour }),
      ))
      : [];
    return { ok: true, consent: true, lastRead, list };
  }

  return async function handle(message) {
    if (!message || typeof message !== 'object') return { ok: false, error: 'bad_message' };

    if (message.type === MESSAGE_STATE) {
      try {
        return await readState();
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    }

    if (message.type !== MESSAGE_PRODUCTS) return { ok: false, error: 'unknown_message' };

    try {
      return await writeBatch(message);
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  };
}

export function register(runtime, { store = createStore(browserArea()), log } = {}) {
  const handle = createHandler({ store, log: log ?? ((...args) => console.debug(...args)) });
  runtime.onMessage.addListener((message, _sender, sendResponse) => {
    handle(message).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
    return true; // ответ асинхронный
  });
  return handle;
}

const runtime = (globalThis.chrome ?? globalThis.browser)?.runtime;
if (runtime) register(runtime);
