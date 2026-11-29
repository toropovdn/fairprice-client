// Ключ зоны (zkey): "<shop>:<depot_id>@<geohash6>".
//
// Решение от 29.11.2026: ключ строится из того, что площадка сама сообщает о зоне,
// и обе части обязательны.
//   depot_id — собственный идентификатор даркстора у площадки (у Лавки `depotId`,
//              например 108603). Это её же понятие «тот же склад», поэтому им
//              опровергается отмазка «разные дарксторы».
//   geohash6 — грубая ячейка адреса доставки (~1,2 км): страховка, что совпал
//              не только склад, но и адрес.
// Нет любой из частей — ключа нет, сравнение не делается: одна и та же форма
// ключа всегда, иначе пары «моя/чистая» молча не склеились бы.
//
// Координаты устройства (navigator.geolocation) не используются: они говорят,
// где лежит телефон, а не куда оформлен заказ. Источник координат — сама страница.
//
// Чистые функции без обращений к браузеру на верхнем уровне — модуль можно
// импортировать в node --test. Наружу уходит только zkey и (для дашборда)
// грубый geohash5; координаты и адрес остаются на устройстве.

// Стандартный base32-алфавит geohash.
const ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

// Разрешённые формы полей zkey. shop — короткий слаг; depot_id приходит со
// страницы чужого сайта, поэтому его форма проверяется: `@` и `:` запрещены,
// иначе значение сломало бы формат ключа.
// Без флага /i: слаг площадки всегда в нижнем регистре (id адаптера), а
// ZKEY_RE в background.js регистр различает. Иначе ключ с 'LAVKA' собирался бы
// здесь и молча отвергался при приёме. С 30.11.2026 ZKEY_RE живёт в этом же файле
// (экспортируется), а background.js и envelope.js берут его отсюда.
const SHOP_RE = /^[a-z0-9_-]{1,32}$/;
const DEPOT_RE = /^[A-Za-z0-9._-]{1,64}$/;

// Форма готового ключа зоны и ячейки geohash. Живёт здесь, рядом с теми, кто эти
// ключи собирает: с 30.11.2026 её берут и приёмник пачек (background.js), и сборка
// конверта (envelope.js). Вторая копия этой регулярки означала бы, что ключ,
// собранный по одной форме, молча отвергается другой, — так уже случалось
// с регистром слага площадки.
export const ZKEY_RE = /^[a-z0-9_-]{1,32}:[A-Za-z0-9._-]{1,64}@[0-9b-hj-kmnp-z]{6}$/;
const GH_RE = Object.freeze({
  5: /^[0-9b-hj-kmnp-z]{5}$/,
  6: /^[0-9b-hj-kmnp-z]{6}$/,
});

export function isZkey(value) {
  return typeof value === 'string' && ZKEY_RE.test(value);
}

export function isGeohash(value, precision) {
  const re = GH_RE[precision];
  return typeof re !== 'undefined' && typeof value === 'string' && re.test(value);
}

export const GH_PRECISION = Object.freeze({ zone: 6, coarse: 5 });

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Координаты пригодны, только если это числа в допустимом диапазоне. Вне
// диапазона считаем их отсутствующими (не бросаем): низкоуровневый geohash()
// остаётся строгим, а слой зон — мягким.
function inRange(lat, lon) {
  return (
    isFiniteNumber(lat) && lat >= -90 && lat <= 90 &&
    isFiniteNumber(lon) && lon >= -180 && lon <= 180
  );
}

// Стандартный base32-geohash. Проверяет вход и бросает TypeError на мусор.
export function geohash(lat, lon, precision) {
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
    throw new TypeError(`geohash: lat должен быть числом в [-90, 90], получено ${lat}`);
  }
  if (!isFiniteNumber(lon) || lon < -180 || lon > 180) {
    throw new TypeError(`geohash: lon должен быть числом в [-180, 180], получено ${lon}`);
  }
  if (!Number.isInteger(precision) || precision < 1 || precision > 12) {
    throw new TypeError(`geohash: precision должен быть целым 1..12, получено ${precision}`);
  }

  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let hash = '';
  let bit = 0;
  let ch = 0;
  let even = true;

  while (hash.length < precision) {
    const mid = even ? (lonMin + lonMax) / 2 : (latMin + latMax) / 2;
    const value = even ? lon : lat;
    if (value >= mid) {
      ch = (ch << 1) | 1;
      if (even) lonMin = mid;
      else latMin = mid;
    } else {
      ch = ch << 1;
      if (even) lonMax = mid;
      else latMax = mid;
    }
    even = !even;
    if (bit < 4) {
      bit += 1;
    } else {
      hash += ALPHABET[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

// Проверка диапазонов и округление до 4 знаков (~11 м): точные координаты не храним.
export function normalizeCoords({ lat, lon } = {}) {
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
    throw new TypeError(`normalizeCoords: lat должен быть числом в [-90, 90], получено ${lat}`);
  }
  if (!isFiniteNumber(lon) || lon < -180 || lon > 180) {
    throw new TypeError(`normalizeCoords: lon должен быть числом в [-180, 180], получено ${lon}`);
  }
  return {
    lat: Math.round(lat * 1e4) / 1e4,
    lon: Math.round(lon * 1e4) / 1e4,
  };
}

// depot_id приходит из JSON страницы: числом (108603) или строкой ('108603').
// Нормализуем число в строку, затем проверяем форму. Не подошло — null, и зоны нет.
export function normalizeDepotId(depotId) {
  let d;
  if (typeof depotId === 'string') d = depotId;
  else if (typeof depotId === 'number' && Number.isFinite(depotId)) d = String(depotId);
  else return null;

  d = d.trim();
  return DEPOT_RE.test(d) ? d : null;
}

// Грубый ключ (geohash5) для публичного дашборда; null, если координат нет или
// они вне диапазона (не бросаем).
export function coarseFromCoords(lat, lon) {
  if (!inRange(lat, lon)) return null;
  return geohash(lat, lon, GH_PRECISION.coarse);
}

// Собирает zkey. Строго: нужны и depot_id, и координаты. Любой пропуск → null.
export function zoneKeyFromDepot(shop, depotId, lat, lon) {
  if (typeof shop !== 'string') return null;
  const s = shop.trim();
  if (!SHOP_RE.test(s)) return null;

  const d = normalizeDepotId(depotId);
  if (!d) return null;

  if (!inRange(lat, lon)) return null;

  return `${s}:${d}@${geohash(lat, lon, GH_PRECISION.zone)}`;
}

// Собирает зону целиком. В результате только строки zkey/gh5Coarse и метка
// source — ни одного числа с координатами.
export function resolveZone({ shop, depotId, coords } = {}) {
  const lat = coords ? coords.lat : undefined;
  const lon = coords ? coords.lon : undefined;

  const zkey = zoneKeyFromDepot(shop, depotId, lat, lon);
  if (!zkey) return null;

  return {
    zkey,
    gh5Coarse: coarseFromCoords(lat, lon),
    source: 'depot',
  };
}
