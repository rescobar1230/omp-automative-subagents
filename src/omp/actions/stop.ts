import {
  CoordinationError,
  readImplementation,
  reconcileShutdown,
  requestStop,
  type ImplementationState,
  type ShutdownEvidenceInput,
} from "../../core/coordination.ts";
import { projectStatus, type ImplementationStatus } from "../../core/projection.ts";
import { classifyCaller, ownerAgentTarget } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolResult } from "../host.ts";
import { listImplementationIds } from "../registry.ts";
import { coordinationErrorResult } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";

/** The one `write` the supervisor issues to deliver a stop (brief invariant 4). */
export interface StopInstruction {
  tool: "write";
  path: string;
  content: string;
}

const IMPLEMENTATION_ID_LENGTH = 64;

/**
 * The fixed id suffixes of a Blueprint run (Blueprint #36):
 * `blueprint-<slug>-<suffix>`. `<N>` stands for one or more digits. This list
 * drives the run matcher, the shortest-suffix slug bound, and their docs.
 */
export const RUN_ID_SUFFIX_FORMS = [
  "plan",
  "s<N>-manager",
  "s<N>-u<NN>",
  "s<N>-amendment-q<N>",
  "s<N>-final-inspection",
] as const;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The shortest concrete suffix (`-plan`, including its hyphen). */
const SHORTEST_RUN_ID_SUFFIX = `-${RUN_ID_SUFFIX_FORMS.map((form) => form.replace(/<N+>/g, "1")).reduce(
  (shortest, form) => (form.length < shortest.length ? form : shortest),
)}`;

/** A slug cannot exceed the length whose shortest run id still fits. */
const MAX_RUN_SLUG_LENGTH = IMPLEMENTATION_ID_LENGTH - "blueprint-".length - SHORTEST_RUN_ID_SUFFIX.length;

const RUN_ID_SUFFIX_PATTERN = RUN_ID_SUFFIX_FORMS.map((form) =>
  escapeRegExp(form).replace(/<N+>/g, "\\d+"),
).join("|");

/**
 * A slug must start alphanumeric and use only implementation-id characters
 * (core `IMPLEMENTATION_ID_RE`). At least one run id must fit the
 * 64-character implementation-id limit, so the slug is bounded by the shortest
 * suffix in `RUN_ID_SUFFIX_FORMS` (`-plan`).
 */
function assertRunSlug(run: unknown): asserts run is string {
  if (typeof run !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(run)) {
    throw new CoordinationError(
      "invalid",
      "subagent_handover stop `run` must be a Blueprint slug: A-Z a-z 0-9 . _ - (must start alphanumeric).",
    );
  }
  if (run.length > MAX_RUN_SLUG_LENGTH) {
    throw new CoordinationError(
      "invalid",
      `subagent_handover stop \`run\` is too long: a slug of at most ${MAX_RUN_SLUG_LENGTH} characters is needed ` +
        `for its shortest implementation id (blueprint-<slug>${SHORTEST_RUN_ID_SUFFIX}) to fit ` +
        `${IMPLEMENTATION_ID_LENGTH} characters.`,
    );
  }
}

/**
 * The fixed owner message. omp has no pane send: the supervisor relays it with
 * `write agent://<owner>`, and the owner relays the stop to each running worker
 * (B1 allows one `write agent://<worker>` per run while fenced).
 */
function stopMessage(state: ImplementationState, workerPaths: string[]): string {
  const stop = state.execution.stop!;
  const workers = workerPaths.length
    ? `Tell each running worker to stop and preserve its work, exactly once each: ${workerPaths
        .map((path) => `write ${path}`)
        .join(", ")}. A worker shutdown is not a new task.`
    : "No running workers are registered.";
  return (
    `STOP REQUESTED for implementation "${state.implementationId}" by supervisor ${stop.supervisorSessionId} ` +
    `at ${new Date(stop.requestedAt).toISOString()}` +
    (stop.reason ? `. Reason: ${stop.reason}` : "") +
    `. Durable stop intent is recorded: no new dispatch, worker resume, integration, or handover progression is authorized. ` +
    `${workers} Preserve dirty files and unintegrated work; do not clean up, retry, or start new work. Then end your turn.`
  );
}

