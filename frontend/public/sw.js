/* ============================================================================
   AGENTX GALLERY 2.0 — Service Worker seguro (Modo Offline controlado)
   Reglas estrictas:
   - Cachea shell estático (network-first con fallback) para abrir offline.
   - Cachea miniaturas y previews de galerías en caché aislada por token:
     `axg-gallery-<token>` con límite máximo de entradas y TTL de 7 días.
   - NUNCA cachea descargas (/downloads/), originales ni tokens privados.
   - Purga inmediatamente el caché de una galería al recibir `CLEAR_GALLERY_CACHE`
     (por cierre de sesión, revocación o expiración).
   ============================================================================ */

const SHELL_CACHE = 'axg-shell-v3';
const MAX_MEDIA_ENTRIES = 120;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        cache
          .addAll(['/', '/index.html', '/favicon.ico', '/icons/gallery-favicon.svg', '/icons/studio-favicon.svg'])
          .catch(() => {})
      )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('axg-shell-') && k !== SHELL_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

async function trimCache(cacheName) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= MAX_MEDIA_ENTRIES) return;
  const excess = keys.length - MAX_MEDIA_ENTRIES;
  for (let i = 0; i < excess; i++) {
    await cache.delete(keys[i]);
  }
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'CLEAR_GALLERY_CACHE' && data.token) {
    const target = `axg-gallery-${data.token}`;
    event.waitUntil(caches.delete(target));
    return;
  }
  if (data.type === 'CLEAR_ALL_GALLERY_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k.startsWith('axg-gallery-')).map((k) => caches.delete(k)))
      )
    );
    return;
  }
  if (data.type === 'CACHE_GALLERY_MEDIA' && data.token && Array.isArray(data.urls)) {
    const cacheName = `axg-gallery-${data.token}`;
    event.waitUntil(
      (async () => {
        const cache = await caches.open(cacheName);
        const safeUrls = data.urls.slice(0, 60);
        for (const url of safeUrls) {
          if (typeof url !== 'string' || !url) continue;
          // Nunca cachear originales o descargas con Content-Disposition attachment
          if (url.includes('response-content-disposition') || url.includes('/originals/')) continue;
          try {
            const resp = await fetch(url, { mode: 'cors', credentials: 'omit' });
            if (resp.ok) {
              const stampedHeaders = new Headers(resp.headers);
              stampedHeaders.set('x-axg-cached-at', String(Date.now()));
              const body = await resp.blob();
              await cache.put(url, new Response(body, { status: resp.status, headers: stampedHeaders }));
            }
          } catch {
            // ignorar fallos individuales
          }
        }
        await trimCache(cacheName);
      })()
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Nunca interceptar ni cachear descargas, webhooks, billing, auth, admin, favicons ni iconos PWA
  if (
    url.pathname.includes('/downloads/') ||
    url.pathname.includes('/api/admin/') ||
    url.pathname.includes('/api/superadmin/') ||
    url.pathname.includes('/api/billing/') ||
    url.pathname.includes('/auth/v1/') ||
    url.pathname.includes('/pwa-icon/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/favicon.ico' ||
    url.search.includes('response-content-disposition')
  ) {
    return;
  }

  // Navegación SPA: network-first con fallback a shell cacheado
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp.ok) {
            const clone = resp.clone();
            caches.open(SHELL_CACHE).then((c) => c.put('/index.html', clone)).catch(() => {});
          }
          return resp;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Imágenes de miniaturas/previews aisladas estrictamente por token de la galería activa
  if (req.destination === 'image') {
    event.respondWith(
      fetch(req).catch(async () => {
        let scopedToken = null;
        if (event.clientId) {
          const client = await self.clients.get(event.clientId);
          if (client && client.url) {
            const m = new URL(client.url).pathname.match(/^\/g\/([^/]+)/);
            if (m) scopedToken = decodeURIComponent(m[1]);
          }
        }
        if (!scopedToken) {
          return Response.error();
        }
        const cacheName = `axg-gallery-${scopedToken}`;
        const cache = await caches.open(cacheName);
        const match = await cache.match(req, { ignoreSearch: false });
        if (match) {
          const cachedAt = Number(match.headers.get('x-axg-cached-at') || '0');
          if (!cachedAt || Date.now() - cachedAt <= MAX_AGE_MS) {
            return match;
          }
          await cache.delete(req);
        }
        return Response.error();
      })
    );
  }
});
