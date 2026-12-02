// Единственная обёртка над storage.local.
//
// Все ключи идут с префиксом fp: — за счёт этого clearAll() удаляет только наши
// записи (отзыв согласия) и физически не может тронуть чужие данные в том же
// хранилище. Модуль не обращается к браузеру на верхнем уровне, поэтому его
// можно импортировать в node --test.

const NS = 'fp:';

// Префикс нужен снаружи: по нему service worker узнаёт в изменениях хранилища свой
// ключ очереди (см. подписку на отзыв в background.js).
export const STORAGE_PREFIX = NS;

export const KEYS = Object.freeze({
  consent: 'consent',
  address: 'address',
  zone: 'zone',
  salt: 'salt',
  installKey: 'install_key',
  installH: 'install_h',
  // Начало первого дня наблюдений — из него считается `day_n` (реш. 3a от 30.11.2026).
  dayStart: 'day_start',
  // Последний выданный `day_n`: номер дня не должен уменьшаться при откате часов.
  dayN: 'day_n',
  queue: 'queue',
  // Замер имён запросов (реш. 2.a от 02.12.2026): пути, которые страница запрашивала,
  // а мы их не знаем. Нужны один раз — чтобы вписать нужный адрес в перехват, — и копятся
  // до команды «Очистить». Ни параметров, ни тел, ни ответов: только имя пути. Ключ
  // физически не может содержать адрес доставки: сюда попадает строка вида «/api/v1/…».
  probePaths: 'probe_paths',
  // Сколько конвертов выброшено потолком очереди (реш. 5a от 30.11.2026).
  // Счётчик, а не молчаливая потеря: «сколько наблюдений не доехало» должно быть
  // видно числом, иначе о потере узнают только по пустому агрегату.
  dropped: 'dropped',
  observations: 'observations',
  lastRead: 'last_read',
  // Счётчик живости (реш. 1.a от 02.12.2026): сколько цен прочитано за сегодня и когда
  // последняя. Нужен, чтобы поломка источника была видна человеку, а не только тому, кто
  // читает журналы: «сегодня прочитано 0» — сигнал, а молчание — нет. Ни цены, ни зоны,
  // ни псевдонима в нём нет: это число и два времени, и устройство он не покидает.
  readStats: 'read_stats',
  // Отметка «страницу настроек уже открывали при установке» (реш. 1.a от 02.12.2026):
  // не данные о человеке, а память о том, что дверь к согласию уже показана. Нужна
  // потому, что распакованная сборка в режиме разработчика считается установленной
  // заново при каждом запуске браузера.
  onboarded: 'onboarded',
});

export function createStore(area) {
  const names = ['get', 'set', 'remove'];
  const missing = names.filter((name) => typeof area?.[name] !== 'function');
  if (missing.length) throw new Error(`createStore: в area нет методов ${missing.join(', ')}`);
  const k = (key) => NS + key;
  return Object.freeze({
    async get(key, fallback = null) {
      const bag = await area.get(k(key));
      const value = bag ? bag[k(key)] : undefined;
      return value === undefined ? fallback : value;
    },
    async set(key, value) {
      await area.set({ [k(key)]: value });
    },
    async remove(key) {
      await area.remove(k(key));
    },
    // Возвращает число удалённых записей — его показывает подтверждение «удалено N наблюдений».
    async clearAll() {
      const bag = (await area.get(null)) || {};
      const ours = Object.keys(bag).filter((key) => key.startsWith(NS));
      if (ours.length) await area.remove(ours);
      return ours.length;
    },
  });
}

export function browserArea() {
  const api = globalThis.browser ?? globalThis.chrome;
  const area = api && api.storage && api.storage.local;
  if (!area) throw new Error('storage.local недоступен: этот модуль работает только внутри расширения');
  return area;
}

export function defaultStore() {
  return createStore(browserArea());
}
