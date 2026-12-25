import { normalizeHeading, sectionsOf, type BriefSection } from "./succession-brief.ts";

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

/** The six `##` headings a ticket owner's brief carries, in order. */
export const TICKET_OWNER_BRIEF_SECTIONS: readonly string[] = [
  "Done",
  "In progress",
  "Failed attempts and why",
  "Decisions",
  "Open review findings",
  "Next step",
];

/**
 * The request paragraph every route gives a ticket owner (Spec #108 stories 2,
 * 3): the six `##` headings in order, the `None.` rule, and uncommitted
 * worktree changes under `In progress`. The owner writes the brief itself; no
 * scribe is used.
 */
export function ticketOwnerBriefRequest(): string {
  const headings = TICKET_OWNER_BRIEF_SECTIONS.map((section) => `\`## ${section}\``).join(", ");
  return (
    `Write your brief with exactly these six \`##\` headings, in order: ${headings}. ` +
    `A section with nothing to report holds \`None.\`; never leave a section empty. ` +
    `Include any uncommitted worktree changes under \`In progress\`. ` +
    `You write the brief yourself; no scribe is used.`
  );
}

/**
 * One fault in a ticket owner's brief (D5). `extra` covers a non-required
 * level-two heading and each repeat of a required heading (the first occurrence
 * is the section); `missing` a required heading that is absent; `misplaced` a
 * present required heading outside the longest in-order run of first
 * occurrences by required-list index; `empty` a first-occurrence section whose
 * body has no non-whitespace text (`None.` is non-empty). `section` carries the
 * required section's canonical text for `missing`, `misplaced` and `empty`, and
 * the normalized heading for `extra`.
 */
export type TicketOwnerBriefFault =
  | { kind: "missing"; section: string }
  | { kind: "extra"; section: string }
  | { kind: "misplaced"; section: string }
  | { kind: "empty"; section: string };

/**
 * Check a ticket owner's brief against the six `##` sections in order (D5).
 * Matching uses the shared heading rules; preamble text before the first
 * level-two heading is allowed, and `###` or deeper headings are body text.
 * Every fault is returned in one result, ordered missing, extra, misplaced,
 * empty; missing, misplaced and empty follow required-list order and extra
 * follows document order.
 */
export function checkTicketOwnerBrief(
  markdown: string,
): { ok: true } | { ok: false; faults: TicketOwnerBriefFault[] } {
  const sections = sectionsOf(markdown);
  const required = TICKET_OWNER_BRIEF_SECTIONS.map(normalizeHeading);
  const requiredSet = new Set(required);
  const extra: TicketOwnerBriefFault[] = [];
  const first = new Map<string, BriefSection>();
  const firstOrder: string[] = [];
  const seen = new Set<string>();
  for (const section of sections) {
    if (!requiredSet.has(section.heading) || seen.has(section.heading)) {
      extra.push({ kind: "extra", section: section.heading });
      continue;
    }
    seen.add(section.heading);
    first.set(section.heading, section);
    firstOrder.push(section.heading);
  }

  const missing = TICKET_OWNER_BRIEF_SECTIONS.filter(
    (section) => !first.has(normalizeHeading(section)),
  ).map((section): TicketOwnerBriefFault => ({ kind: "missing", section }));

  // Longest in-order run of the first occurrences, by required-list index.
  const sequence = firstOrder.map((heading) => required.indexOf(heading));
  const lengths = sequence.map(() => 1);
  const previous = sequence.map(() => -1);
  let bestEnd = -1;
  for (let i = 0; i < sequence.length; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (sequence[j]! < sequence[i]! && lengths[j]! + 1 > lengths[i]!) {
        lengths[i] = lengths[j]! + 1;
        previous[i] = j;
      }
    }
    if (bestEnd === -1 || lengths[i]! > lengths[bestEnd]!) bestEnd = i;
  }
  const inOrder = new Set<string>();
  for (let index = bestEnd; index !== -1; index = previous[index]!) {
    inOrder.add(firstOrder[index]!);
  }
  const misplaced = TICKET_OWNER_BRIEF_SECTIONS.filter((section) => {
    const heading = normalizeHeading(section);
    return first.has(heading) && !inOrder.has(heading);
  }).map((section): TicketOwnerBriefFault => ({ kind: "misplaced", section }));

  const empty = TICKET_OWNER_BRIEF_SECTIONS.filter((section) => {
    const found = first.get(normalizeHeading(section));
    return found !== undefined && found.body.trim() === "";
  }).map((section): TicketOwnerBriefFault => ({ kind: "empty", section }));

  const faults = [...missing, ...extra, ...misplaced, ...empty];
  return faults.length === 0 ? { ok: true } : { ok: false, faults };
}