/** Core validates these bounded, supervisor-supplied references. */
function shutdownEvidence(params: Record<string, unknown>): ShutdownEvidenceInput {
  return {
    ...(params.candidates !== undefined ? { candidates: params.candidates as ShutdownEvidenceInput["candidates"] } : {}),
    ...(params.dirty_worktrees !== undefined
      ? { dirtyWorktrees: params.dirty_worktrees as ShutdownEvidenceInput["dirtyWorktrees"] }
      : {}),
    ...(params.check_gaps !== undefined ? { checkGaps: params.check_gaps as string[] } : {}),
    ...(params.review_gaps !== undefined ? { reviewGaps: params.review_gaps as string[] } : {}),
  };
}

interface ImplementationStopOutcome {
  implementationId: string;
  created: boolean;
  instruction: StopInstruction | null;
  workersToStop: string[];
  snapshot: ImplementationStatus;
  lines: string[];
}

/** The per-implementation result projection shared by both stop entry points. */
function stopDetail(outcome: ImplementationStopOutcome) {
  return {
    status: outcome.created ? "stop-requested" : "stop-preserved",
    created: outcome.created,
    instruction: outcome.instruction,
    workersToStop: outcome.workersToStop,
    ...outcome.snapshot,
  };
}

/**
 * The exact per-implementation stop semantics (slice A2). Both the single
 * `stop` and the run-wide `stop` call this, so their durable state, manifest,
 * and supervisor instruction are identical.
 */
function stopOne(
  implementationId: string,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
  evidence: ShutdownEvidenceInput,
): ImplementationStopOutcome {
  const coordinationDir = runtime.coordinationDir;
  const existing = readImplementation(coordinationDir, implementationId);
  if (!existing) throw new CoordinationError("not-found", `No managed implementation "${implementationId}".`);
  if (classifyCaller(ctx, existing) !== "supervisor") {
    throw new CoordinationError(
      "forbidden",
      `Only the supervisor session of implementation "${implementationId}" may stop it; nothing was changed.`,
    );
  }
  const stopped = requestStop({
    coordinationDir,
    implementationId,
    supervisorSessionId: ctx.sessionManager.getSessionId(),
    supervisorSessionFile: ctx.sessionManager.getSessionFile() ?? null,
    isSubagentProcess: false,
    ...(typeof params.reason === "string" && params.reason ? { reason: params.reason } : {}),
    ...(Object.keys(evidence).length > 0 ? { evidence } : {}),
  });

  // Only a newly created stop issues the instruction; a repeat never does.
  const workerPaths = Object.values(stopped.state.workers)
    .filter((worker) => worker.status === "running")
    .map((worker) => `agent://${worker.workerId}`);
  const owner = stopped.state.owner;
  const instruction: StopInstruction | null =
    stopped.created && owner
      ? {
          tool: "write",
          path: ownerAgentTarget(owner),
          content: stopMessage(stopped.state, workerPaths),
        }
      : null;

  const reconciliation = reconcileShutdown({ coordinationDir, implementationId });
  const snapshot = projectStatus(reconciliation.state);
  const accounting = snapshot.execution.shutdownAccounting;
  const lines: string[] = [
    stopped.created
      ? `Durable stop recorded for implementation "${implementationId}".`
      : `Stop already recorded for implementation "${implementationId}"; the original provenance and timestamp are preserved and no new instruction is issued.`,
  ];
  if (instruction) {
    lines.push(
      `Send this exact message once with \`${instruction.tool} ${instruction.path}\`:`,
      instruction.content,
    );
  } else if (stopped.created) {
    lines.push("The implementation has no owner, so there is no one to message.");
  }
  if (accounting) {
    const unresolved = accounting.unresolved;
    lines.push(
      `Worker accounting is ${accounting.kind}` +
        (unresolved.length
          ? ` (${accounting.unresolvedCount} unresolved: ${unresolved
              .map((entry) => `${entry.name} [${entry.disposition}]`)
              .join(", ")}).`
          : " (all workers have terminal evidence)."),
    );
    lines.push(
      accounting.projection.freshness === "current"
        ? `Shutdown manifest projection is current at ${accounting.projection.path} (registry revision ${accounting.projection.registryRevision}).`
        : `Shutdown manifest projection is ${accounting.projection.freshness}` +
            (accounting.projection.error ? ` (${accounting.projection.error})` : "") +
            ` at ${accounting.projection.path}; durable worker accounting remains in the registry.`,
    );
  }
  if (reconciliation.projectionError) {
    lines.push(`The shutdown manifest projection could not be written: ${reconciliation.projectionError}.`);
  }
  lines.push(
    "Accounting completes only on terminal worker evidence; the stop does not kill the owner or cancel already-running tools. " +
      "A restart requires fresh explicit supervisor authorization referencing a renewed mandate.",
  );
  return {
    implementationId,
    created: stopped.created,
    instruction,
    workersToStop: instruction ? workerPaths : [],
    snapshot,
    lines,
  };
}

