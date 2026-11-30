import test from 'node:test';
import assert from 'node:assert/strict';
import {canEditTicketSupervisors} from '../supervisor-ticket-assignment-policy.ts';

test('admins and engineers can edit ticket supervisors', () => {
  assert.equal(canEditTicketSupervisors('admin', 'admin-1', []), true);
  assert.equal(canEditTicketSupervisors('engineer', 'engineer-1', []), true);
});

test('only a currently assigned supervisor can edit ticket supervisors', () => {
  assert.equal(canEditTicketSupervisors('supervisor', 'sup-1', ['sup-1', 'sup-2']), true);
  assert.equal(canEditTicketSupervisors('supervisor', 'sup-3', ['sup-1', 'sup-2']), false);
  // A historical closure is deliberately not part of activeAssignedSupervisorIds.
  assert.equal(canEditTicketSupervisors('supervisor', 'sup-1', []), false);
});
