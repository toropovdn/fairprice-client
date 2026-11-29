// Время в конверте (§5). Чистые функции — модуль импортируется в node --test.
//
// В конверт уходят два поля: `ts` — момент наблюдения со смещением устройства,
// и `hour` — часовая корзина. Часовая корзина нужна серверу как часть ключа
// группировки (shop, sku, zkey, hour) и как требование §4.5 «повтор в ≥2 разных
// часовых окнах»; поэтому она обязана быть строкой из `ts`, а не вторым расчётом.

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

// Смещение устройства в виде ±HH:MM.
function offsetSuffix(date) {
  // getTimezoneOffset() возвращает минуты со обратным знаком: для +03:00 это -180.
  const total = -date.getTimezoneOffset();
  const sign = total < 0 ? '-' : '+';
  const abs = Math.abs(total);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// Локальное время со смещением — то, что уходит в `ts`. Локальное, а не UTC:
// важно, в каком часу это было у человека, а не на сервере.
export function isoLocal(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError('isoLocal: нужен валидный Date');
  }
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    offsetSuffix(date)
  );
}

// Часовая корзина из `ts`: '2026-11-29T21:00:03+03:00' → '2026-11-29T21'.
// Отрезаем, а не пересчитываем, чтобы корзина не могла разойтись с самим `ts`.
export function hourFromTs(ts) {
  if (typeof ts !== 'string' || ts.length < 13) return null;
  const hour = ts.slice(0, 13);
  return /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) ? hour : null;
}

// Ключ дедупликации наблюдения (§6): на товар не больше одной записи в час.
// Имя собрано из тех же полей, что и на сервере, — по нему потом видно,
// почему две записи считались одной.
export function observationKey({ shop, sku, zkey, hour } = {}) {
  if (!shop || !sku || !zkey || !hour) return null;
  return `${shop}|${sku}|${zkey}|${hour}`;
}
