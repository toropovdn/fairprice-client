// Service worker (background).
//
// Шаг 3: принимаем «мою» цену и зону со страницы и складываем их локально.
// Шаг 4: склейка пар и «чистая» цена (`pair.js`); в POC чистой цены нет, поэтому
// пара не образуется и конверт пишется как одиночное наблюдение (§4.1).
// Шаг 6: проводка «наблюдение → конверт → очередь» и отправка (`queue.js`).
//
// Наружу отсюда уходит только то, что собрал `buildEnvelope` по контракту §5, и
// только через очередь. Ни одно поле со страницы не попадает в конверт минуя
// конверт: адрес, город и координаты туда попасть не могут по построению
// (закрытый список полей проверяется тестом `envelope.test.js`).
//
// Дедупликация (решение от 29.11.2026): на товар не больше одной записи в час.
// Ключ (shop, sku, zkey, hour) собирается из тех же полей, что и на сервере.
// Локально он схлопывает ТОЛЬКО заходы одного человека на устройстве; на сервере
// тот же ключ, наоборот, группирует наблюдения разных людей — и именно поэтому
// один человек даёт один голос в час, а не двести.
//
// С 02.12.2026 (реш. 3.A и 6.a) ключ работает ещё и как «уже отправлено»: повтор в том
// же часу не уходит вовсе, а цена часа — та, что человек увидел первой. Так же считает
// и приёмник (у него уникальность по этому же ключу), то есть клиент и сервер совпадают.

import { createStore, browserArea, KEYS, STORAGE_PREFIX } from './lib/storage.js';
import { isCollecting, readStatus } from './lib/consent.js';
import { isoLocal, hourFromTs, observationKey } from './lib/time.js';
import { UNITS } from './lib/product.js';
import { isZkey, isGeohash } from './lib/zone.js';
import { ALARM_FLUSH, FLUSH_PERIOD_MIN, PLATFORM_MATCH_PATTERN } from './lib/config.js';
import { dayNumber, installHash } from './lib/identity.js';
import { detectDevice } from './lib/device.js';
import { knownPath, MAX_PROBE_PATHS, MAX_PROBE_PATH_LEN } from './lib/probe.js';
import { buildEnvelope } from './lib/envelope.js';
import { makePair } from './lib/pair.js';
import { createQueue } from './lib/queue.js';

export const MESSAGE_PRODUCTS = 'fp:products';
export const MESSAGE_STATE = 'fp:state';
// Замер имён запросов (реш. 2.a от 02.12.2026): имя незнакомого адреса от загрузчика и
// команда «Очистить» из попапа. Строки совпадают с MESSAGE_SEEN в content/loader.js.
export const MESSAGE_SEEN = 'fp:seen';
export const MESSAGE_SEEN_CLEAR = 'fp:seen:clear';

// Площадки из allow-list (docs/SPEC.md §7). Расширяется одновременно с манифестом.
export const SHOPS = Object.freeze(['lavka']);

// Потолок на пачку: защита от того, что со страницы прилетит бесконечный список.
// Потолок — не отказ: лишнее отбрасывается и считается в skipped (реш. 2a от
// 30.11.2026). Отвергать пачку целиком значило бы терять наблюдения из-за размера.
const MAX_BATCH = 500;

// Файлы, которые ставятся в открытую вкладку (реш. 1.b от 02.12.2026). Те же два, что
// объявлены в манифесте: мост — в главный мир, загрузчик — в изолированный. Порядок
// важен: мост копит перехваченное до сигнала «слушаю», а загрузчик этот сигнал шлёт.
const CONTENT_FILES = Object.freeze({
  bridge: 'src/content/bridge.js',
  loader: 'src/content/loader.js',
});

const SKU_RE = /^[A-Za-z0-9_-]{6,64}$/;
const FLAG_RE = /^[a-z0-9:_-]{1,64}$/i;
// Единица меры — только из закрытого списка (реш. 1b от 30.11.2026), того же,
// что применяет product.js на клиенте. Приёмник не доверяет странице: набор
// должен совпадать с обеих сторон, иначе запись отвергается.
const UNITS_SET = new Set(UNITS);

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

