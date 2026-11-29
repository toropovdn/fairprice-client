// Раскладка товаров по зонам: разбор замечания ревью к шагу 3.
//
// Правило, которое проверяем: товар уезжает только со своей зоной. Смена адреса
// в приложении (без перезагрузки) не должна переклеить старые наблюдения на новый
// zkey — иначе пара «цена + зона» перестанет быть парой.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createGroups, MAX_ZONES } from '../src/lib/groups.js';

const ZONE_A = { zkey: 'lavka:108603@ucf3x0', gh5Coarse: 'ucf3x', source: 'depot' };
const ZONE_B = { zkey: 'lavka:2024052301@ucf3x0', gh5Coarse: 'ucf3x', source: 'depot' };
const ZONE_FAR = { zkey: 'lavka:108603@ucf3z9', gh5Coarse: 'ucf3z', source: 'depot' };

function product(sku, price = 13000) {
  return { shop: 'lavka', sku, priceMinor: price, baseMinor: 14500, unit: 'шт.', amountValue: 10, flags: [] };
}

test('групп нет, пока нет зоны: товары ждут', () => {
  const groups = createGroups();
  assert.equal(groups.merge(null, [product('aaa111')]), true);
  assert.equal(groups.zonesCount, 0);
  assert.equal(groups.waitingCount, 1);
  assert.deepEqual(groups.snapshot(), []);
});

test('дождавшиеся товары раскладываются в первую же зону', () => {
  const groups = createGroups();
  groups.merge(null, [product('aaa111'), product('bbb222')]);
  groups.merge(ZONE_A, [product('ccc333')]);

  const snap = groups.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].zkey, ZONE_A.zkey);
  assert.deepEqual(snap[0].products.map((p) => p.sku).sort(), ['aaa111', 'bbb222', 'ccc333']);
  assert.equal(groups.waitingCount, 0);
});

test('товары разных зон не смешиваются', () => {
  const groups = createGroups();
  groups.merge(ZONE_A, [product('aaa111')]);
  groups.merge(ZONE_B, [product('bbb222')]);

  const byZone = new Map(groups.snapshot().map((g) => [g.zkey, g.products]));

  assert.deepEqual(byZone.get(ZONE_A.zkey).map((p) => p.sku), ['aaa111']);
  assert.deepEqual(byZone.get(ZONE_B.zkey).map((p) => p.sku), ['bbb222']);
});

test('смена зоны не переклеивает уже прочитанное', () => {
  const groups = createGroups();
  groups.merge(ZONE_A, [product('aaa111')]);
  groups.merge(ZONE_B, [product('bbb222')]);
  groups.merge(ZONE_FAR, [product('ccc333')]);

  const zones = groups.snapshot().map((g) => g.zkey).sort();
  assert.deepEqual(zones, [ZONE_A.zkey, ZONE_B.zkey, ZONE_FAR.zkey].sort());
});

test('внутри одной зоны последняя цена важнее первой', () => {
  const groups = createGroups();
  groups.merge(ZONE_A, [product('aaa111', 13000)]);
  groups.merge(ZONE_A, [product('aaa111', 12900)]);

  const [group] = groups.snapshot();
  assert.equal(group.products.length, 1);
  assert.equal(group.products[0].priceMinor, 12900);
});

test('повторный merge пустого списка не сбрасывает накопленное', () => {
  const groups = createGroups();
  groups.merge(ZONE_A, [product('aaa111')]);
  assert.equal(groups.merge(ZONE_A, []), false);
  assert.equal(groups.snapshot()[0].products.length, 1);
});

test('очередь зон ограничена, вытесняется старейшая', () => {
  const groups = createGroups({ maxZones: 2 });
  groups.merge(ZONE_A, [product('aaa111')]);
  groups.merge(ZONE_B, [product('bbb222')]);
  groups.merge(ZONE_FAR, [product('ccc333')]);

  assert.equal(groups.zonesCount, 2);
  assert.equal(groups.droppedCount, 1);
  assert.deepEqual(groups.snapshot().map((g) => g.zkey), [ZONE_B.zkey, ZONE_FAR.zkey]);
  assert.equal(MAX_ZONES, 4);
});

test('settled чистит только свою зону', () => {
  const groups = createGroups();
  groups.merge(ZONE_A, [product('aaa111')]);
  groups.merge(ZONE_B, [product('bbb222')]);
  groups.settled(ZONE_A.zkey);

  const byZone = new Map(groups.snapshot().map((g) => [g.zkey, g.products]));
  assert.deepEqual(byZone.get(ZONE_A.zkey), []);
  assert.deepEqual(byZone.get(ZONE_B.zkey).map((p) => p.sku), ['bbb222']);
});

test('мусор вместо товаров и зоны не ломает раскладку', () => {
  const groups = createGroups();
  assert.equal(groups.merge(ZONE_A, null), false);
  assert.equal(groups.merge(ZONE_A, ['строка', null, { priceMinor: 100 }]), false);
  assert.deepEqual(groups.snapshot(), []);

  // Зона без zkey и зона не-объект — это отсутствие зоны, а не «почти зона».
  assert.equal(groups.merge({ gh5Coarse: 'ucf3x' }, [product('aaa111')]), true);
  assert.equal(groups.merge('lavka:1@ucf3x0', [product('bbb222')]), true);
  assert.equal(groups.zonesCount, 0);
  assert.equal(groups.waitingCount, 2);
});

test('gh5Coarse уточняется, zkey остаётся прежним', () => {
  const groups = createGroups();
  groups.merge({ zkey: ZONE_A.zkey, source: 'depot' }, [product('aaa111')]);
  groups.merge({ zkey: ZONE_A.zkey, gh5Coarse: 'ucf3x', source: 'depot' }, []);

  const [group] = groups.snapshot();
  assert.equal(group.zone.gh5Coarse, 'ucf3x');
  assert.equal(group.zone.zkey, ZONE_A.zkey);
});
