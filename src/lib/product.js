// Нормализация товара, как его отдаёт площадка, в то, что уходит в конверт (§5).
//
// Чистые функции, без браузера: модуль импортируется в node --test.
//
// Здесь же — единственное место, где решается, какие поля товара вообще имеют право
// покинуть страницу. Всё, чего нет в этом списке, отбрасывается молча:
//   sku         ← id
//   priceMinor  ← currentPrice (рубли → копейки)
//   baseMinor   ← oldPrice     (цена без скидки, решение 3a от 29.11.2026)
//   unit / amountValue ← amount («10 шт.» → 10 + «шт.»)
//   flags       ← discountPricing.discountCategory
// Ни названия, ни картинки, ни описания, ни адреса сюда не попадают.

// SKU у Лавки — 34–42 hex-символа, но форму не закладываем: принимаем безопасный
// алфавит и разумную длину, чтобы со страницы не утекла произвольная строка.
const SKU_RE = /^[A-Za-z0-9_-]{6,64}$/;

// Метка категории скидки уходит во flags. Допускаем только безопасный токен:
// значение приходит со страницы чужого сайта.
const DISCOUNT_RE = /^[a-z0-9_]{1,32}$/i;

// «10 шт.» → { amountValue: 10, unit: 'шт.' }; «1 л» → { amountValue: 1, unit: 'л' }.
// Единицы НЕ пересчитываем (реш. 1b): «1 л» остаётся литром, а не 1000 мл —
// приведение к базовым единицам это отдельная задача «честной меры», вне POC.
const AMOUNT_RE = /^(\d+(?:[.,]\d+)?)\s*([^\d\s]{1,8})$/;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Рубли → копейки. Цена на странице целая (проверено по HAR: 150 из 150 целых),
// но умножаем с округлением, чтобы копейки не потерялись, если они появятся.
export function toMinor(rubles) {
  if (!isFiniteNumber(rubles)) return null;
  const minor = Math.round(rubles * 100);
  return minor > 0 ? minor : null;
}

// Разбор меры. Не разобралось — не выдумываем: единица как есть, значение null.
export function parseAmount(amount) {
  if (typeof amount !== 'string') return { amountValue: null, unit: null };
  const text = amount.trim();
  if (!text) return { amountValue: null, unit: null };

  const m = AMOUNT_RE.exec(text);
  if (!m) return { amountValue: null, unit: text.slice(0, 16) };

  const value = Number(m[1].replace(',', '.'));
  return {
    amountValue: Number.isFinite(value) ? value : null,
    unit: m[2].toLowerCase(),
  };
}

// Категория скидки → метка во flags. Пусто/негодно → метки нет.
export function discountFlag(discountPricing) {
  const category = discountPricing && discountPricing.discountCategory;
  if (typeof category !== 'string') return null;
  const trimmed = category.trim();
  if (!DISCOUNT_RE.test(trimmed)) return null;
  return `discount:${trimmed.toLowerCase()}`;
}

// Один товар со страницы → запись для конверта. null, если товар непригоден:
// нет id, нет цены или товар недоступен. Лучше пропустить, чем записать мусор.
export function normalizeProduct(raw, { shop } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof shop !== 'string' || !shop) return null;

  const sku = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!SKU_RE.test(sku)) return null;

  const priceMinor = toMinor(raw.currentPrice);
  if (priceMinor === null) return null;

  if (raw.available === false) return null;

  const baseMinor = toMinor(raw.oldPrice);
  const { amountValue, unit } = parseAmount(raw.amount);

  const flag = discountFlag(raw.discountPricing);
  const flags = flag ? [flag] : [];

  return {
    shop,
    sku,
    priceMinor,
    // base может отсутствовать — тогда поле не выдумываем, а честно ставим null
    baseMinor,
    unit,
    amountValue,
    flags,
  };
}

// Список товаров: заглушки, недоступное и мусор отбрасываются. Порядок сохраняем,
// дубликаты по sku схлопываем (первый победил) — на странице их быть не должно.
export function normalizeProducts(rawList, { shop } = {}) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawList) {
    const product = normalizeProduct(raw, { shop });
    if (!product) continue;
    if (seen.has(product.sku)) continue;
    seen.add(product.sku);
    out.push(product);
  }
  return out;
}
