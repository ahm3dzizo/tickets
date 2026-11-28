import test from 'node:test';
import assert from 'node:assert/strict';
import { hasImportResultErrors } from './importResultPolicy.ts';

test('reports partial failure when ticket failures are present', () => {
  assert.equal(hasImportResultErrors(2, []), true);
});

test('reports partial failure when server errors exist but failed ticket count is zero', () => {
  assert.equal(hasImportResultErrors(0, ['relationship update failed']), true);
});

test('treats a clean import as successful', () => {
  assert.equal(hasImportResultErrors(0, []), false);
});
