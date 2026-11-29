// Content script площадки — изолированный мир (шаг 3).
//
// Задачи: найти адаптер по allow-list, собрать «мою» цену и зону из двух
// источников (§2.1 SPEC) и отдать их в background. Сам ничего не хранит и никуда
// не ходит по сети: единственный канал — runtime.sendMessage.
//
// Источник 1: серверное состояние страницы (список категории) — читает адаптер.
// Источник 2: перехваченные запросы (карточка товара) — присылает bridge.js
//             в главном мире через window.postMessage.
//
// Классический скрипт: content_scripts не поддерживают ES-модули, поэтому
// адаптер подгружается динамическим import() из web_accessible_resources.

(async () => {
  const api = globalThis.browser ?? globalThis.chrome;

  // Во фреймах не работаем: цены там нет, а лишние чтения страницы не нужны.
  if (window.top !== window) return;

  const ADAPTERS = [
    { path: 'src/adapters/lavka.js' },
    { path: 'src/adapters/vkusvill.js' },
    { path: 'src/adapters/samokat.js' },
  ];
  const BRIDGE_MARK = 'fp:capture';
  // Собираем всплеск изменений (страница догружает товары порциями) и отправляем
  // один раз, а не по сообщению на запрос.
  const DEBOUNCE_MS = 400;
  const CAPTURE_KINDS = new Set(['product', 'upsale', 'service-info']);

  const url = String(location.href);

  let adapter = null;
  for (const entry of ADAPTERS) {
    let mod;
    try {
      mod = await import(api.runtime.getURL(entry.path));
    } catch (error) {
      // Сбой одного адаптера не должен блокировать остальные.
      console.warn('[fairprice] адаптер не загрузился:', entry.path, error);
      continue;
    }
    const candidate = mod?.default ?? mod;
    if (!candidate || candidate.implemented !== true) continue;
    if (typeof candidate.match !== 'function' || !candidate.match(url)) continue;
    adapter = candidate;
    break;
  }

  if (!adapter) return;

  // Товары по sku: страница отдаёт одни и те же позиции несколько раз
  // (список + сопутствующие), а в конверте дубликаты не нужны.
  const products = new Map();
  let zone = null;
  let timer = null;

  function mergeProducts(list) {
    if (!Array.isArray(list)) return false;
    let changed = false;
    for (const product of list) {
      if (!product || typeof product.sku !== 'string') continue;
      if (products.has(product.sku)) continue;
      products.set(product.sku, product);
      changed = true;
    }
    return changed;
  }

  function readState() {
    let changed = false;
    try {
      if (typeof adapter.readProducts === 'function') {
        changed = mergeProducts(adapter.readProducts()) || changed;
      }
      if (typeof adapter.readZoneHint === 'function') {
        // Зона строго составная: неполная зона — это null, а не «почти зона».
        const found = adapter.readZoneHint();
        if (found && found.zkey) zone = found;
      }
    } catch (error) {
      console.warn('[fairprice] чтение состояния страницы:', error);
    }
    return changed;
  }

  function schedule() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, DEBOUNCE_MS);
  }

  async function flush() {
    timer = null;
    const list = [...products.values()];
    // Без зоны конверт бессмысленен: сравнивать нечего (§6 SPEC). Не отправляем.
    if (!list.length || !zone) return;
    try {
      await api.runtime.sendMessage({
        type: 'fp:products',
        shop: adapter.id,
        zone,
        products: list,
      });
    } catch (error) {
      console.warn('[fairprice] background недоступен:', error);
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin && event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.__fp !== BRIDGE_MARK) return;

    if (data.kind === 'nav') {
      // Переход внутри приложения: серверного состояния может не быть,
      // но если оно есть — перечитаем.
      if (readState()) schedule();
      return;
    }
    if (!CAPTURE_KINDS.has(data.kind)) return;
    if (typeof adapter.parseCaptured !== 'function') return;

    let parsed;
    try {
      parsed = adapter.parseCaptured({ kind: data.kind, position: data.position, body: data.body });
    } catch (error) {
      console.warn('[fairprice] разбор перехваченного ответа:', error);
      return;
    }
    const gotProducts = mergeProducts(parsed?.products);
    if (parsed?.zone && parsed.zone.zkey) zone = parsed.zone;
    if (gotProducts || parsed?.zone) schedule();
  });

  // Серверное состояние могло приехать вместе с документом — читаем сразу.
  readState();
  schedule();
})().catch((error) => console.warn('[fairprice] loader:', error));
