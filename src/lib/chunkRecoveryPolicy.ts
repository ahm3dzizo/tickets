export const CHUNK_RECOVERY_WINDOW_MS = 30_000;

export function shouldRecoverFromStaleChunk(previousAttempt: number, now: number): boolean {
  return !previousAttempt || now - previousAttempt >= CHUNK_RECOVERY_WINDOW_MS;
}

export function staleAssetCacheNames(cacheNames: string[]): string[] {
  return cacheNames.filter(name =>
    name.startsWith('retal-app-assets-') || name.startsWith('workbox-precache-'),
  );
}
