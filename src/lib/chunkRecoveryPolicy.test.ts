import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_RECOVERY_WINDOW_MS, shouldRecoverFromStaleChunk, staleAssetCacheNames } from './chunkRecoveryPolicy.ts';

test('allows the first stale chunk recovery attempt', () => {
  assert.equal(shouldRecoverFromStaleChunk(0, 100_000), true);
});

test('blocks repeated recovery inside the 30 second window', () => {
  assert.equal(shouldRecoverFromStaleChunk(100_000, 100_000 + CHUNK_RECOVERY_WINDOW_MS - 1), false);
});

test('allows recovery again after the retry window', () => {
  assert.equal(shouldRecoverFromStaleChunk(100_000, 100_000 + CHUNK_RECOVERY_WINDOW_MS), true);
});

test('only selects app asset and Workbox precache caches for deletion', () => {
  assert.deepEqual(
    staleAssetCacheNames(['retal-app-assets-v2', 'workbox-precache-v3', 'user-data', 'other-cache']),
    ['retal-app-assets-v2', 'workbox-precache-v3'],
  );
});
