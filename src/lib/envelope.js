// Конверт данных (§5 SPEC) — единственное, что уходит с устройства.
//
// Модуль собирает конверт из наблюдения и проверяет готовый конверт. Он же —
// последний барьер перед отправкой: набор полей закрыт, и поле, которого нет в §5,
// в конверт попасть не может. Проверка машинная, а не текстовая: §12 обещает
// в чек-листе, что в конверте нет ничего лишнего, и обещание должно проверяться
// тестом, а не обещанием.
//
// Решения шага 4 (30.11.2026):
//   - одна запись на пару: `price_minor` несёт и мою цену со страницы, и каталожную
//     из отдельного запроса (§4.2 читается как «пара принята» — и тогда пишется
//     один конверт с дельтой, и `pair_id` помечает эту пару);
//   - нет опознавательного (`shop`, `sku`, `ts`, `hour`, моя цена) → `null`: писать нечего;
//   - значение есть, но недопустимо → `TypeError`: молча потерять наблюдение из-за
//     своей опечатки хуже, чем упасть на месте;
//   - `mode` — это описание механизма, которым получена чистая цена. Нет чистой
//     цены (реш. 30.11.2026: в POC её источника нет) — `mode` равен `null`, а не
//     `catalog`: записывать механизм, которого не было, значит класть в данные ложь;
//     если `mode` всё же передан, он обязан быть из списка `MODES`.

import { UNITS } from './product.js';
import { hourFromTs } from './time.js';
import { isGeohash, isZkey } from './zone.js';

export const ENVELOPE_VERSION = 1;
export const MODES = Object.freeze(['catalog']);
export const CHANNELS = Object.freeze(['web', 'lab']);
export const PRICE_FIELDS = Object.freeze(['mine', 'base', 'clean', 'catalog']);

// Порядок полей — как в §5, чтобы список в коде и список в спеке читались одинаково.
export const ENVELOPE_FIELDS = Object.freeze([
  'v',
  'shop',
  'sku',
  'zone',
  'gh5_coarse',
  'price_minor',
  'unit',
  'amount_value',
  'channel',
  'ts',
  'hour',
  'install_h',
  'day_n',
  'device',
  'flags',
  'pair_id',
  'mode',
]);

const DEVICE_FIELDS = Object.freeze(['os', 'browser']);

// Поля входа: внутри клиента camelCase, в конверте snake_case. Список закрыт —
// лишний ключ на входе считается ошибкой, а не «просто проигнорируем»: именно так
// в конверт и просочилось бы поле со страницы.
const INPUT_FIELDS = Object.freeze([
  'shop',
  'sku',
  'zone',
  'gh5Coarse',
  'prices',
  'unit',
  'amountValue',
  'channel',
  'ts',
  'hour',
  'installH',
  'dayN',
  'device',
  'flags',
  'pairId',
  'mode',
]);

const UNITS_SET = new Set(UNITS);
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

// Отсутствие, недопустимость и годность — три разных случая, и путать их нельзя:
// отсутствие поля означает «писать нечего», недопустимое значение — ошибку в коде.
//
// Пустая строка — это значение, а не отсутствие: `mode: ''` или `channel: ''` — опечатка
// вызывающего, и она обязана упасть, а не превратиться в значение по умолчанию.
// Исключение — опознавательные поля (`blankIsAbsent`): там пустое значит «наблюдение
// не к чему привязать» (реш. 30.11.2026, уточнено по замечанию ревью).
function isOmitted(value) {
  return value === undefined || value === null;
}

function check(name, value, isValid, { blankIsAbsent = false } = {}) {
  if (blankIsAbsent ? isOmitted(value) || value === '' : isOmitted(value)) return null;
  if (!isValid(value)) throw new TypeError(`конверт: недопустимое поле ${name}`);
  return value;
}

// Опознавательные поля: пустые строки здесь означают «нечего писать».
function identify(name, value, isValid) {
  return check(name, value, isValid, { blankIsAbsent: true });
}

function normalizePrices(prices) {
  if (isOmitted(prices)) return null;
  if (!isRecord(prices)) throw new TypeError('конверт: price_minor должен быть объектом');
  const extra = Object.keys(prices).filter((key) => !PRICE_FIELDS.includes(key));
  if (extra.length) throw new TypeError(`конверт: неизвестные поля цены: ${extra.join(', ')}`);

  const out = {};
  for (const field of PRICE_FIELDS) {
    const value = prices[field];
    if (value === null || value === undefined) {
      out[field] = null;
    } else if (isPositiveInt(value)) {
      out[field] = value;
    } else {
      throw new TypeError(`конверт: цена ${field} должна быть целым числом копеек больше нуля`);
    }
  }
  // Моя цена — опознавательный признак наблюдения: конверт без неё описывал бы
  // сравнение, которого не было.
  if (out.mine === null) return null;
  return out;
}

