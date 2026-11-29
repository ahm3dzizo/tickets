export const REDISTRIBUTABLE_TICKET_STATUSES = [
  "open",
  "in_progress",
  "pending",
  "waiting",
  "contractor",
  "note",
] as const;

export type RedistributableTicketStatus = typeof REDISTRIBUTABLE_TICKET_STATUSES[number];

export function isRedistributableTicketStatus(status: string): status is RedistributableTicketStatus {
  return (REDISTRIBUTABLE_TICKET_STATUSES as readonly string[]).includes(status);
}


export type SupervisorAssignmentCandidate = {
  uid: string;
  displayName: string;
  disabled?: boolean;
  onLeave?: boolean;
  specialtiesRef?: { key: string }[];
  substituteFor?: { specialtiesRef?: { key: string }[] }[];
};

export type MatchedSupervisorAssignment = {
  id: string;
  name: string;
  specialties: string[];
};

function uniqueSpecialtyKeys(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values
    .filter((value): value is string => typeof value === "string")
    .map(value => value.trim())
    .filter(Boolean))];
}

function candidateSpecialties(candidate: SupervisorAssignmentCandidate): string[] {
  const direct = candidate.specialtiesRef?.map(item => item.key) ?? [];
  const substitute = candidate.substituteFor?.flatMap(
    relation => relation.specialtiesRef?.map(item => item.key) ?? []
  ) ?? [];
  const all = uniqueSpecialtyKeys([...direct, ...substitute]);
  return all.length ? all : ["general"];
}

/**
 * Assign a ticket to every active supervisor in the same project who matches
 * at least one required specialty (directly or through a substitute relation).
 * No ranking, alphabetical preference, or one-supervisor-per-specialty choice.
 */
export function selectAllMatchingSupervisors(
  candidates: SupervisorAssignmentCandidate[],
  requiredSpecialties: string[],
): { supervisors: MatchedSupervisorAssignment[]; missingSpecialties: string[] } {
  const required = uniqueSpecialtyKeys(requiredSpecialties);
  const available = candidates
    .filter(candidate => candidate.uid && !candidate.disabled && !candidate.onLeave)
    .map(candidate => ({
      id: candidate.uid,
      name: candidate.displayName,
      specialties: candidateSpecialties(candidate),
    }));

  const covered = new Set<string>();
  const supervisors = available.filter(supervisor => {
    const matches = supervisor.specialties.some(specialty => required.includes(specialty));
    if (matches) supervisor.specialties.forEach(specialty => {
      if (required.includes(specialty)) covered.add(specialty);
    });
    return matches;
  });

  return {
    supervisors,
    missingSpecialties: required.filter(specialty => !covered.has(specialty)),
  };
}
