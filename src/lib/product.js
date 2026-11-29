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

// Мера (единица измерения) берётся ТОЛЬКО из закрытого списка (реш. 1b от 30.11.2026).
// Почему закрытый: единица уходит в конверт, а приходит со страницы чужого сайта.
// Произвольная строка оттуда — это и утечка, и мусор в данных; закрытый словарь
// оставляет в конверте сравнимые значения, а «мера неизвестна» честно остаётся null.
// Список расширяется сознательно, вместе с тестом: единица, которой здесь нет,
// в конверт не попадёт.
export const UNITS = Object.freeze(['шт.', 'уп.', 'упак.', 'пач.', 'порц.', 'кг', 'г', 'л', 'мл', 'м', 'м²']);

// Написания, которые считаем той же единицей (площадка пишет по-разному).
// Ключ обязан проходить шаблон меры ниже: не длиннее 8 знаков и без пробелов,
// иначе он недостижим (это проверяет тест «каждый синоним достижим»).
export const UNIT_ALIASES = Object.freeze({
  шт: 'шт.', штук: 'шт.', штуки: 'шт.', штука: 'шт.',
  'уп': 'уп.', упак: 'упак.', упаковка: 'упак.',
  пач: 'пач.', пачка: 'пач.',
  порц: 'порц.', порция: 'порц.',
  'кг.': 'кг',
  'г.': 'г', гр: 'г', 'гр.': 'г', грамм: 'г', граммы: 'г',
  'л.': 'л', литр: 'л', литры: 'л',
  'мл.': 'мл',
  'м.': 'м', метр: 'м', метры: 'м',
  м2: 'м²', 'кв.м': 'м²',
});

const UNITS_SET = new Set(UNITS);

// «шт.» и «ШТ.» — одно и то же; «ШТ» тоже приводим к «шт.».
function canonicalUnit(raw) {
  if (typeof raw !== 'string') return null;
  const word = raw.trim().toLowerCase();
  if (!word) return null;
  if (UNITS_SET.has(word)) return word;
  const alias = UNIT_ALIASES[word];
  return alias && UNITS_SET.has(alias) ? alias : null;
}

// «10 шт.» → { amountValue: 10, unit: 'шт.' }; «1 л» → { amountValue: 1, unit: 'л' }.
// Единицы НЕ пересчитываем (реш. 1b от 29.11.2026): «1 л» остаётся литром, а не
// 1000 мл — приведение к базовым единицам это отдельная задача «честной меры», вне POC.
// В меру пускаем и цифры («м2»), потому что строгость задаёт не этот шаблон, а
// закрытый список единиц выше: всё, чего в нём нет, отбрасывается.
const AMOUNT_RE = /^(\d+(?:[.,]\d+)?)\s*([^\s]{1,8})$/;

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

// Разбор меры. Не разобралось или единицы нет в закрытом списке — не выдумываем:
// и значение, и единица остаются null («мера неизвестна»).
export function parseAmount(amount) {
  if (typeof amount !== 'string') return { amountValue: null, unit: null };
  const text = amount.trim();
  if (!text) return { amountValue: null, unit: null };

  const m = AMOUNT_RE.exec(text);
  if (!m) return { amountValue: null, unit: null };

  const unit = canonicalUnit(m[2]);
  if (!unit) return { amountValue: null, unit: null };

  const value = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return { amountValue: null, unit: null };

  return { amountValue: value, unit };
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
