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
// Три вещи, которые здесь сделаны намеренно и о которых стоит знать (все три —
// следствие ревью 30.11.2026):
//
//   1. **Изменения очереди идут через замок `withLock`.** Хранилище браузера — не
//      транзакционная база: «прочитал — изменил — записал» из двух параллельных
//      вызовов теряет одну из записей. Замок покрывает именно эти короткие участки,
//      а не сетевой запрос.
//   2. **Запрос уходит вне замка, а очередь правится по свежему снимку.** Снимок,
//      прочитанный до POST, к моменту ответа уже устарел: за время запроса могли
//      добавиться новые конверты, а отзыв согласия — заменить очередь целиком.
//      Запись старого снимка вернула бы удалённое (воскресила бы конверты после
//      отзыва) и стёрла бы добавленное. Поэтому после ответа очередь перечитывается,
//      и из неё убираются ровно те задачи, которые ушли, по их ключам.
//   3. **Отправка не идёт к приёмнику с cookies** (`credentials: 'omit'`): приёмнику
//      незачем видеть сессию волонтёра. Там же `referrerPolicy: 'no-referrer'`.
//
// Чего замок не закрывает: если ответ «принято» пришёл, а запись очереди не успела
// (worker остановили, диск отвалился), пачка уйдёт второй раз. Это не лечится на
// клиенте — лечится на приёмнике: там уникальный индекс по
// `(shop, sku, zone, hour, install_h)` и вставка «если такого ещё нет» (шаг 5, SPEC §6).

import { BATCH_SIZE, MAX_BATCHES_PER_FLUSH, QUEUE_CAP, receiverUrl, retryDelayMin } from './config.js';
import { isCollecting } from './consent.js';
import { ENVELOPE_VERSION, isEnvelope } from './envelope.js';
import { KEYS } from './storage.js';
import { isoLocal } from './time.js';

export const TASK_TYPES = Object.freeze(['envelope', 'revoke']);

// Потолок одного HTTP-запроса. Без него «сервер не отвечает» превратилось бы в
// висящий fetch, а service worker в MV3 живёт до конца события: зависшая отправка
// остановила бы и запись наблюдений.
const REQUEST_TIMEOUT_MS = 10000;

