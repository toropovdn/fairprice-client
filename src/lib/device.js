// Грубые ОС и браузер для конверта (§5, поле `device`).
//
// Зачем они в конверте: чтобы в отчёте можно было сказать, что расхождение цен
// не объясняется платформой (в разборе HAR от 29.11.2026 канал у Лавки зашит в
// сам `depotId`, но это свойство одной площадки, а не правило). Поэтому значения
// **грубые**: «android», а не модель и версия телефона. Точных версий здесь не
// будет никогда — они превращают поле в отпечаток устройства.
//
// Модуль принимает строку user-agent аргументом и не смотрит в браузер сам:
// так он проверяется в node --test, а вызывающий сам решает, что передать.
// Неизвестное — `null`, а не «other»: пустое поле честнее выдуманного значения
// (то же правило, что у `mode` в конверте, реш. 30.11.2026).

// Названия из закрытого списка: те же метки, что перечислены в публичной политике
// приватности (`client/PRIVACY.md`, строка про `device.os`/`device.browser`),
// — обещание в политике и код обязаны называть одно и то же.
export const OSES = Object.freeze(['android', 'ios', 'windows', 'macos', 'linux']);
export const BROWSERS = Object.freeze(['firefox', 'chrome', 'edge', 'safari']);

const OS_RULES = Object.freeze([
  [/Android/i, 'android'],
  [/iPhone|iPad|iPod/i, 'ios'],
  [/Windows/i, 'windows'],
  [/CrOS/i, 'linux'],
  [/Macintosh|Mac OS X/i, 'macos'],
  [/Linux|X11/i, 'linux'],
]);

// Порядок важен: Edge приходит с «Chrome», Chrome — с «Safari», Firefox не содержит
// ни того, ни другого. Поэтому сначала более узкие признаки, иначе все браузеры
// окажутся «safari».
const BROWSER_RULES = Object.freeze([
  // iOS-сборки называют себя иначе: Edge — EdgiOS, Firefox — FxiOS. Без этих
  // строк оба попали бы в «safari», потому что обе содержат слово Safari
  // (замечание ревью 30.11.2026). Расширение на iOS не работает, но подпись
  // в отчёте обязана быть верной.
  [/EdgiOS\//i, 'edge'],
  [/FxiOS\//i, 'firefox'],
  [/Edg[A-Z]?\//i, 'edge'],
  [/Firefox\//i, 'firefox'],
  [/Chrome\/|CriOS\//i, 'chrome'],
  [/Safari\//i, 'safari'],
]);

function firstMatch(rules, userAgent) {
  for (const [re, value] of rules) {
    if (re.test(userAgent)) return value;
  }
  return null;
}

export function detectOs(userAgent) {
  if (typeof userAgent !== 'string' || userAgent.trim() === '') return null;
  // iPadOS 13 и новее представляется как Macintosh, и от настоящего Mac его отличает
  // только слово Mobile. Проверка стоит до таблицы: иначе планшет стал бы «macos»,
  // то есть мы записали бы в данные не тот класс устройства.
  if (/Macintosh/i.test(userAgent) && /Mobile/i.test(userAgent)) return 'ios';
  return firstMatch(OS_RULES, userAgent);
}

export function detectBrowser(userAgent) {
  if (typeof userAgent !== 'string' || userAgent.trim() === '') return null;
  return firstMatch(BROWSER_RULES, userAgent);
}

// Ровно то, что ждёт конверт: объект с двумя полями, любое из которых может быть
// `null`. Лишних полей здесь не бывает по построению — конверт отвергнет их сам.
export function detectDevice(userAgent) {
  return { os: detectOs(userAgent), browser: detectBrowser(userAgent) };
}
