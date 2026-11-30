// Очередь отправки: батчи, офлайн-ретраи, приоритет удаления (шаг 6).
//
// Это единственное место, откуда данные уходят с устройства. Модуль не знает про
// браузер: хранилище, `fetch`, часы и лог приходят параметрами, поэтому критерий
// шага 6 — «сервер выключен на час, ничего не потеряно» (§8) — проверяется в
// `node --test` на фейковом `fetch`, без сети и без настоящего времени.
//
// Решения 30.11.2026: батч ≤ 50; расписание 1м/5м/15м/1ч/6ч; после исчерпания
// расписания запись не выбрасывается, а ждёт первой удачной отправки; потолок
// очереди 1000 конвертов, старые уходят в `dropped`; задача `revoke` всегда идёт
// первой и не выбрасывается никогда.
//
// Две вещи, которые здесь сделаны намеренно и о которых стоит знать:
//   1. отправка не идёт к приёмнику с cookies: `credentials: 'omit'`. Приёмнику
//      незачем видеть сессию волонтёра, а нам — получать в свои логи что-то, кроме
//      конверта. Свой host_permissions браузер и так разрешает явно;
//   2. одновременный flush не запускается дважды (замок `inFlight`). Двойная
//      отправка одной пачки — это не «лишний трафик», а удвоенный голос в агрегате:
//      сервер считает по конвертам, и заметить дубль ему нечем.

import { BATCH_SIZE, QUEUE_CAP, receiverUrl, retryDelayMin } from './config.js';
import { isCollecting } from './consent.js';
import { ENVELOPE_VERSION, isEnvelope } from './envelope.js';
import { KEYS } from './storage.js';
import { isoLocal } from './time.js';

export const TASK_TYPES = Object.freeze(['envelope', 'revoke']);

// Потолок одного HTTP-запроса. Без него «сервер не отвечает» превратилось бы в
// висящий fetch, а service worker в MV3 живёт до конца события: зависшая отправка
// остановила бы и запись наблюдений.
const REQUEST_TIMEOUT_MS = 10000;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function taskTime(task) {
  const ms = Date.parse(typeof task.nextAt === 'string' ? task.nextAt : '');
  return Number.isNaN(ms) ? 0 : ms;
}

function isDue(task, nowMs) {
  return taskTime(task) <= nowMs;
}

function withRetry(task, nowMs) {
  const tries = (Number.isInteger(task.tries) ? task.tries : 0) + 1;
  task.tries = tries;
  task.nextAt = isoLocal(new Date(nowMs + retryDelayMin(tries) * 60000));
  return tries;
}

// Порядок обработки: удаление — первым (реш. 7a). Порядок хранения при этом не
// меняется: очередь остаётся той же, что была записана, и по ней видно историю.
function splitByKind(tasks) {
  return {
    revokes: tasks.filter((task) => task.type === 'revoke'),
    envelopes: tasks.filter((task) => task.type === 'envelope'),
  };
}

// Потолок очереди: выбрасываются самые старые **конверты**. Задача удаления и всё
// неизвестное остаётся — резать по живому можно только наблюдения, которых у
// человека за сутки бывает сотни.
export function applyCap(tasks, cap) {
  const envelopes = tasks.filter((task) => task.type === 'envelope');
  const excess = envelopes.length - cap;
  if (excess <= 0) return { kept: tasks, dropped: 0 };
  const doomed = new Set(envelopes.slice(0, excess));
  return { kept: tasks.filter((task) => !doomed.has(task)), dropped: excess };
}