// Коды, при которых повтор имеет смысл: 408 «не успел», 425 «слишком рано»,
// 429 «слишком часто» — всё это просьбы подождать, а не «конверт плохой»
// (замечание ревью 30.11.2026). Остальные 4xx — окончательный отказ.
const RETRYABLE_4XX = Object.freeze([408, 425, 429]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Номер задачи. Нужен, чтобы после сетевого запроса найти в перечитанной очереди
// ровно те задачи, которые ушли, — сравнение по ссылке здесь не работает, потому
// что хранилище отдаёт копии.
function newTaskId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Ключ задачи в очереди. У задач, созданных здесь, есть `id`; задачу удаления
// пишет `consent.js` (§7), и у неё `id` нет — тогда ключ собирается из её
// собственных полей. Двух одинаковых отзывов с одной и той же секундой быть не
// может, поэтому ключ остаётся различимым.
export function taskKey(task) {
  if (typeof task?.id === 'string' && task.id !== '') return task.id;
  return `${task?.type ?? ''}|${task?.install_h ?? ''}|${task?.at ?? ''}`;
}

function taskTime(task) {
  const ms = Date.parse(typeof task.nextAt === 'string' ? task.nextAt : '');
  return Number.isNaN(ms) ? 0 : ms;
}

function isDue(task, nowMs) {
  return taskTime(task) <= nowMs;
}

// Потолок очереди: выбрасываются самые старые **конверты**. Задача удаления и всё
// неизвестное остаётся — резать по живому можно только наблюдения, которых у
// человека за сутки бывает сотни.
export function applyCap(tasks, cap) {
  const envelopes = tasks.filter((task) => task.type === 'envelope');
  const excess = envelopes.length - cap;
  if (excess <= 0) return { kept: tasks, dropped: 0 };
  // Выбрасываем первые `excess` конвертов по порядку, а не по ключу: у задач,
  // которые пишет не эта очередь, `id` может отсутствовать, и два таких конверта
  // получили бы один ключ — тогда «по ключу» выбросило бы лишнее.
  let seen = 0;
  const kept = tasks.filter((task) => {
    if (task.type !== 'envelope') return true;
    seen += 1;
    return seen > excess;
  });
  return { kept, dropped: excess };
}

// Порядок обработки: удаление — первым (реш. 7a). Порядок хранения при этом не
// меняется: очередь остаётся той же, что была записана, и по ней видно историю.
function splitByKind(tasks) {
  return {
    revokes: tasks.filter((task) => task.type === 'revoke'),
    envelopes: tasks.filter((task) => task.type === 'envelope'),
  };
}

export function createQueue({
  store,
  fetch,
  now = () => new Date(),
  log = () => {},
  cap = QUEUE_CAP,
  batchSize = BATCH_SIZE,
  maxBatches = MAX_BATCHES_PER_FLUSH,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (!store || typeof store.get !== 'function') throw new TypeError('queue: нужен store');
  if (typeof fetch !== 'function') throw new TypeError('queue: нужен fetch');

  let inFlight = null;
  let gate = Promise.resolve();

  // Замок на короткие изменения хранилища. Запросы к приёмнику идут вне замка:
  // держать замок десять секунд на время HTTP означало бы задерживать запись
  // наблюдений, а от гонки это не спасает — спасает перечитывание (см. ниже).
  function withLock(job) {
    const run = gate.then(job, job);
    gate = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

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
  // «повторять бессмысленно»: 400 означает, что конверт не примут и на второй раз,
  // а 408/425/429 — что просят подождать.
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
    const permanent = status >= 400 && status < 500 && !RETRYABLE_4XX.includes(status);
    return { ok: false, permanent, status };
  }

  // Кладём конверты в очередь. Конверт, который не прошёл `isEnvelope`, — это
  // ошибка вызывающего, а не «данные со страницы»: молча копить непонятное в
  // очереди нельзя, иначе приёмник отвергнет всю пачку целиком.
  //
  // Согласие проверяется **после** записи, а не до неё: между проверкой и записью
  // есть await, и если ровно в этот момент пришёл отзыв (он делает `clearAll`), наши
  // конверты воскресили бы очередь. Поэтому пишем, перечитываем согласие и, если
  // отзыва, убираем ровно то, что добавили (замечание ревью 30.11.2026).
  async function runEnqueue(envelopes) {
    const items = Array.isArray(envelopes) ? envelopes : [envelopes];
    if (!items.length) return { queued: 0, dropped: 0 };
    for (const envelope of items) {
      if (!isEnvelope(envelope)) {
        throw new TypeError('queue: в очередь попадает только конверт по контракту §5');
      }
    }

    const mine = items.map((envelope) => ({
      id: newTaskId(),
      type: 'envelope',
      envelope,
      tries: 0,
      nextAt: null,
    }));

    const { tasks } = await readQueue();
    const { kept, dropped } = applyCap([...tasks, ...mine], cap);
    await writeQueue(kept);
    if (dropped) {
      const total = await store.get(KEYS.dropped, 0);
      await store.set(KEYS.dropped, (Number.isInteger(total) ? total : 0) + dropped);
    }

    if (!(await isCollecting(store))) {
      // Отзыв пришёл во время записи: снимаем то, что успели положить сами, — и
      // ровно это, а не всю очередь (там уже лежит задача удаления, её трогать
      // нельзя, это дело consent.js).
      const lost = new Set(mine.map(taskKey));
      const { tasks: fresh } = await readQueue();
      await writeQueue(fresh.filter((task) => !lost.has(taskKey(task))));
      return { queued: 0, dropped: 0, refused: 'no_consent' };
    }

    return { queued: items.length, dropped };
  }

  function enqueue(envelopes) {
    return withLock(() => runEnqueue(envelopes));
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
    const { revokes, envelopes } = splitByKind(tasks);

    // Что сделать с очередью после сетевых запросов. Ключи, а не ссылки: к моменту
    // ответа очередь перечитывается заново.
    const remove = new Set();
    const postpone = new Set();
    let sent = 0;
    let rejected = 0;
    let failed = 0;
    let held = 0;
    let revoke = 'none';

    for (const task of revokes) {
      if (!isDue(task, nowMs)) {
        if (revoke === 'none') revoke = 'due_later';
        continue;
      }
      // Соли не было вовсе (отзыв до первой отправки) — на сервере нет ни одной
      // строки этого устройства, и отправлять нечего. Задачу снимаем локально.
      if (typeof task.install_h !== 'string' || task.install_h === '') {
        remove.add(taskKey(task));
        revoke = 'local';
        continue;
      }
      const result = await post('revoke', { install_h: task.install_h, at: task.at ?? null });
      if (result.ok) {
        remove.add(taskKey(task));
        revoke = 'sent';
        continue;
      }
      // Отличие от конвертов: неудачное удаление не выбрасывается никогда, даже
      // если приёмник ответил 400. Это обещание стереть данные, а не наблюдение;
      // задача одна, места в очереди она не занимает.
      postpone.add(taskKey(task));
      revoke = 'failed';
    }

    // Гейт согласия. Конверт без согласия не уходит никогда — даже если он уже
    // лежит в очереди: обещание «без согласия данные не собираются и не уходят»
    // держится не тем, что очередь пуста, а тем, что здесь стоит проверка.
    // Снимать задачи отсюда нельзя: это дело согласия (`consent.js`).
    if (envelopes.length) {
      if (await isCollecting(store)) {
        // Пачка за пачкой, а не одна за вызов (реш. 2.b от 02.12.2026). Замер живой
        // проверки: в попапе 149 товаров, на приёмнике 50 — остальные ждали следующего
        // триггера. Человек видит в этом потерю, а не расписание. Потолок на размер
        // запроса не меняется (`batchSize`), меняется только сколько раз за пробуждение
        // мы его отправляем (`maxBatches`).
        const due = envelopes.filter((task) => isDue(task, nowMs));
        for (let round = 0; round < maxBatches; round += 1) {
          const batch = due.slice(round * batchSize, (round + 1) * batchSize);
          if (!batch.length) break;
          const result = await post('envelopes', {
            v: ENVELOPE_VERSION,
            envelopes: batch.map((task) => task.envelope),
          });
          if (result.ok) {
            for (const task of batch) remove.add(taskKey(task));
            sent += batch.length;
            continue;
          }
          // Дальше отправлять нечего: сеть легла (или приёмник отказал) — это одна
          // причина на все пачки, и повторять её пять раз подряд смысла нет.
          if (result.permanent) {
            // Приёмник отверг сам конверт: повторять бессмысленно, и оставлять
            // такое в очереди значит копить то, что не примут никогда.
            for (const task of batch) remove.add(taskKey(task));
            rejected += batch.length;
            log('[fairprice] приёмник отверг пачку:', result.status);
          } else {
            for (const task of batch) postpone.add(taskKey(task));
            failed += batch.length;
          }
          break;
        }
      } else {
        // Согласия нет — конверты не уходят и остаются на месте.
        held = envelopes.length;
      }
    }

    let pending = 0;
    await withLock(async () => {
      // Перечитываем очередь: за время запроса в неё могли добавиться конверты, а
      // отзыв согласия — заменить её целиком. Пишем не свой старый снимок, а
      // результат применения к свежему.
      const { tasks: fresh } = await readQueue();
      const rest = fresh.filter((task) => !remove.has(taskKey(task)));
      const stamps = now();
      for (const task of rest) {
        const key = taskKey(task);
        if (!postpone.has(key)) continue;
        const tries = (Number.isInteger(task.tries) ? task.tries : 0) + 1;
        task.tries = tries;
        task.nextAt = isoLocal(new Date(stamps.getTime() + retryDelayMin(tries) * 60000));
      }
      await writeQueue(rest);
      pending = rest.length;
    });

    const dropped = await store.get(KEYS.dropped, 0);
    log('[fairprice] отправка:', 'sent', sent, 'rejected', rejected, 'failed', failed, 'revoke', revoke);
    return {
      ok: true,
      sent,
      rejected,
      failed,
      revoke,
      held,
      pending,
      dropped: Number.isInteger(dropped) ? dropped : 0,
      garbage,
    };
  }

  // Замок: пока одна отправка идёт, вторая ждёт её результата, а не начинает свою.
  // Иначе два будильника подряд отправили бы одну пачку дважды.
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
