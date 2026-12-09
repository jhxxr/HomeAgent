/* Notifications only: private pages, API responses and credentials stay on the network. */
self.addEventListener('install', event => { event.waitUntil(self.skipWaiting()); });
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()); });

self.addEventListener('push', event => {
  let input = {};
  try { input = event.data?.json() ?? {}; } catch { /* An empty notification still remains visible. */ }
  const tag = typeof input?.tag === 'string' && /^homeagent-[a-f0-9]{64}$/.test(input.tag) ? input.tag : 'homeagent-runtime';
  const bodies = new Set([
    '有一项操作等待你批准，请打开控制台核对。',
    '有一项运行时提醒，请打开控制台查看。',
    '有一项任务结果已更新，请打开控制台查看。',
  ]);
  event.waitUntil(self.registration.showNotification('HomeAgent', {
    body: bodies.has(input?.body) ? input.body : '有新的运行时消息，请打开控制台查看。',
    tag, icon: '/assets/icon.png', badge: '/assets/favicon.svg',
    data: { url: '/#workspaces' },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  // Ignore payload links, notification data and actions; always open our own console.
  const destination = new URL('/#workspaces', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      let url;
      try { url = new URL(client.url); } catch { continue; }
      if (url.origin !== self.location.origin || url.pathname !== '/') continue;
      try { await client.navigate(destination); await client.focus(); return; } catch { /* Try another existing console. */ }
    }
    await self.clients.openWindow(destination);
  })());
});
