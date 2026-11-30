import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applySpecialtyClosure, specialtyClosureTargets} from '../supervisor-specialty-closure.js';
import {delegatedSupervisorsForProject} from '../closure-approval-delegation.js';

test('one of multiple supervisors assigned to the same specialty completes that specialty for all peers', () => {
  const targets = specialtyClosureTargets(
    ['a', 'b', 'c'],
    [{uid:'a', specialties:['plumbing']}, {uid:'b', specialties:['plumbing']}, {uid:'c', specialties:['electrical']}],
    ['plumbing','electrical'], 'a',
  );
  assert.deepEqual(targets, ['a','b']);
  const plan = applySpecialtyClosure(['a','b','c'], [], targets, 'a', 'تم الإصلاح', [
    {description:'إصلاح التسريب',status:'تم'},
  ]);
  assert.deepEqual(plan.active, ['c']);
  assert.equal(plan.final, false);
  assert.deepEqual(plan.history.map(row=>row.supervisorUid), ['a','b']);
  assert.ok(plan.history.every(row=>row.completedByUid === 'a'));
});

test('one supervisor covering multiple required specialties completes all of them', () => {
  const targets = specialtyClosureTargets(
    ['a','b','c'],
    [{uid:'a', specialties:['plumbing','electrical']}, {uid:'b', specialties:['plumbing']}, {uid:'c', specialties:['electrical']}],
    ['plumbing','electrical'], 'a',
  );
  assert.deepEqual(targets, ['a','b','c']);
  assert.equal(applySpecialtyClosure(['a','b','c'], [], targets, 'a', '', [
    {description:'تمت جميع الأعمال',status:'تم'},
  ]).final, true);
});

test('standing delegation completes the delegator role without requiring their own specialty match', () => {
  const targets = specialtyClosureTargets(
    ['a','b'],
    [{uid:'a', specialties:['plumbing']}, {uid:'b', specialties:['electrical']}],
    ['plumbing','electrical'], 'a', ['b'],
  );
  assert.deepEqual(targets, ['a','b']);
});

test('rejects an actor who is neither assigned nor covering an assigned specialty', () => {
  assert.throws(() => specialtyClosureTargets(
    ['a','b'], [{uid:'a',specialties:['plumbing']},{uid:'b',specialties:['electrical']}],
    ['plumbing','electrical'], 'outsider',
  ), /SUPERVISOR_NOT_ACTIVE/);
});

test('a standing project delegate closes the delegator role through the same server policy', () => {
  const active = ['delegate', 'delegator'];
  const settings = [{
    key: 'supervisor_closure_delegation:delegator',
    value: {projects: {'project-1': true}},
  }];
  const delegated = delegatedSupervisorsForProject(
    active.filter(uid => uid !== 'delegate'), settings, 'project-1',
  );
  const targets = specialtyClosureTargets(
    active,
    [{uid:'delegate', specialties:['plumbing']}, {uid:'delegator', specialties:['electrical']}],
    ['plumbing','electrical'],
    'delegate',
    [...delegated],
  );
  assert.deepEqual(targets, ['delegate','delegator']);
  const plan = applySpecialtyClosure(active, [], targets, 'delegate', 'تم الإصلاح', [
    {description:'إصلاح المشكلة',status:'تم'},
  ]);
  assert.deepEqual(plan.active, []);
  assert.equal(plan.final, true);
});


test('any supervisor in the project can close an unassigned ticket when an active assignee enabled project delegation', () => {
  const active = ['delegator', 'other-assignee'];
  const settings = [{
    key: 'supervisor_closure_delegation:delegator',
    value: {projects: {'project-1': true}},
  }];
  const delegated = delegatedSupervisorsForProject(active, settings, 'project-1');
  const targets = specialtyClosureTargets(
    active,
    [{uid:'delegator', specialties:['electrical']}, {uid:'other-assignee', specialties:['plumbing']}],
    ['electrical', 'plumbing'],
    'project-supervisor-not-assigned',
    [...delegated],
  );
  assert.deepEqual(targets, ['delegator', 'project-supervisor-not-assigned']);
  const plan = applySpecialtyClosure(active, [], targets, 'project-supervisor-not-assigned', 'تم الإصلاح', [
    {description:'إصلاح المشكلة',status:'تم'},
  ]);
  assert.deepEqual(plan.active, ['other-assignee']);
  assert.equal(plan.final, false);
  assert.ok(plan.history.some(row => row.supervisorUid === 'project-supervisor-not-assigned' && row.completedByUid === 'project-supervisor-not-assigned'));
});
