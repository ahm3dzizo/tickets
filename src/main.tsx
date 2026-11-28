import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ThemeProvider } from '@/components/theme-provider';
import './index.css';

import { registerSW } from 'virtual:pwa-register';
import { shouldRecoverFromStaleChunk, staleAssetCacheNames } from '@/lib/chunkRecoveryPolicy';

const CHUNK_RECOVERY_KEY = 'retal:chunk-recovery:';
let lastInMemoryChunkRecoveryAttempt = 0;

function recoverFromStaleChunk(event: Event) {
  const preloadEvent = event as Event & { payload?: { message?: string } };
  const key = `${CHUNK_RECOVERY_KEY}${window.location.pathname}`;
  const now = Date.now();

  // Share the same retry guard as ErrorBoundary so one failed chunk cannot
  // trigger two competing reloads or an endless recovery loop.
  let previousAttempt = lastInMemoryChunkRecoveryAttempt;
  try {
    previousAttempt = Number(sessionStorage.getItem(key) || 0);
  } catch {
    // Use the in-memory guard when session storage is unavailable.
  }
  if (!shouldRecoverFromStaleChunk(previousAttempt, now)) return;

  lastInMemoryChunkRecoveryAttempt = now;
  try {
    sessionStorage.setItem(key, String(now));
  } catch {
    // The in-memory guard still prevents an immediate retry loop.
  }

  event.preventDefault();
  void (async () => {
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(staleAssetCacheNames(keys).map(cacheName => caches.delete(cacheName)));
      }
    } catch (error) {
      console.warn('[app] Could not clear stale asset caches:', error, preloadEvent.payload?.message);
    } finally {
      window.location.reload();
    }
  })();
}

window.addEventListener('vite:preloadError', recoverFromStaleChunk);

function applyRouteManifest() {
  const isTechRoute = window.location.pathname === '/tech' || window.location.pathname.startsWith('/tech/');
  const manifestHref = isTechRoute ? '/tech-manifest.webmanifest' : '/manifest.webmanifest';
  let manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!manifest) {
    manifest = document.createElement('link');
    manifest.rel = 'manifest';
    document.head.appendChild(manifest);
  }
  if (manifest.getAttribute('href') !== manifestHref) manifest.setAttribute('href', manifestHref);

  const theme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (theme && isTechRoute) theme.setAttribute('content', '#09192d');
}

// Select the technician manifest before Chrome evaluates installability and
// before beforeinstallprompt can fire. This makes an install started from /tech
// reopen the standalone technician app at /tech rather than the admin dashboard.
applyRouteManifest();
window.addEventListener('popstate', applyRouteManifest);

// ── Capture beforeinstallprompt IMMEDIATELY before React mounts ──────────
(window as any).__deferredPWAPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  (window as any).__deferredPWAPrompt = e;
  window.dispatchEvent(new Event('pwa-prompt-captured'));
});

// Do not let service-worker installation/precache compete with the initial app
// boot. Register after the first page load and when the main thread is idle.
// Auto-update/offline behavior stays enabled; only startup contention is removed.
function registerPwaWhenIdle() {
  const register = () => registerSW({
    immediate: true,
    onRegisteredSW(_swUrl, registration) {
      if (!registration) return;

      // Chrome can keep an existing Tickets tab open for hours (especially on
      // Android) without navigating. The previous bundle then keeps running
      // even after a successful production deployment. Check for a newer SW
      // whenever the tab becomes active, instead of waiting for navigation.
      // Vite PWA autoUpdate handles activation and reload when one is found.
      let lastCheckAt = 0;
      const checkForUpdate = () => {
        if (!navigator.onLine || document.visibilityState === 'hidden') return;
        const now = Date.now();
        if (now - lastCheckAt < 60_000) return;
        lastCheckAt = now;
        void registration.update().catch(() => {
          // An offline or transient network error should not interrupt tickets.
        });
      };

      window.addEventListener('focus', checkForUpdate);
      window.addEventListener('pageshow', checkForUpdate);
      document.addEventListener('visibilitychange', checkForUpdate);
      window.addEventListener('online', checkForUpdate);
      window.setInterval(checkForUpdate, 10 * 60_000);
      checkForUpdate();
    },
  });

  const requestIdle = (window as any).requestIdleCallback as
    | ((callback: () => void, options?: { timeout: number }) => number)
    | undefined;

  if (typeof requestIdle === 'function') {
    requestIdle(register, { timeout: 4000 });
  } else {
    globalThis.setTimeout(register, 1500);
  }
}

if (document.readyState === 'complete') {
  registerPwaWhenIdle();
} else {
  window.addEventListener('load', registerPwaWhenIdle, { once: true });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} disableTransitionOnChange>
      <App />
    </ThemeProvider>
  </StrictMode>,
);
