// Ключ зоны (zkey): "<shop>:<id зоны площадки>" либо "gh6:<geohash6>".
//
// Чистые функции без обращений к браузеру на верхнем уровне — модуль можно
// импортировать в node --test. Наружу уходит только zkey и (для дашборда)
// грубый geohash5; координаты и адрес остаются на устройстве.

// Стандартный base32-алфавит geohash.
const ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

// Разрешённые формы полей zkey. shop — короткий слуг; hint — id зоны площадки,
// двоеточие запрещено (им разделяются shop и id). Всё остальное отбрасываем,
// чтобы произвольная строка со страницы чужого сайта не ушла наружу в zkey.
const SHOP_RE = /^[a-z0-9_-]{1,32}$/i;
const HINT_RE = /^[A-Za-z0-9._-]{1,64}$/;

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

// Приоритетный путь: собственный идентификатор зоны площадки. Нормализуем вход
// (число 213 → '213'), затем проверяем форму. Не подошло — null, и resolveZone
// уходит на fallback по координатам.
export function zoneKeyFromHint(shop, hint) {
  if (typeof shop !== 'string') return null;
  const s = shop.trim();
  if (!SHOP_RE.test(s)) return null;

  let h;
  if (typeof hint === 'string') h = hint;
  else if (typeof hint === 'number' && Number.isFinite(hint)) h = String(hint);
  else return null;

  h = h.trim();
  if (!HINT_RE.test(h)) return null;
  return `${s}:${h}`;
}

// Fallback: ключ из координат.
export function zoneKeyFromCoords(lat, lon) {
  return `gh6:${geohash(lat, lon, GH_PRECISION.zone)}`;
}

// Грубый ключ (geohash5) для публичного дашборда; null, если координат нет или
// они вне диапазона (не бросаем).
export function coarseFromCoords(lat, lon) {
  if (!inRange(lat, lon)) return null;
  return geohash(lat, lon, GH_PRECISION.coarse);
}

// Собирает zkey по приоритету hint → coords → null. В результате только строки
// zkey/gh5Coarse и метка source — ни одного числа с координатами.
export function resolveZone({ shop, hint, coords } = {}) {
  // Координаты вне диапазона — как если бы их вовсе не передали: валидный hint
  // сохраняет приоритет, а без hint результат будет null.
  const hasCoords = !!coords && inRange(coords.lat, coords.lon);
  const gh5Coarse = hasCoords ? coarseFromCoords(coords.lat, coords.lon) : null;

  const fromHint = zoneKeyFromHint(shop, hint);
  if (fromHint) return { zkey: fromHint, gh5Coarse, source: 'hint' };

  if (hasCoords) {
    return {
      zkey: zoneKeyFromCoords(coords.lat, coords.lon),
      gh5Coarse,
      source: 'coords',
    };
  }
  return null;
}
