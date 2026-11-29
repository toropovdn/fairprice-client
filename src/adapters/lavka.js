// Адаптер Яндекс Лавки.
//
// Шаг 1 — только контракт (docs/SPEC.md §3). Реальное чтение «моей» цены со
// страницы делается на шаге 3, каталожная («чистая») цена — на шаге 4.
// Пока implemented: false, и loader.js по этому флагу ничего не отправляет.

export default {
  id: 'lavka',
  implemented: false,

  match(url) {
    return /^https:\/\/lavka\.yandex\.ru\//.test(String(url));
  },

  // { sku, priceMinor, unit, promoFlags }
  readProduct() {
    return null;
  },

  // Собственный идентификатор зоны площадки, если он есть на странице.
  readZoneHint() {
    return null;
  },

  // «Чистая» цена тем же ключом зоны.
  catalogPrice(_args) {
    return null;
  },
};
