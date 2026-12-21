/**
 * Gestión PWA para:
 * - Galerías individuales de clientes (manifest dinámico, apple-touch-icon de portada manual,
 *   caché offline limitada y aislada por token).
 * - AGENTX STUDIO (manifest e iconos independientes para el fotógrafo).
 */

const API_BASE = ((import.meta.env.VITE_API_BASE_URL as string | undefined) || '').replace(/\/$/, '');

function upsertLink(rel: string, href: string) {
  let el = document.querySelector(`link[rel="${rel}"]`) as HTMLLinkElement | null;
  if (!el) {
    el = document.createElement('link');
    el.rel = rel;
    document.head.appendChild(el);
  }
  el.href = href;
}

function upsertMeta(name: string, content: string) {
  let el = document.querySelector(`meta[name="${name}"]`) as HTMLMetaElement | null;
  if (!el) {
    el = document.createElement('meta');
    el.name = name;
    document.head.appendChild(el);
  }
  el.content = content;
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

export function applyGalleryPwaIdentity(token: string, title: string, coverVersion: string) {
  const safeToken = encodeURIComponent(token);
  const v = encodeURIComponent(coverVersion || '0');
  document.title = `${title} — AGENTX Gallery`;
  upsertLink('manifest', `${API_BASE}/api/public/galleries/${safeToken}/manifest.webmanifest?v=${v}`);
  upsertLink('apple-touch-icon', `${API_BASE}/api/public/galleries/${safeToken}/pwa-icon/180.png?v=${v}`);
  upsertMeta('apple-mobile-web-app-title', title.slice(0, 18));
}

export function applyStudioPwaIdentity() {
  document.title = 'AGENTX STUDIO';
  upsertLink('manifest', '/studio-manifest.webmanifest');
  upsertLink('apple-touch-icon', '/icons/studio-apple-touch-icon.png');
  upsertMeta('apple-mobile-web-app-title', 'AGENTX Studio');
}

export function cacheGalleryMediaForOffline(token: string, urls: string[]) {
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return;
  navigator.serviceWorker.controller.postMessage({
    type: 'CACHE_GALLERY_MEDIA',
    token,
    urls,
  });
}

export function clearGalleryOfflineCache(token: string) {
  try {
    localStorage.removeItem(`axg_offline_gallery_${token}`);
  } catch {
    // ignore
  }
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return;
  navigator.serviceWorker.controller.postMessage({
    type: 'CLEAR_GALLERY_CACHE',
    token,
  });
}

export function saveOfflineGallerySnapshot(token: string, payload: unknown) {
  try {
    const safe = { savedAt: Date.now(), data: payload };
    localStorage.setItem(`axg_offline_gallery_${token}`, JSON.stringify(safe));
  } catch {
    // quota exceeded -> ignore safely
  }
}

export function loadOfflineGallerySnapshot<T>(token: string, maxAgeMs = 7 * 24 * 60 * 60 * 1000): T | null {
  try {
    const raw = localStorage.getItem(`axg_offline_gallery_${token}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAt: number; data: T };
    if (!parsed?.savedAt || Date.now() - parsed.savedAt > maxAgeMs) {
      localStorage.removeItem(`axg_offline_gallery_${token}`);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}
