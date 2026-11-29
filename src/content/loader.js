// Content script (классический: Chrome не поддерживает ES-модули в content_scripts,
// поэтому адаптер подгружается динамическим import() из web_accessible_resources).
//
// Шаг 1: находим адаптер площадки по allow-list и, если он реализован, отдаём
// прочитанный товар в background. Заглушка Лавки возвращает null — тогда ничего
// не отправляем.

(async () => {
  const api = globalThis.browser ?? globalThis.chrome;
  const ADAPTERS = [{ path: 'src/adapters/lavka.js' }];
  const url = String(location.href);

  for (const entry of ADAPTERS) {
    let adapter;
    try {
      const mod = await import(api.runtime.getURL(entry.path));
      adapter = mod.default ?? mod;
    } catch (error) {
      // Сбой одного адаптера не должен блокировать остальные.
      console.warn('[fairprice] адаптер не загрузился:', entry.path, error);
      continue;
    }

    if (!adapter || adapter.implemented !== true) continue;
    if (typeof adapter.match !== 'function' || !adapter.match(url)) continue;

    const product = typeof adapter.readProduct === 'function' ? adapter.readProduct() : null;
    if (!product) continue;

    try {
      await api.runtime.sendMessage({ type: 'fp:product', shop: adapter.id, product });
    } catch (error) {
      console.warn('[fairprice] background недоступен:', error);
    }
    return;
  }
})().catch((error) => console.warn('[fairprice] loader:', error));
