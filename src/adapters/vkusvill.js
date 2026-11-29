// ВкусВилл — заглушка с тем же интерфейсом, что у боевого адаптера (§3 SPEC).
// implemented: false, поэтому loader её пропускает и в конверт с неё ничего не идёт.

export default {
  id: 'vkusvill',
  implemented: false,

  match(url) {
    return /^https:\/\/vkusvill\.ru\//.test(String(url));
  },

  readProducts() {
    return [];
  },

  readZoneHint() {
    return null;
  },

  parseCaptured() {
    return { products: [], zone: null };
  },

  catalogPrice() {
    return null;
  },
};