// Проверка товара по контракту (§3). Содержимое приходит со страницы чужого сайта,
// поэтому проверяем всё, а не только наличие полей.
function isProduct(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.sku !== 'string' || !SKU_RE.test(value.sku)) return false;
  if (!isPositiveInt(value.priceMinor)) return false;
  if (value.baseMinor !== null && !isPositiveInt(value.baseMinor)) return false;
  if (value.unit !== null && (typeof value.unit !== 'string' || !UNITS_SET.has(value.unit))) return false;
  if (value.amountValue !== null && typeof value.amountValue !== 'number') return false;
  if (!Array.isArray(value.flags) || value.flags.some((f) => typeof f !== 'string' || !FLAG_RE.test(f))) {
    return false;
  }
  return true;
}

function isZone(value) {
  if (!value || typeof value !== 'object') return false;
  if (!isZkey(value.zkey)) return false;
  if (value.gh5Coarse !== null && !isGeohash(value.gh5Coarse, 5)) {
    return false;
  }
  return true;
}

// Превращение наблюдения в конверт (§5). Функция чистая и экспортируется, потому
// что это единственное место, где видно, **что именно** уходит наружу: тест
// проверяет её без хранилища и без сети.
//
// Чистой цены в POC нет (§4.1), поэтому пара не образуется: гейт вызывается
// намеренно и его отказ ничему не мешает — конверт всё равно собирается, просто
// без `pair_id` и с пустыми `clean`/`catalog`/`mode` (реш. 5a от 30.11.2026).
// Записывать сюда пару, которой не было, значило бы соврать в данных.
export function envelopeFromObservation({ observation, installH = null, dayN = null, device = null } = {}) {
  if (!observation || typeof observation !== 'object') return null;
  const mine = {
    sku: observation.sku,
    zkey: observation.zkey,
    ts: observation.ts,
    priceMinor: observation.priceMinor,
    unit: observation.unit ?? null,
  };
  const pair = makePair({ mine, clean: null });
  return buildEnvelope({
    shop: observation.shop,
    sku: observation.sku,
    zone: observation.zkey ?? null,
    gh5Coarse: observation.gh5Coarse ?? null,
    prices: {
      mine: observation.priceMinor,
      base: observation.baseMinor ?? null,
      clean: null,
      catalog: null,
    },
    unit: observation.unit ?? null,
    amountValue: observation.amountValue ?? null,
    channel: 'web',
    ts: observation.ts,
    hour: observation.hour,
    installH,
    dayN,
    device,
    flags: Array.isArray(observation.flags) ? observation.flags : [],
    pairId: pair.ok ? pair.pairId : null,
    mode: null,
  });
}

