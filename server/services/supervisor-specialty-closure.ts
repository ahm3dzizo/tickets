import type {Closure} from './ticket-closure-plan.js';

export type SupervisorCoverage = {
  uid: string;
  specialties: string[];
};

/**
 * Resolve which assigned supervisor roles are completed by a supervisor's
 * work. Responsibility is specialty-based, not one independent role per user:
 * one eligible supervisor completes every specialty they cover, and that
 * completion also satisfies every peer assigned to the same specialty.
 */
export function specialtyClosureTargets(
  activeUids: string[],
  coverage: SupervisorCoverage[],
  requiredSpecialties: string[],
  actorUid: string,
  delegatedUids: string[] = [],
): string[] {
  const active = new Set(activeUids);
  const byUid = new Map(coverage.map(row => [row.uid, new Set(row.specialties)]));
  const actorSpecialties = byUid.get(actorUid) || new Set<string>();
  const required = new Set(requiredSpecialties);
  const completed = new Set<string>();

  // The actor always completes their own assigned responsibility.
  if (active.has(actorUid)) completed.add(actorUid);

  // A project delegation is a standing authorization for any supervisor in
  // that project to complete the delegator's ticket, even when the delegate
  // was not originally assigned to it. The caller has already verified that
  // the actor is a supervisor and a member of the ticket's project.
  const actingAsProjectDelegate = delegatedUids.length > 0;
  for (const uid of delegatedUids) if (active.has(uid)) completed.add(uid);
  if (actingAsProjectDelegate) completed.add(actorUid);

  // The acting supervisor completes all required specialties they cover.
  const covered = [...required].filter(key => actorSpecialties.has(key));
  for (const specialty of covered) {
    for (const uid of active) {
      if (byUid.get(uid)?.has(specialty)) completed.add(uid);
    }
  }

  // A supervisor assigned to this ticket must be authorized for at least one
  // required specialty, either directly or as an approved substitute.
  if (!completed.has(actorUid)) throw new Error('SUPERVISOR_NOT_ACTIVE');
  const targets = activeUids.filter(uid => completed.has(uid));
  // Keep an audit-history entry for the delegate who actually performed the
  // work, even though they were not an active assignee on this ticket.
  if (actingAsProjectDelegate && !targets.includes(actorUid)) targets.push(actorUid);
  return targets;
}

export function applySpecialtyClosure(
  activeUids: string[],
  history: Closure[],
  targets: string[],
  actorUid: string,
  notes: string,
  items: Closure['items'],
) {
  const targetSet = new Set(targets);
  const nextHistory = [
    ...history.filter(row => !targetSet.has(row.supervisorUid)),
    ...targets.map(supervisorUid => ({
      supervisorUid,
      completedByUid: actorUid,
      completedAt: new Date().toISOString(),
      notes: supervisorUid === actorUid ? notes : 'تم إنهاء مسؤولية التخصص بواسطة مشرف مختص أو مفوّض',
      items,
    })),
  ];
  const active = activeUids.filter(uid => !targetSet.has(uid));
  return {active, history: nextHistory, final: active.length === 0, changed: targets.length > 0};
}
