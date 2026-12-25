/**
 * Ticket-owner agent names. "Ticket owner" here means a managed owner whose
 * durable lease names the agent `mp-ticket-opus` or `mp-ticket-sonnet`. The
 * lease decides, as it does for automatic handover today.
 */
export const TICKET_OWNER_AGENTS: readonly string[] = ["mp-ticket-opus", "mp-ticket-sonnet"];

/** True only when the durable owner lease's agent names a ticket owner. */
export function isTicketOwnerAgent(agent: string | null | undefined): agent is string {
  return typeof agent === "string" && TICKET_OWNER_AGENTS.includes(agent);
}
