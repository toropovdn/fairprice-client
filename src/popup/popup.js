// Попап: отладочный вывод того, что расширение прочитало со страницы.
//
// Никаких сетевых запросов: единственный вызов — runtime.sendMessage к своему
// background. Здесь же сознательно НЕТ вывода адреса: попап показывает только
// ключ зоны, но никогда — координаты, улицу или дом.
//
// И здесь же сознательно НЕТ цены без скидки и «наценки» (реш. 30.11.2026):
// перечёркнутая цена магазина — его собственное заявление, а не оценка
// честности. Показывать разницу с ней как наценку значило бы повторять приём,
// который мы проверяем. Наценка появится только из сравнения между
// покупателями, и считать её будет сервер, а не попап.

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

// Счётчик живости → строка для человека. «—» значит «счётчика ещё нет» (расширение
// только поставили или наблюдений не было), а «0 (…)» — что читать перестали: разница
// здесь важна, поэтому ноль не прячется за прочерком.
function readStatsLabel(stats) {
  if (!stats || typeof stats !== 'object' || !Number.isInteger(stats.count)) return '—';
  const at = typeof stats.at === 'string' ? stats.at.slice(11, 16) : null;
  return at ? `${stats.count} (в ${at})` : String(stats.count);
}

// Замер имён запросов (реш. 2.a от 02.12.2026). Блок показывается только когда список
// непуст: у всех остальных попап выглядит как раньше, ни одной лишней строки. Пути
// выводятся текстом, каждый в своей строке — их надо выделить и переслать тому, кто
// впишет нужный адрес в перехват.
function renderProbe(list) {
  const box = byId('probe-box');
  const ol = byId('probe-list');
  if (!box || !ol) return;
  const paths = Array.isArray(list) ? list.filter((item) => typeof item === 'string') : [];
  ol.replaceChildren();
  if (!paths.length) {
    box.hidden = true;
    return;
  }
  for (const path of paths) {
    const li = document.createElement('li');
    li.textContent = path;
    ol.append(li);
  }
  box.hidden = false;
}

// «Очистить» — единственный способ стереть список: он копится до этой команды (реш. 2.a).
function wireProbe() {
  const button = byId('probe-clear');
  if (!button) return;
  button.addEventListener('click', () => {
    const api = globalThis.browser ?? globalThis.chrome;
    // Ответ словами не проверяем: список виден рядом и он же — доказательство, что очистка
    // прошла. Ошибку показываем, чтобы нажатие не выглядело как «ничего не произошло».
    let result;
    try {
      result = api.runtime.sendMessage({ type: 'fp:seen:clear' });
    } catch (error) {
      showSettingsHint(`Список не очистился: ${error?.message ?? error}`);
      return;
    }
    if (result && typeof result.then === 'function') {
      result
        .then(() => refresh())
        .catch((error) => showSettingsHint(`Список не очистился: ${error?.message ?? error}`));
    } else {
      refresh();
    }
  });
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

    const unit = document.createElement('td');
    unit.textContent = measure(row);

    const flags = document.createElement('td');
    flags.textContent = Array.isArray(row.flags) && row.flags.length ? row.flags.join(', ') : '—';

    tr.append(sku, mine, unit, flags);
    tbody.append(tr);
  }
}

// Состояния, при которых подсказка про настройки нужна: согласия нет, а без него
// расширение молчит. Отказ и отзыв — тоже «нет»: человек уже сказал «не надо», и это
// ровно тот случай, когда он может передумать, но подсказка ему не навязывается.
const NEEDS_CONSENT = new Set(['unset', 'denied', 'revoked']);

async function refreshConsent(store) {
  let status = null;
  try {
    status = await readStatus(store);
    text('consent', CONSENT_LABEL[status] ?? '—');
  } catch {
    text('consent', 'не прочитано');
  }
  const hint = byId('settings-hint');
  if (hint) hint.hidden = !NEEDS_CONSENT.has(status);
}

// Кнопка «Настройки» (реш. 1.a от 02.12.2026). Попап — единственное место, куда человек
// попадает сам: в Chrome иконка расширения открывает попап, а не настройки, и владелец
// именно так и остался без согласия («никакого согласия не запросилось»). Значит, из
// попапа должна быть дверь на страницу настроек.
function wireSettings() {
  const button = byId('settings-btn');
  if (!button) return;
  button.addEventListener('click', () => {
    const api = globalThis.browser ?? globalThis.chrome;
    try {
      const result = api.runtime.openOptionsPage();
      if (result && typeof result.catch === 'function') {
        result.catch((error) => showSettingsHint(`Страница настроек не открылась: ${error?.message ?? error}`));
      }
    } catch (error) {
      showSettingsHint(`Страница настроек не открылась: ${error?.message ?? error}`);
    }
  });
}

function showSettingsHint(message) {
  const hint = byId('settings-hint');
  if (!hint) return;
  hint.textContent = message;
  hint.hidden = false;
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
    renderProbe([]);
    return;
  }

  if (!reply || reply.ok !== true) {
    text('at', `ошибка: ${reply?.error ?? 'неизвестно'}`);
    renderRows([]);
    renderProbe([]);
    return;
  }
  if (reply.consent === false) {
    renderRows([]);
    renderProbe([]);
    return;
  }

  const last = reply.lastRead;
  text('zone', last?.zkey ?? 'зона не определена');
  text('coarse', last?.gh5Coarse ?? '—');
  text('hour', last?.hour ?? '—');
  text('at', last?.at ?? '—');
  text('count', last ? String(last.count ?? reply.list.length) : '0');
  // Счётчик живости (реш. 1.a от 02.12.2026): сколько цен прочитано за сегодня и когда
  // в последний раз. Ответ на вопрос «расширение вообще работает?» — без журналов.
  // Ноль при открытой лавке и данном согласии означает, что источник перестал читаться,
  // и это уже повод смотреть, что изменилось на странице.
  text('seen', readStatsLabel(reply.readStats));
  renderProbe(reply.probe);
  renderRows(Array.isArray(reply.list) ? reply.list : []);
}

if (typeof document !== 'undefined') {
  wireSettings();
  wireProbe();
  refresh().catch((error) => {
    text('at', `сбой попапа: ${error.message}`);
  });
}
