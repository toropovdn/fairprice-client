// Единственная обёртка над storage.local.
//
// Все ключи идут с префиксом fp: — за счёт этого clearAll() удаляет только наши
// записи (отзыв согласия) и физически не может тронуть чужие данные в том же
// хранилище. Модуль не обращается к браузеру на верхнем уровне, поэтому его
// можно импортировать в node --test.

const NS = 'fp:';

export const KEYS = Object.freeze({
  consent: 'consent',
  address: 'address',
  zone: 'zone',
  salt: 'salt',
  installKey: 'install_key',
  installH: 'install_h',
  queue: 'queue',
  observations: 'observations',
  lastRead: 'last_read',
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