function normalizeDevice(device) {
  if (isOmitted(device)) return null;
  if (!isRecord(device)) throw new TypeError('конверт: device должен быть объектом');
  const keys = Object.keys(device);
  if (keys.length !== DEVICE_FIELDS.length || DEVICE_FIELDS.some((field) => !keys.includes(field))) {
    throw new TypeError('конверт: device описывается только полями os и browser');
  }
  for (const field of DEVICE_FIELDS) {
    const value = device[field];
    if (value !== null && value !== undefined && !isNonBlankString(value)) {
      throw new TypeError(`конверт: недопустимое поле device.${field}`);
    }
  }
  return { os: device.os ?? null, browser: device.browser ?? null };
}

function normalizeFlags(flags) {
  if (isOmitted(flags)) return [];
  if (!Array.isArray(flags) || flags.some((flag) => !isNonBlankString(flag))) {
    throw new TypeError('конверт: flags — массив непустых строк');
  }
  return [...flags];
}

// Сборка конверта. Единственная точка, где набор полей превращается в объект,
// который уйдёт на приёмник.
export function buildEnvelope(input = {}) {
  if (!isRecord(input)) throw new TypeError('buildEnvelope: нужен объект наблюдения');

  const unknown = Object.keys(input).filter((key) => !INPUT_FIELDS.includes(key));
  if (unknown.length) throw new TypeError(`buildEnvelope: неизвестные поля входа: ${unknown.join(', ')}`);

  // Опознавательные: без любого из них наблюдение не к чему привязать.
  const shop = identify('shop', input.shop, isNonBlankString);
  const sku = identify('sku', input.sku, isNonBlankString);
  const ts = identify('ts', input.ts, (value) => !Number.isNaN(Date.parse(value)));
  const hour = identify('hour', input.hour, (value) => /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(value));
  const priceMinor = normalizePrices(input.prices);
  if (!shop || !sku || !ts || !hour || !priceMinor) return null;

  // Часовая корзина обязана быть вырезкой из `ts`, а не вторым расчётом (§6, time.js):
  // иначе сервер сгруппирует наблюдение не в тот час, и никто этого не заметит.
  if (hourFromTs(ts) !== hour) {
    throw new TypeError('конверт: hour не совпадает с ts');
  }

  // Зона необязательна: без неё конверт пишется как одиночное наблюдение (§6).
  // Принятая форма ключа — та же, что у приёмника, из zone.js.
  const zone = check('zone', input.zone, isZkey);
  const gh5Coarse = check('gh5Coarse', input.gh5Coarse, (value) => isGeohash(value, 5));

  const unit = check('unit', input.unit, (value) => UNITS_SET.has(value));
  const amountValue = check('amountValue', input.amountValue, (value) => Number.isFinite(value) && value > 0);
  // Мера и число к ней живут вместе (реш. 1b от 30.11.2026): «10» без «шт.» не мера.
  if ((unit === null) !== (amountValue === null)) {
    throw new TypeError('конверт: unit и amount_value заполняются только вместе');
  }

  const channel = check('channel', input.channel, (value) => CHANNELS.includes(value)) ?? 'web';
  const installH = check('installH', input.installH, isNonBlankString);
  const dayN = check('dayN', input.dayN, isPositiveInt);
  const pairId = check('pairId', input.pairId, (value) => UUID_V4_RE.test(value));
  const mode = check('mode', input.mode, (value) => MODES.includes(value));

  return {
    v: ENVELOPE_VERSION,
    shop,
    sku,
    zone: zone ?? null,
    gh5_coarse: gh5Coarse ?? null,
    price_minor: priceMinor,
    unit: unit ?? null,
    amount_value: amountValue ?? null,
    channel,
    ts,
    hour,
    install_h: installH ?? null,
    day_n: dayN ?? null,
    device: normalizeDevice(input.device),
    flags: normalizeFlags(input.flags),
    pair_id: pairId ?? null,
    mode,
  };
}

// Обратное превращение: из конверта в поля входа. Нужно, чтобы проверка готового
// конверта шла через ту же сборку и не могла разойтись с ней в правилах.
function toInput(envelope) {
  return {
    shop: envelope.shop,
    sku: envelope.sku,
    zone: envelope.zone,
    gh5Coarse: envelope.gh5_coarse,
    prices: envelope.price_minor,
    unit: envelope.unit,
    amountValue: envelope.amount_value,
    channel: envelope.channel,
    ts: envelope.ts,
    hour: envelope.hour,
    installH: envelope.install_h,
    dayN: envelope.day_n,
    device: envelope.device,
    flags: envelope.flags,
    pairId: envelope.pair_id,
    mode: envelope.mode,
  };
}

// Каноническая запись значения: порядок ключей не важен, важно, что набор полей
// и значения совпадают ровно.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

// Готовый конверт пригоден, если он ровно таков, каким его собрала бы эта же
// функция: ни лишнего поля, ни пропущенного, ни подменённого типа.
export function isEnvelope(value) {
  if (!isRecord(value)) return false;
  if (value.v !== ENVELOPE_VERSION) return false;

  const keys = Object.keys(value);
  if (keys.length !== ENVELOPE_FIELDS.length) return false;
  if (ENVELOPE_FIELDS.some((field) => !Object.prototype.hasOwnProperty.call(value, field))) return false;

  let rebuilt;
  try {
    rebuilt = buildEnvelope(toInput(value));
  } catch {
    return false;
  }
  if (rebuilt === null) return false;
  return canonical(rebuilt) === canonical(value);
}