export function createQueue({
  store,
  fetch,
  now = () => new Date(),
  log = () => {},
  cap = QUEUE_CAP,
  batchSize = BATCH_SIZE,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (!store || typeof store.get !== 'function') throw new TypeError('queue: нужен store');
  if (typeof fetch !== 'function') throw new TypeError('queue: нужен fetch');

  let inFlight = null;

  // Читаем очередь. Записи, которые не объекты (мусор в хранилище), отбрасываем и
  // **считаем**: молча удалять непонятное нельзя, но и держать в очереди строку или
  // null нельзя — на нём сломается разбор задач. Число мусора возвращается наверх и
  // попадает в отчёт, чтобы потеря не была беззвучной.
  async function readQueue() {
    const raw = await store.get(KEYS.queue, []);
    if (!Array.isArray(raw)) {
      return { tasks: [], garbage: raw === undefined || raw === null ? 0 : 1 };
    }
    const tasks = raw.filter(isRecord);
    return { tasks, garbage: raw.length - tasks.length };
  }

  async function writeQueue(tasks) {
    if (tasks.length) await store.set(KEYS.queue, tasks);
    else await store.remove(KEYS.queue);
  }

  function timeoutSignal() {
    const timeout = globalThis.AbortSignal?.timeout;
    return typeof timeout === 'function' ? timeout(timeoutMs) : undefined;
  }

  // Один запрос к приёмнику. Возвращает не только «получилось/нет», но и признак
  // «повторять бессмысленно»: 4xx (кроме 429) означает, что конверт не примут и
  // на второй раз, — держать его в очереди значит копить мусор и жечь батарею.
  async function post(name, payload) {
    let response = null;
    try {
      response = await fetch(receiverUrl(name), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: timeoutSignal(),
      });
    } catch (error) {
      return { ok: false, permanent: false, status: null, error: String(error) };
    }
    if (response && response.ok) return { ok: true, permanent: false, status: response.status ?? 0 };
    const status = Number.isInteger(response?.status) ? response.status : 0;
    return { ok: false, permanent: status >= 400 && status < 500 && status !== 429, status };
  }

  // Кладём конверты в очередь. Конверт, который не прошёл `isEnvelope`, — это
  // ошибка вызывающего, а не «данные со страницы»: молча копить непонятное в
  // очереди нельзя, иначе приёмник отвергнет всю пачку целиком.
  async function enqueue(envelopes) {
    const items = Array.isArray(envelopes) ? envelopes : [envelopes];
    if (!items.length) return { queued: 0, dropped: 0 };
    for (const envelope of items) {
      if (!isEnvelope(envelope)) {
        throw new TypeError('queue: в очередь попадает только конверт по контракту §5');
      }
    }
    const { tasks } = await readQueue();
    for (const envelope of items) tasks.push({ type: 'envelope', envelope, tries: 0, nextAt: null });

    const { kept, dropped } = applyCap(tasks, cap);
    await writeQueue(kept);
    if (dropped) {
      const total = await store.get(KEYS.dropped, 0);
      await store.set(KEYS.dropped, (Number.isInteger(total) ? total : 0) + dropped);
    }
    return { queued: items.length, dropped };
  }

  // Разбор ответа на задачу удаления. Ответ приёмника на revoke нам не нужен:
  // важно только, принял он задачу или нет.
  async function sendRevoke(task) {
    // Соли не было вовсе (отзыв до первой отправки) — на сервере нет ни одной
    // строки этого устройства, и отправлять нечего. Задачу снимаем локально.
    if (typeof task.install_h !== 'string' || task.install_h === '') {
      return { state: 'local' };
    }
    const result = await post('revoke', { install_h: task.install_h, at: task.at ?? null });
    if (result.ok) return { state: 'sent' };
    // Отличие от конвертов: неудачное удаление не выбрасывается никогда, даже
    // если сервер ответил 400. Это обещание стереть данные, а не наблюдение;
    // задача одна, места в очереди она не занимает.
    return { state: 'failed', result };
  }

  async function runFlush() {
    const { tasks, garbage } = await readQueue();
    if (!tasks.length && !garbage) {
      const dropped = await store.get(KEYS.dropped, 0);
      return {
        ok: true,
        sent: 0,
        rejected: 0,
        failed: 0,
        revoke: 'none',
        held: 0,
        pending: 0,
        dropped: Number.isInteger(dropped) ? dropped : 0,
        garbage: 0,
      };
    }

    const nowDate = now();
    const nowMs = nowDate.getTime();
    const remaining = tasks.slice();
    // Записываем очередь обратно только если она изменилась: лишняя запись в
    // storage.local — это лишний цикл записи на диск у телефона (Firefox Android).
    // Мусор в хранилище — тоже изменение: его вычищает эта же запись.
    let dirty = garbage > 0;
    const drop = (task) => {
      const index = remaining.indexOf(task);
      if (index >= 0) {
        remaining.splice(index, 1);
        dirty = true;
      }
    };
    const postpone = (task) => {
      withRetry(task, nowMs);
      dirty = true;
    };

    const { revokes, envelopes } = splitByKind(tasks);
    let sent = 0;
    let rejected = 0;
    let failed = 0;
    let held = 0;
    let revoke = 'none';

    for (const task of revokes) {
      if (!isDue(task, nowMs)) {
        revoke = revoke === 'none' ? 'due_later' : revoke;
        continue;
      }
      const outcome = await sendRevoke(task);
      revoke = outcome.state;
      if (outcome.state === 'sent' || outcome.state === 'local') drop(task);
      else postpone(task);
    }

    // Гейт согласия. Конверт без согласия не уходит никогда — даже если он уже
    // лежит в очереди: обещание «без согласия данные не собираются и не уходят»
    // держится не тем, что очередь пуста, а тем, что здесь стоит проверка.
    // Снимать задачи отсюда нельзя: это дело согласия (`consent.js`), иначе после
    // отзыва в очереди не осталось бы того, что должно остаться.
    if (envelopes.length) {
      if (!(await isCollecting(store))) {
        // Согласия нет — конверты не уходят и остаются на месте: снимать их
        // отсюда нельзя, это дело согласия (`consent.js`).
        held = envelopes.length;
      } else {
        const due = envelopes.filter((task) => isDue(task, nowMs));
        const batch = due.slice(0, batchSize);
        if (batch.length) {
          const result = await post('envelopes', {
            v: ENVELOPE_VERSION,
            envelopes: batch.map((task) => task.envelope),
          });
          if (result.ok) {
            for (const task of batch) drop(task);
            sent = batch.length;
          } else if (result.permanent) {
            // Приёмник отверг сам конверт (400): повторять бессмысленно, и
            // оставлять такое в очереди значит копить то, что не примут никогда.
            for (const task of batch) drop(task);
            rejected = batch.length;
            log('[fairprice] приёмник отверг пачку:', result.status);
          } else {
            for (const task of batch) postpone(task);
            failed = batch.length;
          }
        }
      }
    }

    if (dirty) await writeQueue(remaining);

    const dropped = await store.get(KEYS.dropped, 0);
    log('[fairprice] отправка:', 'sent', sent, 'rejected', rejected, 'failed', failed, 'revoke', revoke);
    return {
      ok: true,
      sent,
      rejected,
      failed,
      revoke,
      held,
      pending: remaining.length,
      dropped: Number.isInteger(dropped) ? dropped : 0,
      garbage,
    };
  }

  // Замок: пока одна отправка идёт, вторая ждёт её результата, а не начинает
  // свою. Иначе два будильника подряд отправили бы одну пачку дважды.
  function flush() {
    if (inFlight) return inFlight;
    inFlight = runFlush().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function pending() {
    const { tasks, garbage } = await readQueue();
    const { revokes, envelopes } = splitByKind(tasks);
    const dropped = await store.get(KEYS.dropped, 0);
    return {
      total: tasks.length,
      envelopes: envelopes.length,
      revokes: revokes.length,
      unknown: tasks.length - envelopes.length - revokes.length,
      dropped: Number.isInteger(dropped) ? dropped : 0,
      garbage,
    };
  }

  return { enqueue, flush, pending };
}
