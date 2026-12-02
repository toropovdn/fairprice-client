// Мостовой скрипт: перехват запросов страницы в ГЛАВНОМ мире (шаг 3, решение 1a).
//
// Зачем он в главном мире: content script живёт в изолированном мире и запросов
// страницы не видит. Объявлен в манифесте с world: "MAIN" и run_at: document_start,
// поэтому успевает обернуть fetch до того, как приложение им воспользуется.
//
// ЧТО ОН ИМЕЕТ ПРАВО ПЕРЕСЫЛАТЬ (и ничего больше):
//   • тело ОТВЕТА на три известных адреса — там товары, цены и depotId;
//   • из ЗАПРОСА — только position.location ([долгота, широта]), два числа.
// Тело запроса целиком НЕ пересылается никогда: в нём лежит адрес доставки.
// Это не перестраховка: см. SPEC §2.1.
//
// Скрипт классический (content_scripts не поддерживают ES-модули), поэтому
// список адресов продублирован с src/adapters/lavka.js — менять оба места сразу.
//
// Ничего не логируем: console в главном мире видит и страница.

(() => {
  'use strict';

  if (window.__fpBridgeInstalled) return;
  window.__fpBridgeInstalled = true;

  const MAX_BODY = 2 * 1024 * 1024;
  const MARK = 'fp:capture';
  // Сигнал «изолированный мир слушает». Приходит от loader.js тем же postMessage,
  // как только он подписался на сообщения.
  const READY = 'fp:listening';
  // Сколько сообщений держим до этого сигнала. Три маршрута и переходы — это единицы;
  // пятьдесят — запас, а не рабочий режим, и потолок нужен только чтобы очередь не росла
  // бесконечно, если слушателя не будет вовсе (чужой магазин без адаптера).
  const MAX_PENDING = 50;

  // ── Очередь до первого слушателя ──────────────────────────────────────────
  // Этот скрипт стартует на document_start, а content script площадки (loader.js) —
  // на document_idle, то есть заметно позже. Всё, что мы переслали в этот промежуток,
  // раньше пропадало молча: ни ошибки, ни счётчика (замер 01.12.2026: мгновенные
  // ответы — расширение записало 3 товара из 5). Поэтому до сигнала «слушаю»
  // сообщения лежат в небольшой очереди и уходят пачкой, а после сигнала — сразу.
  let ready = false;
  const pending = [];
  let dropped = 0;

  function deliver(message) {
    try {
      window.postMessage(message, location.origin);
    } catch {
      /* молча: сбой пересылки не должен ломать страницу */
    }
  }

  function send(message) {
    if (ready) {
      deliver(message);
      return;
    }
    if (pending.length >= MAX_PENDING) {
      // Выбрасываем самое старое: страница шлёт волнами, и свежие цены важнее давних.
      pending.shift();
      dropped += 1;
      // Счётчик — странице, а не в консоль: console в главном мире видит и площадка,
      // а проверка стенда читает именно это значение.
      window.__fpDropped = dropped;
    }
    pending.push(message);
  }

  // Слушаем ровно один сигнал. Чужие сообщения игнорируем: страница тоже говорит
  // через postMessage, и принимать её слова за команду нельзя.
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin && event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.__fp !== READY || ready) return;
    ready = true;
    // Слушатель уже подписан (он и прислал сигнал): отдаём накопленное по порядку.
    for (const message of pending.splice(0)) deliver(message);
  });

  // Адреса площадки. Тот же список — в src/adapters/lavka.js (CAPTURED).
  const ROUTES = [
    { kind: 'product', re: /^\/api\/v1\/providers\/v1\/product$/ },
    { kind: 'service-info', re: /^\/api\/v1\/providers\/v2\/service-info$/ },
    { kind: 'upsale', re: /^\/api\/v1\/providers\/v2\/upsale\/product-card$/ },
  ];

  function routeOf(url) {
    let parsed;
    try {
      parsed = new URL(String(url), location.href);
    } catch {
      return null;
    }
    // Свой хост обязателен. Путь сам по себе ничего не значит: такой же путь бывает у
    // чужого адреса, и тогда мы прочитали бы тело чужого ответа — а обещание говорит про
    // три адреса площадки, не про «любой запрос с таким путём».
    if (parsed.host !== location.host) return null;
    for (const route of ROUTES) {
      if (route.re.test(parsed.pathname)) return route.kind;
    }
    return null;
  }

  // ── Замер имён запросов (реш. 2.a от 02.12.2026) ──────────────────────────
  // Ради этого мост и стоит в главном мире: content script запросов страницы не видит.
  // Пересылаем ОДНО имя пути — без строки параметров, без тела и без заголовков: в
  // параметрах запроса площадки лежит адрес доставки (§2.1), и он не уходит ни целиком,
  // ни кусками. Список ведёт загрузчик (он вычитает три известных адреса), а здесь только
  // «одно имя — одно сообщение на документ»: иначе список рос бы от числа кликов, а не от
  // числа разных запросов. Чужой хост не называется даже именем.
  const MARK_SEEN = 'fp:seen';
  const seenPaths = new Set();

  function notePath(url) {
    try {
      const parsed = new URL(String(url), location.href);
      if (parsed.host !== location.host) return;
      const path = parsed.pathname;
      if (!path || path === '/' || seenPaths.has(path)) return;
      seenPaths.add(path);
      send({ __fp: MARK_SEEN, kind: 'seen', path });
    } catch {
      /* не адрес — называть нечего */
    }
  }

  // Из запроса достаём ТОЛЬКО координаты: [долгота, широта]. Всё остальное
  // содержимое запроса остаётся странице.
  function extractPosition(url, bodyText) {
    try {
      const parsed = new URL(String(url), location.href);
      const lon = parsed.searchParams.get('position[location][0]');
      const lat = parsed.searchParams.get('position[location][1]');
      if (lon !== null && lat !== null) {
        const pair = [Number(lon), Number(lat)];
        if (pair.every(Number.isFinite)) return pair;
      }
    } catch {
      /* ниже попробуем тело */
    }

    if (typeof bodyText === 'string' && bodyText) {
      try {
        const body = JSON.parse(bodyText);
        const location = body?.position?.location;
        if (Array.isArray(location) && location.length >= 2) {
          const pair = [location[0], location[1]];
          if (pair.every((n) => typeof n === 'number' && Number.isFinite(n))) return pair;
        }
      } catch {
        /* тело не JSON — значит и координат там нет */
      }
    }
    return null;
  }

  function post(kind, position, text) {
    if (typeof text !== 'string' || !text || text.length > MAX_BODY) return;
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return;
    }
    if (!body || typeof body !== 'object') return;
    send({ __fp: MARK, kind, position, body });
  }

  // ── fetch ──────────────────────────────────────────────────────────────────
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function fairpriceFetch(input, init) {
      let url = '';
      try {
        url = typeof input === 'string' ? input : (input && input.url) || '';
      } catch {
        url = '';
      }
      const kind = url ? routeOf(url) : null;
      // Замер до перехвата: имя нужно знать и для тех запросов, которые мы не читаем.
      if (url) notePath(url);
      const bodyText = init && typeof init.body === 'string' ? init.body : null;
      const position = kind ? extractPosition(url, bodyText) : null;

      const promise = nativeFetch.apply(this, arguments);
      if (!kind) return promise;

      // Клонируем ДО того, как тело прочитает приложение.
      return promise.then((response) => {
        try {
          const clone = response.clone();
          clone.text().then((text) => post(kind, position, text), () => {});
        } catch {
          /* тело уже занято — не наша проблема */
        }
        return response;
      });
    };
  }

  // ── XMLHttpRequest ─────────────────────────────────────────────────────────
  const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (proto && typeof proto.open === 'function' && typeof proto.send === 'function') {
    const nativeOpen = proto.open;
    const nativeSend = proto.send;

    proto.open = function fairpriceOpen(method, url) {
      try {
        this.__fpUrl = String(url);
      } catch {
        /* необязательная закладка */
      }
      return nativeOpen.apply(this, arguments);
    };

    proto.send = function fairpriceSend(body) {
      let kind = null;
      let position = null;
      try {
        kind = routeOf(this.__fpUrl);
        if (kind) {
          position = extractPosition(this.__fpUrl, typeof body === 'string' ? body : null);
        }
      } catch {
        kind = null;
      }
      // Замер имён — и для тех запросов, которые мы не читаем (см. notePath).
      try {
        notePath(this.__fpUrl);
      } catch {
        /* необязательный замер не должен ломать отправку */
      }

      if (kind) {
        this.addEventListener('load', () => {
          let text = null;
          try {
            const type = this.responseType;
            if (!type || type === 'text') text = this.responseText;
            else if (type === 'json' && this.response) text = JSON.stringify(this.response);
          } catch {
            text = null;
          }
          post(kind, position, text);
        });
      }
      return nativeSend.apply(this, arguments);
    };
  }

  // ── Переходы внутри приложения ────────────────────────────────────────────
  // На SPA-переходе серверного состояния в DOM не появляется, поэтому сообщаем
  // изолированному миру, что адрес сменился: он перечитает то, что сможет.
  function announceNavigation() {
    send({ __fp: MARK, kind: 'nav', position: null, body: null });
  }

  for (const name of ['pushState', 'replaceState']) {
    const native = history[name];
    if (typeof native === 'function') {
      history[name] = function fairpriceHistory() {
        const result = native.apply(this, arguments);
        announceNavigation();
        return result;
      };
    }
  }
  window.addEventListener('popstate', announceNavigation);
})();
