// Service worker (background).
//
// Шаг 1 — только каркас: принимаем «мою» цену со страницы и складываем её
// локально. Логика зоны, согласия, склейки пар и очереди добавляется на шагах
// 2, 4 и 6. Ничего наружу здесь не уходит: сетевой контакт появится вместе с
// очередью и описан в docs/SPEC.md §5.

import { createStore, browserArea, KEYS } from './lib/storage.js';

export const MESSAGE_PRODUCT = 'fp:product';

// Площадки из allow-list (docs/SPEC.md §7). Расширяется одновременно с манифестом.
export const SHOPS = Object.freeze(['lavka']);

// Сообщение приходит из content script, то есть с чужой страницы, поэтому поля
// проверяются по контракту адаптера (§3), а не по принципу «что-нибудь прислали».
// Сам sender не проверяем: круг отправителей ограничен манифестом
// (host_permissions + web_accessible_resources). Канал popup → background
// появится на шаге 3 и пройдёт через ту же валидацию.
export function createHandler({ store, log = () => {} }) {
  const allowed = new Set(SHOPS);

  return async function handle(message) {
    if (!message || typeof message !== 'object') return { ok: false, error: 'bad_message' };
    if (message.type !== MESSAGE_PRODUCT) return { ok: false, error: 'unknown_message' };

    const { shop, product } = message;
    if (typeof shop !== 'string' || !allowed.has(shop)) return { ok: false, error: 'unknown_shop' };
    if (!product || typeof product !== 'object') return { ok: false, error: 'bad_payload' };
    if (typeof product.sku !== 'string' || product.sku.trim() === '') {
      return { ok: false, error: 'bad_sku' };
    }
    if (!Number.isInteger(product.priceMinor) || product.priceMinor <= 0) {
      return { ok: false, error: 'bad_price' };
    }
    if (typeof product.unit !== 'string' || product.unit === '') {
      return { ok: false, error: 'bad_unit' };
    }
    if (!Array.isArray(product.promoFlags)) return { ok: false, error: 'bad_promo_flags' };

    await store.set(KEYS.lastProduct, { shop, product, seenAt: new Date().toISOString() });
    log('[fairprice] product', shop, product.sku, product.priceMinor);
    return { ok: true };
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
