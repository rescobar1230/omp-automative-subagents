/**
 * Succession brief (Spec #44 stories 15, 17, 18, 20, 24, 25; Spec #74 stories
 * 7–10): where the brief and the per-implementation snapshots live, the
 * sections a managed or plain brief must carry, and the snapshot writer that
 * feeds the succession scribe.
 *
 * Everything lives under `<coordinationDir>/successions/<chain>/<term>/`;
 * nothing here writes into the repository. The snapshot writer also removes
 * stale snapshots of implementations this attempt no longer prepares, and it
 * only ever deletes inside that term's `implementations` directory.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { isImplementationId, type ImplementationState } from "../core/coordination.ts";
import {
  readSuccessionRecord,
  successionTermDir,
  type SuccessionForm,
  type SuccessionRecord,
} from "../core/succession.ts";

/**
 * The five `##` headings a managed succession brief must carry, in order.
 * `checkBrief` compares case- and whitespace-insensitively but keeps this
 * sequence.
 */
export const BRIEF_SECTIONS: readonly string[] = [
  "Role",
  "Implementations",
  "Open user Approvals and conversation",
  "Pending stop deliveries, integration and push work",
  "Next step",
];

/** The eleven Checkpoint-note `##` headings of a plain succession brief, in order (story 7). */
export const CHECKPOINT_BRIEF_SECTIONS: readonly string[] = [
  "What exists now",
  "What changed",
  "What we learned",
  "Corrections",
  "Spend",
  "Time",
  "ETA was / now",
  "Acceptance check",
  "Decisions made",
  "Questions for you",
  "Next Stage",
];

/** `<coordinationDir>/successions/<chain>/<term>/brief.md`. */
export function briefPath(coordinationDir: string, chain: string, term: number): string {
  return join(successionTermDir(coordinationDir, chain, term), "brief.md");
}

/** `<coordinationDir>/successions/<chain>/<term>/implementations`. */
export function snapshotDir(coordinationDir: string, chain: string, term: number): string {
  return join(successionTermDir(coordinationDir, chain, term), "implementations");
}

