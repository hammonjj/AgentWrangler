// The remote-control loader's service worker (#177): shows the Mac's "needs you" notices sent
// by Web Push, and opens the conversation when one is tapped. It caches nothing: the page and
// the workbench always come fresh from the site and the Mac.
//
// Every push is shown (browsers revoke a subscription whose pushes show nothing); the tag
// collapses repeats of the same ask.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let notice = {};
  try {
    notice = event.data ? event.data.json() : {};
  } catch {
    notice = {};
  }
  const title = typeof notice.title === 'string' && notice.title ? notice.title : 'Agent Wrangler';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof notice.body === 'string' ? notice.body : '',
      tag: typeof notice.tag === 'string' ? notice.tag : undefined,
      icon: '/icon-192.png',
      // #211: every notice can mute them all for an hour (where the browser shows actions).
      actions: [{ action: 'mute', title: 'Mute 1h' }],
      data: {
        key: typeof notice.key === 'string' ? notice.key : undefined,
        tag: typeof notice.tag === 'string' ? notice.tag : undefined,
      },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // *Mute 1h* (#211). This worker cannot reach the Mac: an open page sends it, or one is opened
  // with `?awMute=1`, which the workbench reads once.
  if (event.action === 'mute') {
    event.waitUntil(
      (async () => {
        const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const open = wins.find((w) => new URL(w.url).origin === self.location.origin);
        if (open) {
          open.postMessage({ awRelay: 'mute' });
          return;
        }
        await self.clients.openWindow('/?awMute=1');
      })(),
    );
    return;
  }
  const key = event.notification.data && event.notification.data.key;
  // The tag goes with the tap so the Mac can log it as `notify.clicked` (#202): posted to an
  // open page, or in the address of a new one (`awNotice`, read once by the workbench).
  const tag = event.notification.data && event.notification.data.tag;
  const query = tag ? `?awNotice=${encodeURIComponent(tag)}` : '';
  const target = key ? `/${query}#/c/${encodeURIComponent(key)}` : `/${query}`;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        open.postMessage({ awRelay: 'show', key, tag });
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});
