/**
 * Project pages may request the full project ticket list for a supervisor.
 * The caller must be a supervisor who is already a member of the requested project.
 * Ordinary ticket-list requests intentionally keep their personal assignment scope.
 */
export function canViewAllProjectTickets(
  role: string,
  requestedScope: string | undefined,
  projectId: string | undefined,
  userProjectIds: string[],
): boolean {
  return role === "supervisor"
    && requestedScope === "project"
    && Boolean(projectId)
    && userProjectIds.includes(projectId!);
}
