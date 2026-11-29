// Группы наблюдений по зонам (шаг 3, разбор замечания ревью).
//
// Зачем отдельный модуль: товар, прочитанный в одной зоне, не имеет права уехать
// с ключом другой. Адрес в приложении меняется без перезагрузки страницы, а пара
// «цена + зона» — то, на чём держится гейт сопоставимости (§4.2 SPEC). Логика
// вынесена из content script: content script не модуль, его в node --test не
// импортировать, а проверить это правило нужно.
//
// Чистые функции, без браузера и таймеров.

// Сколько зон держим одновременно. Смена адреса не должна копить мусор, но зона,
// прочитанная секунду назад, ещё нужна.
export const MAX_ZONES = 4;

export function createGroups({ maxZones = MAX_ZONES } = {}) {
  // zkey → { zone, products: Map(sku → product) }
  const zones = new Map();
  // Товары, пришедшие раньше зоны: на карточке ответ с товаром может обогнать
  // service-info, в котором только и есть depotId.
  const waiting = new Map(); // sku → product
  let dropped = 0;

  function groupFor(zone) {
    if (!zone || typeof zone.zkey !== 'string') return null;
    let group = zones.get(zone.zkey);
    if (!group) {
      // Старейшая зона вытесняется (Map помнит порядок вставки).
      if (zones.size >= maxZones) {
        zones.delete(zones.keys().next().value);
        dropped += 1;
      }
      group = { zone, products: new Map() };
      zones.set(zone.zkey, group);
    } else {
      // gh5Coarse мог уточниться — дополняем, уже известное не теряем.
      group.zone = { ...group.zone, ...zone };
    }
    return group;
  }

  // Складывает товары в группу своей зоны. Возвращает true, если что-то изменилось.
  function merge(zone, list) {
    const items = Array.isArray(list)
      ? list.filter((product) => product && typeof product.sku === 'string')
      : [];

    const known = zone && typeof zone.zkey === 'string' ? zones.get(zone.zkey) : null;
    // Раскладывать нечего и никто не ждёт зоны — пустую группу не заводим.
    // Известную зону при этом всё равно уточняем (gh5Coarse мог появиться позже).
    if (!items.length && !waiting.size && !known) return false;

    const group = groupFor(zone);

    if (!group) {
      // Зоны нет вовсе: товары ждут её в waiting.
      for (const product of items) waiting.set(product.sku, product);
      return items.length > 0;
    }

    // Внутри одной зоны и часа последняя увиденная цена важнее первой: страница
    // пересчитывает скидку, а в background запись всё равно перезаписывается.
    for (const product of items) group.products.set(product.sku, product);

    // Дождавшиеся зоны товары раскладываются один раз, в первую же зону.
    let attached = false;
    if (waiting.size) {
      for (const [sku, product] of waiting) group.products.set(sku, product);
      waiting.clear();
      attached = true;
    }
    return items.length > 0 || attached;
  }

  // Снимок для отправки: по одной записи на зону, каждая со своим ключом.
  function snapshot() {
    return [...zones].map(([zkey, group]) => ({
      zkey,
      zone: group.zone,
      products: [...group.products.values()],
    }));
  }

  // Ответ получен — повторять нечего.
  function settled(zkey) {
    const group = zones.get(zkey);
    if (group) group.products.clear();
  }

  return {
    merge,
    snapshot,
    settled,
    get zonesCount() {
      return zones.size;
    },
    get waitingCount() {
      return waiting.size;
    },
    get droppedCount() {
      return dropped;
    },
  };
}
