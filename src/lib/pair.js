// Шов «чистой» цены и гейт сопоставимости (§4.2, §4.3 SPEC).
//
// Пара «моя/чистая» принимается только при точном совпадении `zkey` и `|Δt| ≤ 30 мин`.
// Модуль чистый: в хранилище не смотрит, в сеть не ходит, ничего не логирует, — поэтому
// проверяется в `node --test` по одной причине отказа за раз.
//
// Здесь же считается Δ и наценка (§4.3): `Δ = mine − clean`, `наценка % = Δ / clean`.
// Наценка против `fair_base` считается на сервере — не здесь.
//
// Модуль не решает, что делать с отказом: он возвращает причину, а вызывающий пишет
// одиночное наблюдение без дельты (§4.2).

export const MAX_DRIFT_MIN = 30;

// Причины отказа — строками, а не числами: причина попадает в отчёт, в лог сервера
// и в тест, и по ней должно быть видно, что случилось, без чтения кода.
export const REASONS = Object.freeze({
  OK: 'ok',
  NO_CLEAN: 'no_clean',
  BAD_INPUT: 'bad_input',
  SKU_MISMATCH: 'sku_mismatch',
  ZKEY_MISMATCH: 'zkey_mismatch',
  UNIT_MISMATCH: 'unit_mismatch',
  BAD_TIME: 'bad_time',
  TOO_FAR: 'too_far',
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Цена в конверте — целое число копеек, строго больше нуля (§4.4: `price ≤ 0` — мусор).
function isPriceMinor(value) {
  return Number.isInteger(value) && value > 0;
}

function tsToDate(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms);
}

// Наценка в десятых долях процента (реш. 30.11.2026). Через toFixed, а не
// Math.round(v*10)/10: у второго на 3.2 получается 3.2000000000000004.
function roundTenths(value) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(1));
}

function newPairId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // Запасной путь для среды без crypto.randomUUID: форма uuid v4 сохраняется,
  // потому что поле помечено как uuid в §5.
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return [
    hex.slice(0, 4).join(''),
    hex.slice(4, 6).join(''),
    hex.slice(6, 8).join(''),
    hex.slice(8, 10).join(''),
    hex.slice(10, 16).join(''),
  ].join('-');
}

// Гейт сопоставимости. Возвращает `{ ok, reason, driftMin }`; `driftMin` — расхождение
// во времени в минутах (дробное), `null` если время не прочиталось.
//
// `maxDriftMin` можно только **ужесточить**: §4.2 фиксирует предел в 30 минут, и параметр
// существует, чтобы тест или эксперимент мог сузить окно, но не расширить его. Ослабить
// окно значило бы пропустить пару, у которой «замороженное» время разъехалось, — а это
// ровно то, ради чего гейт и стоит (замечание ревью 30.11.2026).
// Порядок проверок: сначала «нет данных», потом «данные не сходятся» — так причина
// отказа всегда называет первое, чего не хватило, и не прячет пропажу за расхождением.
export function pairGate({ mine, clean, maxDriftMin = MAX_DRIFT_MIN } = {}) {
  const limit = Number.isFinite(maxDriftMin) ? Math.min(maxDriftMin, MAX_DRIFT_MIN) : MAX_DRIFT_MIN;

  if (!isRecord(mine)) return { ok: false, reason: REASONS.BAD_INPUT, driftMin: null };
  if (!isRecord(clean)) return { ok: false, reason: REASONS.NO_CLEAN, driftMin: null };
  if (!isPriceMinor(mine.priceMinor) || !isPriceMinor(clean.priceMinor)) {
    return { ok: false, reason: REASONS.BAD_INPUT, driftMin: null };
  }

  // Товар должен быть тем же. В §4.2 не названо, но без этого проверка zkey и Δt
  // пропустила бы пару из разных товаров — а это уже не сопоставление, а ошибка.
  if (!isNonBlankString(mine.sku) || !isNonBlankString(clean.sku) || mine.sku !== clean.sku) {
    return { ok: false, reason: REASONS.SKU_MISMATCH, driftMin: null };
  }

  // Точное совпадение строки целиком: сравнивать «тот же даркстор, другая ячейка адреса»
  // и наоборот нельзя — тогда адрес перестаёт быть замороженным (§6).
  if (!isNonBlankString(mine.zkey) || !isNonBlankString(clean.zkey) || mine.zkey !== clean.zkey) {
    return { ok: false, reason: REASONS.ZKEY_MISMATCH, driftMin: null };
  }

  // Мера должна совпадать: килограмм против штуки — разные величины (§4.4 называет
  // несовпадение меры причиной отбраковки на сервере; локально дешевле не сравнивать).
  // Обе меры пустые — это не расхождение, а отсутствие данных: пара проходит.
  if ((mine.unit ?? null) !== (clean.unit ?? null)) {
    return { ok: false, reason: REASONS.UNIT_MISMATCH, driftMin: null };
  }

  const tMine = tsToDate(mine.ts);
  const tClean = tsToDate(clean.ts);
  if (!tMine || !tClean) return { ok: false, reason: REASONS.BAD_TIME, driftMin: null };

  // Знак расхождения не важен: важно, насколько разъехались наблюдения.
  const driftMin = Math.abs(tMine.getTime() - tClean.getTime()) / 60000;
  if (!(driftMin <= limit)) return { ok: false, reason: REASONS.TOO_FAR, driftMin };

  return { ok: true, reason: REASONS.OK, driftMin };
}

// Пара целиком: гейт плюс Δ и наценка. `pairId` выдаётся только принятой паре —
// у одиночного наблюдения пары нет, и помечать его чужим номером нельзя.
export function makePair({ mine, clean, maxDriftMin = MAX_DRIFT_MIN } = {}) {
  const gate = pairGate({ mine, clean, maxDriftMin });
  if (!gate.ok) {
    return {
      ok: false,
      reason: gate.reason,
      pairId: null,
      deltaMinor: null,
      markupPct: null,
      driftMin: gate.driftMin,
    };
  }

  const deltaMinor = mine.priceMinor - clean.priceMinor;
  return {
    ok: true,
    reason: REASONS.OK,
    pairId: newPairId(),
    deltaMinor,
    // Δ в копейках и наценка в десятых долях процента. Отрицательная наценка —
    // не ошибка: чистая цена может оказаться выше моей (§4.3 считает знак, не модуль).
    markupPct: roundTenths((deltaMinor / clean.priceMinor) * 100),
    driftMin: gate.driftMin,
  };
}