/** Normalize a heading for comparison: strip trailing `#`s, collapse whitespace, lowercase. */
export function normalizeHeading(text: string): string {
  return text.replace(/\s+#+\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** One level-two (`##`) section: its normalized heading and body text. */
export interface BriefSection {
  heading: string;
  /** Lines after the heading line up to the next level-two heading, joined with `\n`. */
  body: string;
}

/**
 * Level-two (`##`) sections in document order. A body is the lines after its
 * heading line up to the next level-two heading, joined with `\n` (line endings
 * are normalized, so CRLF becomes LF). Preamble text and `###` or deeper
 * headings are not sections; deeper headings remain in the body.
 */
export function sectionsOf(markdown: string): BriefSection[] {
  const sections: BriefSection[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    // Exactly `##`: `#` and `###` headings are not brief sections.
    const match = /^\s{0,3}##(?!#)\s+(.*)$/.exec(line);
    if (match) {
      if (current) sections.push({ heading: current.heading, body: current.lines.join("\n") });
      current = { heading: normalizeHeading(match[1]!), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push({ heading: current.heading, body: current.lines.join("\n") });
  return sections;
}

/**
 * Check that the brief carries exactly the required `##` headings of its form,
 * in order, with no other `##` heading (D31): the five supervisor sections for
 * a managed attempt, the eleven Checkpoint-note sections for a plain one.
 * Missing sections are reported in that form's list order; an extra or repeated
 * `##` heading is reported in `unexpected`. When every heading is present but
 * out of order, the refusal names the one section the forward scan could not
 * place.
 */
export function checkBrief(
  markdown: string,
  form: SuccessionForm,
): { ok: true } | { ok: false; missing: string[]; unexpected?: string[] } {
  const sections = form === "plain" ? CHECKPOINT_BRIEF_SECTIONS : BRIEF_SECTIONS;
  const headings = sectionsOf(markdown).map((section) => section.heading);
  const required = new Set(sections.map(normalizeHeading));
  const present = new Set(headings);
  const counts = new Map<string, number>();
  for (const heading of headings) counts.set(heading, (counts.get(heading) ?? 0) + 1);
  const unexpected = headings.filter(
    (heading) => !required.has(heading) || (counts.get(heading) ?? 0) > 1,
  );
  const missing = sections.filter((section) => !present.has(normalizeHeading(section)));
  if (missing.length > 0) {
    return { ok: false, missing, ...(unexpected.length > 0 ? { unexpected } : {}) };
  }
  if (unexpected.length > 0) return { ok: false, missing: [], unexpected };
  let next = 0;
  for (const heading of headings) {
    if (next < sections.length && heading === normalizeHeading(sections[next]!)) {
      next += 1;
    }
  }
  if (next === sections.length) return { ok: true };
  // Every heading is present, but one appears out of order: name the section
  // the forward scan could not find at its expected position.
  return { ok: false, missing: [sections[next]!] };
}

/** The owner checkpoint an implementation's handover produced, if any. */
export function implementationCheckpointPath(state: ImplementationState): string | null {
  return (
    state.owner?.ready?.checkpointPath ??
    state.handover?.checkpointPath ??
    state.handover?.readyAck?.checkpointPath ??
    null
  );
}

function owedLine(state: ImplementationState): string {
  const handover = state.handover;
  if (handover?.phase === "prepared") {
    return `Owed: commit handover ${handover.id}, then issue its task call.`;
  }
  return "Owed: identity only (no owner commit).";
}

function snapshotText(state: ImplementationState, statusText: string): string {
  return [
    `# Implementation ${state.implementationId}`,
    "",
    statusText.trimEnd(),
    "",
    `Handover: ${state.handover?.id ?? "none"}`,
    `Checkpoint: ${implementationCheckpointPath(state) ?? "none"}`,
    owedLine(state),
    "",
  ].join("\n");
}

/**
 * Write one snapshot per supervised implementation under the attempt's term
 * directory. A re-armed attempt overwrites its files; a snapshot whose
 * implementation is absent from `states` is removed, and nothing outside the
 * term's `implementations` directory is touched. Returns the written paths in
 * `states` order.
 */
export function writeImplementationSnapshots(params: {
  coordinationDir: string;
  chain: string;
  term: number;
  states: ImplementationState[];
  statusText(state: ImplementationState): string;
}): string[] {
  const dir = snapshotDir(params.coordinationDir, params.chain, params.term);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const ids = new Set<string>();
  for (const state of params.states) {
    ids.add(state.implementationId);
    const path = join(dir, `${state.implementationId}.md`);
    writeFileSync(path, snapshotText(state, params.statusText(state)), "utf8");
    written.push(path);
  }
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".md")) continue;
    const implementationId = name.slice(0, -".md".length);
    if (ids.has(implementationId)) continue;
    rmSync(join(dir, name), { force: true });
  }
  return written;
}

/** One chain record, at the chain id read from its directory. */
export interface BriefingRecord {
  chain: string;
  record: SuccessionRecord;
}

/**
 * Every chain whose attempt is `briefing`, in chain-id order. The by-session
 * index is not a chain. A corrupt record throws (fail closed); callers decide
 * whether to block or log.
 */
export function listBriefingRecords(coordinationDir: string): BriefingRecord[] {
  const root = join(coordinationDir, "successions");
  if (!existsSync(root)) return [];
  const found: BriefingRecord[] = [];
  for (const chain of readdirSync(root).sort()) {
    if (chain === "by-session" || !isImplementationId(chain)) continue;
    const record = readSuccessionRecord(coordinationDir, chain);
    if (record?.succession?.state === "briefing") found.push({ chain, record });
  }
  return found;
}

/**
 * The chain whose attempt has bound this scribe session: `sessionFile` matches
 * and, when recorded, the omp agent id matches too. The fence keeps the bound
 * session even after the attempt leaves `briefing`, so a scribe can never
 * mutate anything but its own brief.
 */
export function findBoundScribe(
  coordinationDir: string,
  agentId: string,
  sessionFile: string,
): BriefingRecord | null {
  const root = join(coordinationDir, "successions");
  if (!existsSync(root)) return null;
  for (const chain of readdirSync(root).sort()) {
    if (chain === "by-session" || !isImplementationId(chain)) continue;
    const record = readSuccessionRecord(coordinationDir, chain);
    const scribe = record?.succession?.scribe;
    if (!scribe?.sessionFile) continue;
    if (resolve(scribe.sessionFile) !== resolve(sessionFile)) continue;
    if (scribe.agentId !== null && scribe.agentId !== agentId) continue;
    return { chain, record: record! };
  }
  return null;
}