/**
 * Run-wide stop (Blueprint #36, E3): one supervisor call applies the
 * per-implementation stop to every implementation of the run. Matching is the
 * exact id scheme `blueprint-<slug>-<suffix>` for every entry of
 * `RUN_ID_SUFFIX_FORMS`; a longer slug that merely starts with the same text
 * belongs to another run. The whole call is refused before any write when a
 * matching implementation is not supervised by this session.
 */
async function stopRun(
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
): Promise<ToolResult> {
  const coordinationDir = runtime.coordinationDir;
  if (params.implementation !== undefined) {
    throw new CoordinationError("invalid", "subagent_handover stop takes `implementation` or `run`, not both.");
  }
  const run = params.run;
  assertRunSlug(run);
  const prefix = `blueprint-${run}`;
  const escaped = run.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const runId = new RegExp(`^blueprint-${escaped}-(?:${RUN_ID_SUFFIX_PATTERN})$`);
  const implementationIds = listImplementationIds(coordinationDir).filter((id) => runId.test(id));
  if (!implementationIds.length) {
    throw new CoordinationError("not-found", `No managed implementations match run "${run}"; nothing was changed.`);
  }
  const foreign: string[] = [];
  for (const implementationId of implementationIds) {
    const state = readImplementation(coordinationDir, implementationId);
    if (!state || classifyCaller(ctx, state) !== "supervisor") foreign.push(implementationId);
  }
  if (foreign.length) {
    throw new CoordinationError(
      "forbidden",
      `Run stop "${run}" covers implementations this session does not supervise: ${foreign.join(", ")}. Nothing was changed.`,
    );
  }

  const evidence = shutdownEvidence(params);
  const outcomes = implementationIds.map((implementationId) =>
    stopOne(implementationId, params, ctx, runtime, evidence),
  );
  const created = outcomes.some((outcome) => outcome.created);
  const lines: string[] = [`Run-wide stop for "${prefix}" covers ${outcomes.length} implementation(s).`];
  for (const outcome of outcomes) {
    lines.push("", `=== ${outcome.implementationId} ===`, ...outcome.lines);
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      status: created ? "run-stop-requested" : "run-stop-preserved",
      run,
      prefix,
      created,
      implementations: outcomes.map((outcome) => ({
        implementation: outcome.implementationId,
        ...stopDetail(outcome),
      })),
    },
  };
}

export const stop: ActionHandler = async (params, ctx, runtime) => {
  try {
    if (params.run !== undefined) return await stopRun(params, ctx, runtime);
    const implementationId = params.implementation;
    if (typeof implementationId !== "string" || !implementationId) {
      throw new CoordinationError(
        "invalid",
        "subagent_handover stop requires `implementation` or `run`.",
      );
    }
    const outcome = stopOne(implementationId, params, ctx, runtime, shutdownEvidence(params));
    return {
      content: [{ type: "text", text: outcome.lines.join("\n") }],
      details: stopDetail(outcome),
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
