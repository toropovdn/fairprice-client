// Content script площадки — изолированный мир (шаг 3).
//
// Задачи: найти адаптер по allow-list, собрать «мою» цену и зону из двух
// источников (§2.1 SPEC) и отдать их в background. Сам ничего не хранит и никуда
// не ходит по сети: единственный канал — runtime.sendMessage.
//
// Источник 1: серверное состояние страницы (список категории) — читает адаптер.
// Источник 2: перехваченные запросы (карточка товара) — присылает bridge.js
//             в главном мире через window.postMessage.
//
// Раскладка товаров по зонам — в ./lib/groups.js (там же объяснение, почему
// группы ведутся по zkey, а не одной кучей).
//
// Классический скрипт: content_scripts не поддерживают ES-модули, поэтому
// адаптер и groups.js подгружаются динамическим import() из
// web_accessible_resources.

(async () => {
  const api = globalThis.browser ?? globalThis.chrome;

  // Отметка «загрузчик в этом документе уже стоит». Нужна с 02.12.2026 (реш. 1.b):
  // теперь загрузчик вставляет не только браузер при загрузке страницы, но и само
  // расширение — в уже открытые вкладки, сразу после согласия. Без отметки второй
  // экземпляр завёл бы свои группы и отправил те же товары ещё раз, а сервер считает
  // строки: «одна установка» в агрегате превратилась бы в «две» — то есть наблюдение
  // одного человека выглядело бы как два разных покупателя. Проверяется тестом,
  // который запускает файл дважды в одном контексте.
  if (globalThis.__fpLoaderInstalled) return;
  globalThis.__fpLoaderInstalled = true;

  // Во фреймах не работаем: цены там нет, а лишние чтения страницы не нужны.
  if (window.top !== window) return;

  const ADAPTERS = [
    { path: 'src/adapters/lavka.js' },
    { path: 'src/adapters/vkusvill.js' },
    { path: 'src/adapters/samokat.js' },
  ];
  const BRIDGE_MARK = 'fp:capture';
  // Марка сообщения-замера и тип сообщения в background (реш. 2.a от 02.12.2026).
  // Строки обязаны совпадать с SEEN_MARK в src/lib/probe.js и MESSAGE_SEEN в
  // src/background.js: поле `__fp` в первом случае и `type` во втором.
  const SEEN_MARK = 'fp:seen';
  const MESSAGE_SEEN = 'fp:seen';
  // Собираем всплеск изменений (страница догружает товары порциями) и отправляем
  // один раз, а не по сообщению на запрос.
  const DEBOUNCE_MS = 400;
  const CAPTURE_KINDS = new Set(['product', 'upsale', 'service-info']);
  // Виды ответов, пустота в которых — признак поломки, а не норма (см. ниже).
  const SUSPICIOUS_EMPTY = new Set(['product', 'service-info']);
  // О чём уже сообщили в консоль: чтобы не повторять одно и то же сообщение.
  const emptyReports = new Set();

  const url = String(location.href);

  const { createGroups } = await import(api.runtime.getURL('src/lib/groups.js'));
  const { probePath } = await import(api.runtime.getURL('src/lib/probe.js'));

  // Имена запросов, о которых мы уже сообщили (замер, реш. 2.a от 02.12.2026). Список
  // имён ведёт background — здесь только фильтр и «один раз на документ»: страница шлёт
  // запросы волнами, а имя от повтора не меняется.
  const probeSeen = new Set();

  let adapter = null;
  for (const entry of ADAPTERS) {
    let mod;
    try {
      mod = await import(api.runtime.getURL(entry.path));
    } catch (error) {
      // Сбой одного адаптера не должен блокировать остальные.
      console.warn('[fairprice] адаптер не загрузился:', entry.path, error);
      continue;
    }
    const candidate = mod?.default ?? mod;
    if (!candidate || candidate.implemented !== true) continue;
    if (typeof candidate.match !== 'function' || !candidate.match(url)) continue;
    adapter = candidate;
    break;
  }

  if (!adapter) return;

  // Последняя известная зона и товары, разложенные по её ключу.
  let zone = null;
  const groups = createGroups();
  let timer = null;

  function readState() {
    let changed = false;
    try {
      // Зона — до товаров: иначе товары лягут в группу предыдущей зоны.
      if (typeof adapter.readZoneHint === 'function') {
        // Зона строго составная: неполная зона — это null, а не «почти зона».
        const found = adapter.readZoneHint();
        if (found && found.zkey) zone = found;
      }
      if (typeof adapter.readProducts === 'function') {
        changed = groups.merge(zone, adapter.readProducts());
      }
    } catch (error) {
      console.warn('[fairprice] чтение состояния страницы:', error);
    }
    return changed;
  }

  function schedule() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, DEBOUNCE_MS);
  }

  async function flush() {
    timer = null;
    for (const { zkey, zone: groupZone, products } of groups.snapshot()) {
      // Без товаров группа ничего не значит. Без зоны группа не появилась бы.
      if (!products.length) continue;
      let reply = null;
      try {
        reply = await api.runtime.sendMessage({
          type: 'fp:products',
          shop: adapter.id,
          zone: groupZone,
          products,
        });
      } catch (error) {
        // background недоступен (перезапуск service worker) — оставим до следующего
        // события страницы, чтобы не потерять наблюдение.
        console.warn('[fairprice] background недоступен:', error);
        continue;
      }
      // Ответ пришёл — background либо записал, либо отказал по своему правилу
      // (нет согласия, слишком большая пачка). Повторять нечего: он сам сообщил.
      // undefined означает, что слушателя нет вообще — тогда оставляем как есть.
      if (reply !== undefined) groups.settled(zkey);
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin && event.origin !== location.origin) return;
    const data = event.data;
    if (!data) return;

    // Замер имён запросов (реш. 2.a от 02.12.2026). Мост пересылает имя пути, а известные
    // три адреса отбрасываем здесь: они и так под перехватом, и в замере были бы шумом.
    // Строка обязана совпадать с SEEN_MARK в src/lib/probe.js и MARK_SEEN в bridge.js.
    if (data.__fp === SEEN_MARK) {
      const path = probePath(data.path, location.host);
      if (!path || probeSeen.has(path)) return;
      probeSeen.add(path);
      // Ответ не нужен: сбой пересылки (перезапуск service worker) замер не отменяет —
      // имя останется в списке документа и уйдёт при следующем запросе.
      try {
        api.runtime.sendMessage({ type: MESSAGE_SEEN, path }).catch(() => {});
      } catch {
        /* молча: замер не должен мешать чтению цен */
      }
      return;
    }

    if (data.__fp !== BRIDGE_MARK) return;

    if (data.kind === 'nav') {
      // Переход внутри приложения: серверного состояния может не быть,
      // но если оно есть — перечитаем.
      if (readState()) schedule();
      return;
    }
    if (!CAPTURE_KINDS.has(data.kind)) return;
    if (typeof adapter.parseCaptured !== 'function') return;

    let parsed;
    try {
      parsed = adapter.parseCaptured({ kind: data.kind, position: data.position, body: data.body });
    } catch (error) {
      console.warn('[fairprice] разбор перехваченного ответа:', error);
      return;
    }

    if (parsed?.zone && parsed.zone.zkey) zone = parsed.zone;
    // Ответ пришёл, а разобрать в нём нечего — это признак, что на площадке поменялись
    // поля или разметка (реш. 1.a от 02.12.2026: поломка источника должна быть видна, а
    // не выглядеть как «ничего не происходит»). Пишем один раз на вид ответа, а не на
    // каждый ответ: важно первое сообщение, а не сотое. Про допродажу молчим — пустой
    // список рекомендаций бывает и в норме, а вот карточка товара без товара и сведения
    // о складе без склада — нет.
    const parsedProducts = Array.isArray(parsed?.products) ? parsed.products.length : 0;
    if (!parsedProducts && !parsed?.zone && SUSPICIOUS_EMPTY.has(data.kind) && !emptyReports.has(data.kind)) {
      emptyReports.add(data.kind);
      console.warn('[fairprice] ответ есть, а товаров в нём нет:', data.kind);
    }
    if (groups.merge(zone, parsed?.products)) schedule();
  });

  // «Слушатель на месте» — сигнал мосту (bridge.js). Он стартует на document_start,
  // то есть раньше нас, и до этого сигнала держит перехваченное в очереди. Без сигнала
  // всё, что площадка успела ответить до document_idle, пропадало молча.
  // Строка обязана совпадать с READY в src/content/bridge.js.
  const READY_MARK = 'fp:listening';
  try {
    window.postMessage({ __fp: READY_MARK }, location.origin);
  } catch {
    /* молча: без сигнала накопленное у моста останется лежать до потолка очереди */
  }

  // Серверное состояние могло приехать вместе с документом — читаем сразу.
  readState();
  schedule();
})().catch((error) => console.warn('[fairprice] loader:', error));
