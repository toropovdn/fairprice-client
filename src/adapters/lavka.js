// Адаптер Яндекс Лавки (боевой, шаг 3).
//
// Данные приходят двумя путями (§2.1 SPEC):
//   1. список категории — серверный рендер: всё состояние в теге
//      <script id="storedehydratedstate-data"> → читается прямо из DOM;
//   2. карточка товара — SPA: перехват запросов в главном мире (content/bridge.js),
//      дальше JSON попадает сюда через parseCaptured().
//
// Что отсюда уходит наружу — решает lib/product.js, и только он. Здесь мы
// разбираем структуру страницы и НИЧЕГО не логируем: в этих JSON лежит полный
// адрес доставки, включая код домофона (§2.1 SPEC).

import { normalizeProducts, normalizeProduct } from '../lib/product.js';
import { resolveZone } from '../lib/zone.js';

export const ID = 'lavka';

// Тег, в котором Лавка отдаёт состояние страницы. Держим в константе, чтобы
// адаптер и тесты не расходились.
export const SSR_STATE_ID = 'storedehydratedstate-data';

// Адреса, которые перехватывает bridge.js. Список намеренно продублирован:
// мостовой скрипт — классический, он не может импортировать модули расширения.
// Менять оба места сразу (см. src/content/bridge.js).
export const CAPTURED = Object.freeze({
  PRODUCT: 'product',
  UPSALE: 'upsale',
  SERVICE_INFO: 'service-info',
});

function readStateDocument() {
  if (typeof document === 'undefined') return null;
  const node = document.getElementById(SSR_STATE_ID);
  if (!node || typeof node.textContent !== 'string') return null;
  try {
    const parsed = JSON.parse(node.textContent);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // Битый JSON — не наша авария: просто считаем, что данных нет.
    return null;
  }
}

// Канал площадки: у Лавки их три (обычная, супермаркет, кафе), и у каждого СВОЙ
// даркстор. Смешать списки нельзя — тогда в конверт попали бы цены чужой зоны.
export function activeDepotType(state) {
  const type = state?.storage?.depotType;
  return typeof type === 'string' && type ? type : 'regular';
}

// Состояние страницы → товары активного канала.
export function productsFromState(state, shop = ID) {
  if (!state) return [];
  const list = state?.products?.[activeDepotType(state)];
  return normalizeProducts(list, { shop });
}

// Состояние страницы → зона: id даркстора + координаты адреса доставки.
// Приоритет у startup.depotId (это даркстор текущего канала), затем serviceInfo.
export function zoneFromState(state, shop = ID) {
  if (!state) return null;

  const depotId = state?.startup?.depotId ?? state?.serviceInfo?.regular?.depotId ?? null;

  const address = state?.currentAddress ?? {};
  const point = address.geoPoint ?? address;
  const lat = point?.lat ?? address.lat;
  const lon = point?.lon ?? address.lon;

  return resolveZone({ shop, depotId, coords: { lat, lon } });
}

// Перехваченный ответ → товары и (если повезло) id даркстора.
// Возвращаем только разобранное; ни одно поле не покидает эту функцию как есть.
export function parseCaptured(captured = null, shop = ID) {
  const { kind, position, body } =
    captured && typeof captured === 'object' ? captured : {};
  const out = { products: [], zone: null };
  if (!body || typeof body !== 'object' || !kind) return out;

  if (kind === CAPTURED.PRODUCT) {
    const one = normalizeProduct(body.product, { shop });
    if (one) out.products = [one];
  } else if (kind === CAPTURED.UPSALE) {
    const items = Array.isArray(body.items) ? body.items : [];
    out.products = normalizeProducts(
      items.map((item) => item?.value).filter(Boolean),
      { shop },
    );
  } else if (kind === CAPTURED.SERVICE_INFO) {
    // На карточке id даркстора есть только здесь; адрес берём из запроса
    // (position.location = [lon, lat]).
    const coords = {
      lat: Array.isArray(position) ? position[1] : undefined,
      lon: Array.isArray(position) ? position[0] : undefined,
    };
    out.zone = resolveZone({ shop, depotId: body.depotId ?? null, coords });
  }

  return out;
}

export default {
  id: ID,
  implemented: true,

  match(url) {
    return /^https:\/\/lavka\.yandex\.ru\//.test(String(url));
  },

  // Список категории (и любая страница с серверным состоянием).
  readProducts() {
    return productsFromState(readStateDocument(), ID);
  },

  readZoneHint() {
    return zoneFromState(readStateDocument(), ID);
  },

  // Карточка: bridge.js присылает разобранный JSON перехваченного запроса.
  parseCaptured(payload) {
    return parseCaptured(payload, ID);
  },

  // «Чистая» цена — шаг 4. Пока честно говорим «нет», а не выдумываем.
  catalogPrice() {
    return null;
  },
};
