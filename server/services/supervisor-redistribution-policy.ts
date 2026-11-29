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
