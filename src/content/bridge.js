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
    try {
      window.postMessage({ __fp: MARK, kind, position, body }, location.origin);
    } catch {
      /* молча: сбой пересылки не должен ломать страницу */
    }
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
    try {
      window.postMessage({ __fp: MARK, kind: 'nav', position: null, body: null }, location.origin);
    } catch {
      /* молча */
    }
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