export function createHandler({ store, log = () => {}, now = () => new Date(), queue = null }) {
  const allowed = new Set(SHOPS);

  // Сборка конвертов для пачки. Чистой цены в POC нет, поэтому каждый конверт —
  // одиночное наблюдение (§4.1).
  //
  // Возвращает null, если псевдоним установки получить не удалось: отправлять
  // конверт без `install_h` значит нарушить обещание «удаление по install_h» (§7).
  // Наблюдения при этом сохраняются локально — сбой отправки не должен стирать
  // сам факт того, что человек видел эту цену.
  async function collectEnvelopes({ products, shop: shopId, zone: z, ts: stamp, hour: bucket }) {
    let installH = null;
    let dayN = null;
    try {
      installH = await installHash(store);
      dayN = await dayNumber(store, now());
    } catch (error) {
      log('[fairprice] псевдоним установки не получен, конверты не собраны:', String(error));
      return null;
    }
    const device = detectDevice(globalThis.navigator?.userAgent ?? '');
    const list = [];
    for (const product of products) {
      const envelope = envelopeFromObservation({
        observation: {
          shop: shopId,
          sku: product.sku,
          zkey: z.zkey,
          gh5Coarse: z.gh5Coarse,
          hour: bucket,
          ts: stamp,
          priceMinor: product.priceMinor,
          baseMinor: product.baseMinor,
          unit: product.unit,
          amountValue: product.amountValue,
          flags: product.flags,
        },
        installH,
        dayN,
        device,
      });
      if (envelope) list.push(envelope);
    }
    return list;
  }

  // Счётчик живости (реш. 1.a от 02.12.2026). Число и два времени, ничего больше:
  // сколько цен прочитано за сегодня и когда это было в последний раз. Он существует
  // ради одного вопроса человека: «расширение вообще работает?». Без него поломка
  // источника (магазин переименовал адрес, поменял разметку) выглядит как «ничего не
  // происходит», и узнаём мы об этом случайно. Наружу счётчик не уходит.
  async function bumpReadStats(at, added) {
    const day = typeof at === 'string' ? at.slice(0, 10) : '';
    const prev = await store.get(KEYS.readStats, null);
    const same = prev && typeof prev === 'object' && prev.day === day;
    const count = (same && Number.isInteger(prev.count) ? prev.count : 0) + added;
    await store.set(KEYS.readStats, { day, count, at });
  }

  async function writeBatch(message) {
    const { shop, zone, products } = message;
    if (typeof shop !== 'string' || !allowed.has(shop)) return { ok: false, error: 'unknown_shop' };
    if (!isZone(zone)) return { ok: false, error: 'bad_zone' };
    if (!Array.isArray(products) || products.length === 0) return { ok: false, error: 'bad_payload' };
    const overflow = products.length > MAX_BATCH ? products.length - MAX_BATCH : 0;
    const incoming = overflow ? products.slice(0, MAX_BATCH) : products;

    // Гейт согласия: без согласия ничего не пишем и отвечаем одинаково — независимо
    // от того, годные товары в пачке или нет. Иначе после отзыва в хранилище снова
    // появились бы данные, а серверная задача revoke — нет.
    if (!(await isCollecting(store))) return { ok: false, error: 'no_consent' };

    // Одна битая позиция не имеет права унести всю пачку (реш. 2a от 30.11.2026):
    // битые отбрасываем и говорим об этом числами, остальное сохраняем. Разбор пачки
    // идёт ниже одной проходкой: он же отсеивает повтор прочитанного в этом часу.

    const ts = isoLocal(now());
    const hour = hourFromTs(ts);
    if (!hour) return { ok: false, error: 'bad_time' };

    // Повтор в этом же часу не отправляем (реш. 3.A и 6.a от 02.12.2026). Причина
    // измерена на живой проверке: при каждом переходе внутри приложения страница
    // показывала тот же список, и расширение отправляло те же товары ещё раз — за шесть
    // минут ушло 300 конвертов вместо 149, из них 151 дубликат. Приёмник дубликаты
    // отсекает, но слать их незачем. Заодно это делает запись часа «первой»: цена,
    // показанная первой, и есть цена часа — ровно так же считает приёмник (в решении
    // это названо: клиент и сервер становятся одинаковыми, 6.a).
    const bag = await store.get(KEYS.observations, null);
    const observations = bag && typeof bag === 'object' ? bag : {};

    // `fresh` — чего в этом часу ещё нет; карта, а не список, потому что одна и та же
    // позиция внутри одной пачки тоже не должна стать двумя наблюдениями.
    const fresh = new Map();
    let rejected = overflow;
    let repeats = 0;
    for (const product of incoming) {
      if (!isProduct(product)) {
        rejected += 1;
        continue;
      }
      const key = observationKey({ shop, sku: product.sku, zkey: zone.zkey, hour });
      // Ключ не собрался — это уже не «данные со страницы»: товар прошёл проверку
      // контракта, значит не по форме зона или час. Считаем отброшенным, а не молчим.
      if (!key) {
        rejected += 1;
        continue;
      }
      if (observations[key] || fresh.has(key)) {
        repeats += 1;
        continue;
      }
      fresh.set(key, product);
    }
    const skipped = rejected;
    // В лог — только числа. Содержимое отвергнутой позиции в лог не пишем: оно
    // пришло со страницы, а логи живут дольше и читаются другими.
    if (skipped) log('[fairprice] пропущено товаров в пачке:', skipped, 'из', products.length);
    if (repeats) log('[fairprice] повтор: товаров уже прочитано в этом часу:', repeats);
    if (!fresh.size) {
      // Нового нечего: ничего не пишем и не трогаем lastRead — тогда попап честно
      // показывает то же, что и до перехода, а не «только что обновившееся».
      return { ok: true, saved: 0, skipped, repeat: repeats };
    }
    const freshProducts = [...fresh.values()];

    // Конверты собираем до записи наблюдений: сборка может упасть (недопустимое
    // поле — это ошибка кода, а не данные со страницы), и тогда пачка не оставит
    // после себя половину работы. Псевдоним установки берётся здесь же: он обязан
    // существовать до первой отправки (§6), а первая отправка — вот эта.
    const envelopes = queue
      ? await collectEnvelopes({ products: freshProducts, shop, zone, ts, hour })
      : null;

    for (const [key, product] of fresh) {
      observations[key] = {
        shop,
        sku: product.sku,
        zkey: zone.zkey,
        gh5Coarse: zone.gh5Coarse,
        hour,
        ts,
        priceMinor: product.priceMinor,
        baseMinor: product.baseMinor,
        unit: product.unit,
        amountValue: product.amountValue,
        flags: product.flags,
      };
    }
    const keys = [...fresh.keys()];

    await store.set(KEYS.observations, observations);
    await store.set(KEYS.lastRead, {
      shop,
      zkey: zone.zkey,
      gh5Coarse: zone.gh5Coarse,
      hour,
      at: ts,
      count: keys.length,
      keys,
    });
    // Счётчик живости: он отвечает на вопрос «а расширение вообще работает?» без
    // чтения журналов — числом прочитанных за сегодня цен.
    await bumpReadStats(ts, keys.length);

    // Компенсирующая проверка: между isCollecting() и записью есть await, и если
    // ровно в этот момент пришёл отзыв, он уже сделал clearAll при state 'revoked'.
    // Тогда наши записи нарушили бы инвариант «после отзыва в хранилище только
    // согласие и задача revoke». Перечитываем согласие и при отзыве убираем их.
    if (!(await isCollecting(store))) {
      await store.remove(KEYS.observations);
      await store.remove(KEYS.lastRead);
      await store.remove(KEYS.readStats);
      await store.remove(KEYS.probePaths);
      // Отзыв, в отличие от отказа, обязан оставить в хранилище ровно две записи:
      // согласие и задачу удаления. Если он пришёл, пока мы собирали конверты,
      // соль и псевдоним установки уже стёрты `clearAll` — и вернуться не должны.
      // Отказ же, наоборот, соль сохраняет: иначе следующий отзыв не сможет удалить
      // серверные строки, потому что нового `install_h` сервер не знает (§6, §7).
      if ((await readStatus(store)) === 'revoked') {
        await store.remove(KEYS.salt);
        await store.remove(KEYS.installKey);
        await store.remove(KEYS.installH);
        await store.remove(KEYS.dayStart);
      }
      return { ok: false, error: 'no_consent' };
    }

    // Очередь и отправка (шаг 6). Отправляем сразу, не дожидаясь будильника:
    // service worker в MV3 доживает только до конца события, и отложенная отправка
    // могла бы не состояться вовсе. Ошибка сети пачку не отменяет: наблюдения уже
    // записаны, а конверты лежат в очереди до следующей попытки.
    let queued = 0;
    let sent = 0;
    if (queue && envelopes?.length) {
      try {
        await queue.enqueue(envelopes);
        queued = envelopes.length;
        const flushed = await queue.flush();
        sent = flushed.sent;
      } catch (error) {
        // Пачка уже сохранена; сбой отправки — это не сбой сохранения.
        log('[fairprice] отправка не удалась:', String(error));
      }
    }

    log('[fairprice] observations', shop, keys.length, 'skipped', skipped, 'repeat', repeats);
    const reply = { ok: true, saved: keys.length, skipped, repeat: repeats };
    // Поля про очередь появляются только тогда, когда очередь подключена: без неё
    // (тесты, ручной разбор) ответ остаётся прежним.
    if (queue) {
      reply.queued = queued;
      reply.sent = sent;
    }
    return reply;
  }

  // Замер имён запросов (реш. 2.a от 02.12.2026). Имя приходит от загрузчика страницы,
  // а страница — чужой код, поэтому проверяем его здесь так же, как любое поле от неё:
  // путь, не параметры, не тело. Замер идёт только при данном согласии — до согласия не
  // собирается ничего (PRIVACY.md), и это то же правило, что у наблюдений.
  async function noteSeenPath(path) {
    if (
      typeof path !== 'string'
      || !path.startsWith('/')
      || path.includes('?')
      || path.length > MAX_PROBE_PATH_LEN
    ) {
      return { ok: false, error: 'bad_path' };
    }
    // Известный адрес в замере смысла не имеет: он и так под перехватом. Загрузчик его уже
    // отсеивает, но своё правило background держит сам — он не доверяет странице.
    if (knownPath(path)) return { ok: true, saved: 0, known: true };
    if (!(await isCollecting(store))) return { ok: false, error: 'no_consent' };

    const stored = await store.get(KEYS.probePaths, null);
    const list = Array.isArray(stored) ? stored.filter((item) => typeof item === 'string') : [];
    if (list.includes(path)) return { ok: true, saved: 0 };
    // Потолок — не отказ и не молчание: `full` говорит, что список надо прочитать и
    // очистить, прежде чем он продолжит наполняться.
    if (list.length >= MAX_PROBE_PATHS) return { ok: true, saved: 0, full: true };
    list.push(path);
    await store.set(KEYS.probePaths, list);
    return { ok: true, saved: 1, count: list.length };
  }

  async function clearSeenPaths() {
    const stored = await store.get(KEYS.probePaths, null);
    const count = Array.isArray(stored) ? stored.length : 0;
    await store.remove(KEYS.probePaths);
    return { ok: true, cleared: count };
  }

  // Чтение для попапа: только своё, ничего не пишем. Без согласия данных нет.
  async function readState() {
    const lastRead = await store.get(KEYS.lastRead, null);
    const readStats = await store.get(KEYS.readStats, null);
    const bag = await store.get(KEYS.observations, null);
    const observations = bag && typeof bag === 'object' ? Object.values(bag) : [];
    const granted = await isCollecting(store);
    if (!granted) return { ok: true, consent: false, lastRead: null, readStats: null, probe: [], list: [] };

    // Замер имён (реш. 2.a): список нужен попапу целиком — его читает человек глазами.
    const probeStored = await store.get(KEYS.probePaths, null);
    const probe = Array.isArray(probeStored) ? probeStored.filter((item) => typeof item === 'string') : [];

    const keys = Array.isArray(lastRead?.keys) ? new Set(lastRead.keys) : null;
    const list = keys
      ? observations.filter((o) => o && typeof o.zkey === 'string' && keys.has(
        observationKey({ shop: o.shop, sku: o.sku, zkey: o.zkey, hour: o.hour }),
      ))
      : [];
    return { ok: true, consent: true, lastRead, readStats, probe, list };
  }

  return async function handle(message) {
    if (!message || typeof message !== 'object') return { ok: false, error: 'bad_message' };

    if (message.type === MESSAGE_STATE) {
      try {
        return await readState();
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    }

    if (message.type === MESSAGE_SEEN) {
      try {
        return await noteSeenPath(message.path);
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    }

    if (message.type === MESSAGE_SEEN_CLEAR) {
      try {
        return await clearSeenPaths();
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    }

    if (message.type !== MESSAGE_PRODUCTS) return { ok: false, error: 'unknown_message' };

    try {
      return await writeBatch(message);
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  };
}

// Подключение к браузеру. Очередь и будильник — часть шага 6; и то, и другое
// необязательно, чтобы тесты могли собрать обработчик без браузера целиком.
export function register(runtime, { store = createStore(browserArea()), log, queue = null, alarms = null, storage = null, scripting = null, tabs = null } = {}) {
  const logger = log ?? ((...args) => console.debug(...args));
  const handle = createHandler({ store, log: logger, queue });
  runtime.onMessage.addListener((message, _sender, sendResponse) => {
    handle(message).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
    return true; // ответ асинхронный
  });

  const flushQuietly = () => {
    if (!queue) return;
    queue.flush().catch((error) => logger('[fairprice] отправка по будильнику не удалась:', String(error)));
  };

  // Будильник ставим только если его нет: `alarms.create` с тем же именем заменяет
  // прежний будильник и сбрасывает отсчёт. Service worker просыпается на каждое
  // событие, и если бы мы переставляли будильник при каждом пробуждении, он мог бы
  // не сработать ни разу.
  const ensureAlarm = () => {
    if (!alarms || typeof alarms.create !== 'function') return;
    const existing = typeof alarms.get === 'function' ? alarms.get(ALARM_FLUSH) : null;
    Promise.resolve(existing)
      .then((alarm) => {
        if (!alarm) {
          alarms.create(ALARM_FLUSH, {
            periodInMinutes: FLUSH_PERIOD_MIN,
            delayInMinutes: FLUSH_PERIOD_MIN,
          });
        }
      })
      .catch((error) => logger('[fairprice] будильник не поставлен:', String(error)));
  };

  if (alarms && typeof alarms.onAlarm?.addListener === 'function') {
    alarms.onAlarm.addListener((alarm) => {
      if (!alarm || alarm.name === ALARM_FLUSH) flushQuietly();
    });
  }

  // Вставка в уже открытые вкладки площадки (реш. 1.b от 02.12.2026).
  //
  // Зачем это вообще: content-скрипты вставляет браузер только при загрузке документа,
  // поэтому вкладка, открытая раньше согласия, остаётся без них до F5. Живая проверка
  // 02.12.2026 ровно на это и наткнулась: в попапе «согласие: дано», «Товаров 0», и
  // человеку неоткуда узнать, что дело в старой вкладке, — а выглядит это как «расширение
  // не работает». Теперь после согласия расширение вставляет скрипты само.
  //
  // До согласия не вставляем: читать страницу незачем, пока разрешения нет. Это не
  // формальность — обещание в PRIVACY.md звучит как «до согласия не собирается ничего».
  //
  // Двойной вставки не боимся по построению: у обоих файлов есть отметка «уже поставлен»
  // (`window.__fpBridgeInstalled`, `globalThis.__fpLoaderInstalled`), и повторный запуск
  // выходит сразу. Без отметки вышло бы хуже, чем без вставки: второй загрузчик завёл бы
  // свои группы и отправил те же товары ещё раз, и в агрегате «одна установка» стала бы
  // «двумя» (сервер считает строки, а не установки).
  const injectOpenTabs = async () => {
    if (!scripting || typeof scripting.executeScript !== 'function') return { injected: 0, reason: 'no_scripting' };
    if (!tabs || typeof tabs.query !== 'function') return { injected: 0, reason: 'no_tabs' };
    if (!(await isCollecting(store))) return { injected: 0, reason: 'no_consent' };

    let list;
    try {
      list = await tabs.query({ url: PLATFORM_MATCH_PATTERN });
    } catch (error) {
      logger('[fairprice] список открытых вкладок не получен:', String(error));
      return { injected: 0, reason: 'query_failed' };
    }

    let injected = 0;
    for (const tab of Array.isArray(list) ? list : []) {
      // Вкладка без числового id — не наша забота (Chrome отдаёт такие для служебных
      // страниц). Пропускаем молча: ругаться тут не на что.
      if (!Number.isInteger(tab?.id)) continue;
      try {
        await scripting.executeScript({ target: { tabId: tab.id }, files: [CONTENT_FILES.bridge], world: 'MAIN' });
        await scripting.executeScript({ target: { tabId: tab.id }, files: [CONTENT_FILES.loader] });
        injected += 1;
      } catch (error) {
        // Сбой на одной вкладке не повод бросать остальные: у человека их может быть
        // несколько, и «вставилось где смогли» лучше, чем «не вставилось нигде».
        logger('[fairprice] вставка в открытую вкладку не удалась:', String(error));
      }
    }
    return { injected, reason: 'ok' };
  };

  // Отзыв согласия отправляем сразу, а не будильником (реш. 1.a от 18:43). Кнопка
  // «отозвать» живёт на странице настроек и кладёт задачу в очередь сама — service worker
  // об этом не знает, а будильник просыпается раз в 15 минут. Получалось, что человеку
  // обещано «данные удалены», а на сервере они лежали ещё четверть часа: обещание,
  // отложенное на 15 минут, — это не выполненное обещание. Поэтому здесь подписка на
  // изменение очереди: появилась задача удаления — отправляем немедленно. Событие
  // хранилища поднимает service worker, даже если он успел заснуть, поэтому кнопка
  // работает и в только что открытом браузере.
  if (storage && typeof storage.onChanged?.addListener === 'function') {
    const queueKey = `${STORAGE_PREFIX}${KEYS.queue}`;
    const consentKey = `${STORAGE_PREFIX}${KEYS.consent}`;
    storage.onChanged.addListener((changes, areaName) => {
      if (areaName && areaName !== 'local') return;

      // Согласие только что дано — вкладки, открытые раньше, о нём не знают: у них нет
      // наших скриптов. Ставим их туда сами (реш. 1.b от 02.12.2026). Смотрим именно
      // переход в «дано»: повторные записи согласия вставку не повторяют (она идемпотентна,
      // но лишний вызов на каждое изменение хранилища — это лишняя работа на ровном месте).
      const consent = changes ? changes[consentKey] : null;
      const wasGranted = consent?.oldValue?.state === 'granted';
      if (consent?.newValue?.state === 'granted' && !wasGranted) {
        injectOpenTabs().catch((error) => logger('[fairprice] вставка в открытые вкладки:', String(error)));
      }

      const change = changes ? changes[queueKey] : null;
      const tasks = change?.newValue;
      if (!Array.isArray(tasks)) return;
      if (!tasks.some((task) => task && task.type === 'revoke')) return;
      flushQuietly();
    });
  }
  // Онбординг (реш. 1.a от 02.12.2026). Согласие даётся только на странице настроек:
  // страница магазина его не спрашивает — и это сделано намеренно (расширение не
  // показывает плашку на чужом сайте). Но после установки человек оставался без
  // подсказки: «установил расширение и зашёл в лавку, никакого согласия не запросилось»
  // (владелец, 02.12.2026). Поэтому настройки открываются сами — и ТОЛЬКО при установке:
  // на обновлении вкладка поверх текущей работы была бы помехой, а не подсказкой.
  //
  // Одной причины `install` оказалось мало (найдено пробником на живом Chrome 02.12.2026):
  // Chrome, у которого расширение загружено распакованным (`--load-extension`, режим
  // разработчика — так владелец и проверяет, и так работает стенд §9.1), считает установкой
  // КАЖДЫЙ запуск браузера. Измерено: тот же профиль, все вкладки закрыты, второй запуск —
  // и вкладка настроек снова открылась через 371 мс. Поэтому второе условие — отметка в
  // своём хранилище: пригласили один раз и записали это. В сборке из магазина установка
  // одна, в режиме разработки теперь тоже одна — поведение одинаковое.
  //
  // Отметка снимается только вместе со всем остальным (отзыв согласия чистит все наши
  // ключи, `clearAll`): это не данные о человеке, а память о том, что мы уже показали дверь.
  const inviteOnce = async (reason) => {
    if (reason !== 'install') return;
    if (typeof runtime.openOptionsPage !== 'function') return;
    try {
      if (await store.get(KEYS.onboarded, false)) return;
      // Отметку ставим ДО открытия: если браузер закроется между вызовом и открытием,
      // второй вкладки на следующем запуске не будет. Дверь в попапе остаётся в любом случае.
      await store.set(KEYS.onboarded, true);
      const result = runtime.openOptionsPage();
      // В Chrome вызов возвращает промис; если страницу не открыть, ругаться в журнал,
      // но не считать это сбоем установки: будильник и очередь к нему не относятся.
      if (result && typeof result.catch === 'function') {
        result.catch((error) => logger('[fairprice] страница настроек не открылась:', String(error)));
      }
    } catch (error) {
      logger('[fairprice] страница настроек не открылась:', String(error));
    }
  };

  runtime.onStartup?.addListener(() => {
    ensureAlarm();
    flushQuietly();
  });
  runtime.onInstalled?.addListener((details) => {
    ensureAlarm();
    flushQuietly();
    inviteOnce(details?.reason);
  });
  ensureAlarm();

  return handle;
}

const api = globalThis.chrome ?? globalThis.browser;
if (api?.runtime) {
  const store = createStore(browserArea());
  const logger = (...args) => console.debug(...args);
  // fetch передаём обёрткой, а не ссылкой: вызов `fetch` без получателя в браузере
  // бросает «Illegal invocation».
  const queue = createQueue({ store, fetch: (...args) => globalThis.fetch(...args), log: logger });
  register(api.runtime, {
    store,
    log: logger,
    queue,
    alarms: api.alarms ?? null,
    storage: api.storage ?? null,
    // Вставка в уже открытые вкладки: `scripting` — сам вызов, `tabs` — поиск вкладок
    // площадки. Оба API необязательны: без них расширение работает как раньше, только
    // человеку придётся перезагрузить страницу лавки руками.
    scripting: api.scripting ?? null,
    tabs: api.tabs ?? null,
  });
}
