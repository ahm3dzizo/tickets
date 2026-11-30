export function canEditTicketSupervisors(
  role: string,
  actorUid: string,
  activeAssignedSupervisorIds: string[],
): boolean {
  return role !== 'supervisor' || activeAssignedSupervisorIds.includes(actorUid);
}
