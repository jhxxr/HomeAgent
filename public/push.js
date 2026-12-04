/** Uses the dashboard's authenticated/CSRF API helper. No registration on page load. */
export function createPushControls({ api, notify = () => {}, host = 'runtimePushControls' }) {
  const root = typeof host === 'string' ? document.getElementById(host) : host;
  if (!root) return { refresh: async () => {}, destroy() {} };
  const button = document.createElement('button'), status = document.createElement('p');
  button.type = 'button'; button.className = 'secondary'; button.textContent = '启用浏览器通知';
  status.className = 'muted'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  root.replaceChildren(button, status);
  const supported = globalThis.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in globalThis && 'Notification' in globalThis;
  let config, current, busy = false, destroyed = false, refreshing;
  const allowed = () => supported && Notification.permission !== 'denied' && config?.enabled && typeof config.publicKey === 'string';
  function render(message) {
    if (destroyed) return;
    button.disabled = busy || (!current && !allowed());
    button.textContent = busy ? '正在更新通知设置…' : current ? '关闭浏览器通知' : '启用浏览器通知';
    status.textContent = message ?? (!supported ? '此浏览器不支持 WebPush；iPhone/iPad 请先将控制台添加到主屏幕，并使用 HTTPS 打开。'
      : Notification.permission === 'denied' ? '浏览器已禁止通知，请在网站设置中允许通知后重试。'
      : !config?.enabled ? '此服务器暂未开启 WebPush；需要 HTTPS 公共地址。'
      : current ? '此浏览器已订阅通知。通知仅显示简短提醒，详情在控制台中查看。'
      : '点击启用后，浏览器会请求通知权限。通知仅显示简短提醒。');
    root.setAttribute('aria-busy', String(busy));
  }
  async function readState() {
    if (destroyed) return;
    if (!supported) { render(); return; }
    try {
      config = await api('/api/runtime/push/config');
      const registration = await navigator.serviceWorker.getRegistration('/');
      current = registration ? await registration.pushManager.getSubscription() : null;
      render();
    } catch {
      config = undefined;
      render('通知服务暂时不可用，请稍后重新打开控制台。');
    }
  }
  function refresh() {
    if (!refreshing) refreshing = readState().finally(() => { refreshing = undefined; });
    return refreshing;
  }
  function applicationKey(encoded) {
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(encoded)) throw new Error('服务器通知公钥无效。');
    const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + '='), char => char.charCodeAt(0));
    if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('服务器通知公钥无效。');
    return bytes;
  }
  async function toggle() {
    if (busy || (!current && !allowed()) || destroyed) return;
    busy = true; render();
    let created;
    try {
      if (current) {
        try { await api('/api/runtime/push/subscriptions', { endpoint: current.endpoint }, { method: 'DELETE' }); }
        catch (error) {
          if (error.status !== 403 || error.code !== 'push_subscription_owner') throw error;
          // A fresh administrator login proves possession of this browser's
          // endpoint + encryption secrets before deleting its old binding.
          await api('/api/runtime/push/subscriptions', current.toJSON());
          await api('/api/runtime/push/subscriptions', { endpoint: current.endpoint }, { method: 'DELETE' });
        }
        const removed = await current.unsubscribe();
        if (!removed) throw new Error('服务器通知已关闭，浏览器订阅清理失败；请在网站设置中清理通知权限。');
        current = null;
        notify('已关闭此浏览器的通知。');
      } else {
        // Request permission immediately inside the click handler, before any
        // awaited registration/network work (required by Safari's user gesture).
        const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (permission !== 'granted') { render(permission === 'denied' ? '浏览器已禁止通知，请在网站设置中允许后重试。' : '未授予通知权限，可以再次点击启用。'); return; }
        const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
        await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();
        const target = existing ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationKey(config.publicKey) });
        if (!existing) created = target;
        await api('/api/runtime/push/subscriptions', target.toJSON());
        current = target;
        notify('已启用此浏览器的通知。');
      }
      render();
    } catch {
      if (created) await created.unsubscribe().catch(() => {});
      render('通知设置未能完成，请检查网络和浏览器通知权限后重试。');
      notify('通知设置未能完成，请重试。', true);
    } finally { busy = false; render(status.textContent); }
  }
  button.addEventListener('click', toggle);
  render();
  void refresh();
  return { refresh, destroy() { destroyed = true; button.removeEventListener('click', toggle); } };
}

export const initPushControls = createPushControls;
