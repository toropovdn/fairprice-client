// Попап: отладочный вывод того, что расширение прочитало со страницы.
//
// Никаких сетевых запросов: единственный вызов — runtime.sendMessage к своему
// background. Здесь же сознательно НЕТ вывода адреса: попап показывает только
// ключ зоны, но никогда — координаты, улицу или дом.

import { readStatus } from '../lib/consent.js';
import { defaultStore } from '../lib/storage.js';

const CONSENT_LABEL = {
  unset: 'не задано',
  granted: 'дано',
  denied: 'отказано',
  revoked: 'отозвано',
};

const MAX_ROWS = 50;

function byId(id) {
  return document.getElementById(id);
}

function text(id, value) {
  const node = byId(id);
  if (node) node.textContent = value ?? '—';
}

// Копейки → рубли для человека. Целые рубли показываем без хвоста «,00».
function rubles(minor) {
  if (!Number.isInteger(minor)) return '—';
  const value = minor / 100;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function measure(row) {
  if (row.amountValue === null || row.amountValue === undefined) return row.unit ?? '—';
  return row.unit ? `${row.amountValue} ${row.unit}` : String(row.amountValue);
}

function renderRows(list) {
  const tbody = byId('rows');
  const empty = byId('empty');
  if (!tbody) return;
  tbody.replaceChildren();

  if (!list.length) {
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;

  // Дороже — выше: именно эти строки интересны в первую очередь.
  const sorted = [...list].sort((a, b) => (b.priceMinor || 0) - (a.priceMinor || 0));

  for (const row of sorted.slice(0, MAX_ROWS)) {
    const tr = document.createElement('tr');

    const sku = document.createElement('td');
    sku.className = 'sku';
    sku.textContent = String(row.sku ?? '').slice(0, 10);
    sku.title = String(row.sku ?? '');

    const mine = document.createElement('td');
    mine.textContent = rubles(row.priceMinor);

    const base = document.createElement('td');
    base.textContent = rubles(row.baseMinor);
    // База ниже моей цены означает, что персональная скидка сработала не в мою
    // пользу относительно обычной цены — помечаем цветом, это и есть предмет.
    if (Number.isInteger(row.baseMinor) && Number.isInteger(row.priceMinor) && row.priceMinor > row.baseMinor) {
      base.className = 'up';
    }

    const unit = document.createElement('td');
    unit.textContent = measure(row);

    const flags = document.createElement('td');
    flags.textContent = Array.isArray(row.flags) && row.flags.length ? row.flags.join(', ') : '—';

    tr.append(sku, mine, base, unit, flags);
    tbody.append(tr);
  }
}

async function refreshConsent(store) {
  try {
    text('consent', CONSENT_LABEL[await readStatus(store)] ?? '—');
  } catch {
    text('consent', 'не прочитано');
  }
}

async function refresh() {
  const api = globalThis.browser ?? globalThis.chrome;
  const store = defaultStore();
  await refreshConsent(store);

  let reply;
  try {
    reply = await api.runtime.sendMessage({ type: 'fp:state' });
  } catch (error) {
    text('at', `background недоступен: ${error.message}`);
    renderRows([]);
    return;
  }

  if (!reply || reply.ok !== true) {
    text('at', `ошибка: ${reply?.error ?? 'неизвестно'}`);
    renderRows([]);
    return;
  }
  if (reply.consent === false) {
    renderRows([]);
    return;
  }

  const last = reply.lastRead;
  text('zone', last?.zkey ?? 'зона не определена');
  text('coarse', last?.gh5Coarse ?? '—');
  text('hour', last?.hour ?? '—');
  text('at', last?.at ?? '—');
  text('count', last ? String(last.count ?? reply.list.length) : '0');
  renderRows(Array.isArray(reply.list) ? reply.list : []);
}

if (typeof document !== 'undefined') {
  refresh().catch((error) => {
    text('at', `сбой попапа: ${error.message}`);
  });
}
