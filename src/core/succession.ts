/**
 * Supervisor succession record: who the supervisor is for one supervisor chain.
 *
 * One file per chain lives at `<coordinationDir>/successions/<chain>/record.json`
 * and every read-modify-write runs under that chain's exclusive lock, shared
 * with the implementation registry through `lock.ts`. Two chains on one
 * coordination directory never share a record, so authority is decided by one
 * locked write and a crash mid-succession cannot split it between two
 * supervisors.
 *
 * A chain starts at term 1 naming one main session. The current term may issue
 * a single-use succession token; claiming it moves the chain to the claiming
 * session and advances the term by exactly one. Only the digest of the whole
 * token is stored, and a claim that finds the digest already consumed, wrong,
 * stale, or absent refuses without changing the record.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import {
  assertImplementationId,
  CoordinationError,
  coordinationPaths,
  isImplementationId,
  nodeCoordinationIo,
  type CoordinationIo,
  type ImplementationState,
} from "./coordination.ts";
import { acquireLock, type LockTarget } from "./lock.ts";

export type SuccessionState = "armed" | "preparing" | "briefing" | "launching" | "claimed" | "closed" | "failed";

/**
 * Default supervisor-succession threshold in estimated current context tokens.
 * Unset or invalid `OMP_SUCCESSION_THRESHOLD_TOKENS` keeps it; `extension.ts`
 * exports it under the ticket's public name.
 */
export const DEFAULT_SUCCESSION_THRESHOLD_TOKENS = 168_000;

export interface SupervisorTerm {
  term: number; // 1-based, advanced only by a claim
  sessionId: string;
  sessionFile: string | null;
  startedAt: number;
}

/** A handover this attempt prepared, with the owner it belongs to. */
export interface SuccessionPreparedHandover {
  implementationId: string;
  handoverId: string;
  /** `agent://` target id of the owner the checkpoint request addresses. */
  owner: string;
}

/** Brief form of an attempt, fixed at arming. */
export type SuccessionForm = "managed" | "plain";

export interface SuccessionAttempt {
  state: SuccessionState;
  fromTerm: number; // the term being succeeded
  tokenDigest: string | null; // sha256 hex of the whole token; the token itself is never stored
  updatedAt: number;
  reason: "threshold" | "command";
  /** Brief form fixed at arming; a record written before this field reads as `managed`. */
  form: SuccessionForm;
  /** When the attempt entered `preparing`; the ready timeout runs from it. */
  preparedAt: number | null;
  /**
   * When the attempt entered `briefing`; the scribe deadline also covers an
   * attempt whose scribe task call was never observed (D28).
   */
  briefingAt: number | null;
  /** `runtime.now()` when the launch issued the token; the claim deadline runs from it. */
  launchedAt: number | null;
  /**
   * The tmux pane `split-window` created for the fresh supervisor, from its
   * printed pane id; null until the launch returns it. A failed launch kills
   * this pane; after a claim the old session kills its own `$TMUX_PANE`.
   */
  pane: string | null;
  /** Handovers the claimed supervisor still owes a commit for; closed when empty. */
  owed: Array<{ implementationId: string; handoverId: string }>;
  /** Handovers this attempt prepared; never a handover another attempt or actor owns. */
  handovers: SuccessionPreparedHandover[];
  /** Implementation ids that transfer supervisor identity only (stopped or no live owner). */
  identityOnly: string[];
  /** Why the attempt failed; null while it has not failed. */
  failure: string | null;
  /** Durable step markers: each step's follow-up is sent once per attempt. */
  steps: string[];
  /**
   * The succession scribe this attempt claimed: when its task call was
   * observed (the brief deadline runs from it), the child session file and its
   * omp agent id, both bound once by the first matching session start. Null
   * until the spawn guard claims the scribe; a record written before this field
   * reads as null.
   */
  scribe: SuccessionScribe | null;
}

/**
 * The fields that identify one attempt across a concurrent claim or re-arm
 * (D29). A failure is written only while the record's attempt still carries
 * all of them.
 */
export interface SuccessionAttemptIdentity {
  state: SuccessionState;
  fromTerm: number;
  preparedAt: number | null;
  launchedAt: number | null;
  tokenDigest: string | null;
}

/** The bound succession scribe of one attempt. */
export interface SuccessionScribe {
  /** `runtime.now()` when the spawn guard observed the scribe's task call. */
  taskIssuedAt: number | null;
  sessionFile: string | null;
  agentId: string | null;
}

export interface SuccessionRecord {
  version: 1;
  chain: string;
  revision: number;
  current: SupervisorTerm;
  succession: SuccessionAttempt | null;
  /**
   * Session ids whose term a claim superseded. A claimed-away session keeps no
   * authority, so supervisor tools refuse it even when no registry names it.
   */
  supersededSessionIds: string[];
  updatedAt: number;
}

export interface SupervisorIdentity {
  sessionId: string;
  sessionFile: string | null;
}

const RECORD_VERSION = 1;
const RECORD_FILE = "record.json";
const LOCK_FILE = "record.lock";
/** 32 random bytes, base64url. */
const TOKEN_SECRET_LENGTH = 43;
const TOKEN_SECRET_RE = new RegExp(`^[A-Za-z0-9_-]{${TOKEN_SECRET_LENGTH}}$`);
/** Index of supervisor session id digest to the chain it heads; not a chain. */
const SESSION_INDEX_DIR = "by-session";
/**
 * The fresh supervisor must claim within this time of `split-window`
 * (Spec #44 "Timeouts", decision D9). Measured from the attempt's `launchedAt`;
 * a claim at or past it is refused with no state change.
 */
export const SUCCESSION_CLAIM_TIMEOUT_MS = 120_000;

const SUCCESSION_STATES: readonly SuccessionState[] = [
  "armed",
  "preparing",
  "briefing",
  "launching",
  "claimed",
  "closed",
  "failed",
];

function corrupt(message: string): CoordinationError {
  return new CoordinationError("corrupt", `Succession record: ${message}`, { recoverable: false });
}

function invalid(message: string): CoordinationError {
  return new CoordinationError("invalid", message, { recoverable: false });
}

/**
 * `<coordinationDir>/successions`; validating the root through
 * `coordinationPaths` reuses the registry's absolute-path rule.
 */
function successionRoot(coordinationDir: string): string {
  coordinationPaths(coordinationDir, "successions");
  return join(coordinationDir, "successions");
}

export function successionChainDir(coordinationDir: string, chain: string): string {
  // Chain ids follow the implementation-id character rules.
  coordinationPaths(coordinationDir, chain);
  return join(successionRoot(coordinationDir), chain);
}

export function successionTermDir(coordinationDir: string, chain: string, term: number): string {
  if (!Number.isInteger(term) || term < 1) {
    throw invalid(`Invalid succession term ${JSON.stringify(term)}. A term is a positive integer.`);
  }
  return join(successionChainDir(coordinationDir, chain), String(term));
}

function recordPath(coordinationDir: string, chain: string): string {
  return join(successionChainDir(coordinationDir, chain), RECORD_FILE);
}

function sessionIndexDir(coordinationDir: string): string {
  return join(successionRoot(coordinationDir), SESSION_INDEX_DIR);
}

/** The index entry is named by the session id digest, never by the id itself. */
function sessionIndexPath(coordinationDir: string, sessionId: string): string {
  const digest = createHash("sha256").update(sessionId).digest("hex");
  return join(sessionIndexDir(coordinationDir), digest);
}

function readSessionIndex(coordinationDir: string, sessionId: string, io: CoordinationIo): string | null {
  const path = sessionIndexPath(coordinationDir, sessionId);
  const raw = io.readFile(path);
  if (raw == null) return null;
  const chain = raw.trim();
  if (!isImplementationId(chain)) {
    throw corrupt(`session index at ${path} names no valid chain`);
  }
  return chain;
}

/** Exclusive create: exactly one concurrent find-or-create wins for a session. */
function createSessionIndex(
  coordinationDir: string,
  sessionId: string,
  chain: string,
  io: CoordinationIo,
): boolean {
  io.ensureDir(sessionIndexDir(coordinationDir));
  return io.createExclusive(sessionIndexPath(coordinationDir, sessionId), `${chain}\n`);
}

function chainLockTarget(coordinationDir: string, chain: string): LockTarget {
  const dir = successionChainDir(coordinationDir, chain);
  return {
    dir,
    lockPath: join(dir, LOCK_FILE),
    label: `Succession record lock for chain "${chain}"`,
    staleHint: `Confirm no omp session is running, then remove successions/${chain}/record.lock manually.`,
  };
}

function serialize(record: SuccessionRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

function validateScribe(value: unknown): SuccessionScribe | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw corrupt("succession scribe is not an object");
  const scribe = value as Record<string, unknown>;
  const taskIssuedAt = scribe.taskIssuedAt ?? null;
  if (taskIssuedAt !== null && (typeof taskIssuedAt !== "number" || !Number.isFinite(taskIssuedAt))) {
    throw corrupt("succession scribe taskIssuedAt is invalid");
  }
  const sessionFile = scribe.sessionFile ?? null;
  if (sessionFile !== null && (typeof sessionFile !== "string" || !sessionFile.trim())) {
    throw corrupt("succession scribe session file is invalid");
  }
  const agentId = scribe.agentId ?? null;
  if (agentId !== null && (typeof agentId !== "string" || !agentId.trim())) {
    throw corrupt("succession scribe agent id is invalid");
  }
  return {
    taskIssuedAt: taskIssuedAt as number | null,
    sessionFile: sessionFile as string | null,
    agentId: agentId as string | null,
  };
}

function validateAttempt(value: unknown): SuccessionAttempt | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw corrupt("succession attempt is not an object");
  const attempt = value as Record<string, unknown>;
  if (typeof attempt.state !== "string" || !SUCCESSION_STATES.includes(attempt.state as SuccessionState)) {
    throw corrupt(`unknown succession state ${JSON.stringify(attempt.state)}`);
  }
  if (!Number.isInteger(attempt.fromTerm) || (attempt.fromTerm as number) < 1) {
    throw corrupt("succession fromTerm is invalid");
  }
  if (
    attempt.tokenDigest !== null &&
    (typeof attempt.tokenDigest !== "string" || !/^[0-9a-f]{64}$/.test(attempt.tokenDigest))
  ) {
    throw corrupt("succession token digest is invalid");
  }
  if (typeof attempt.updatedAt !== "number" || !Number.isFinite(attempt.updatedAt)) {
    throw corrupt("succession attempt updatedAt is invalid");
  }
  const reason = attempt.reason ?? "threshold";
  if (reason !== "threshold" && reason !== "command") {
    throw corrupt(`unknown succession reason ${JSON.stringify(attempt.reason)}`);
  }
  const form = attempt.form === undefined ? "managed" : (attempt.form as SuccessionForm);
  if (form !== "managed" && form !== "plain") {
    throw corrupt(`unknown succession form ${JSON.stringify(attempt.form)}`);
  }
  const preparedAt = attempt.preparedAt ?? null;
  if (preparedAt !== null && (typeof preparedAt !== "number" || !Number.isFinite(preparedAt))) {
    throw corrupt("succession preparedAt is invalid");
  }
  const briefingAt = attempt.briefingAt ?? null;
  if (briefingAt !== null && (typeof briefingAt !== "number" || !Number.isFinite(briefingAt))) {
    throw corrupt("succession briefingAt is invalid");
  }
  const launchedAt = attempt.launchedAt ?? null;
  if (launchedAt !== null && (typeof launchedAt !== "number" || !Number.isFinite(launchedAt))) {
    throw corrupt("succession launchedAt is invalid");
  }
  const pane = attempt.pane ?? null;
  if (pane !== null && (typeof pane !== "string" || !pane.trim())) {
    throw corrupt("succession pane is invalid");
  }
  const owedValue = attempt.owed ?? [];
  if (!Array.isArray(owedValue)) throw corrupt("succession owed commits are not an array");
  const owed: SuccessionAttempt["owed"] = owedValue.map((entry) => {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      throw corrupt("succession owed commit is not an object");
    }
    const record = entry as Record<string, unknown>;
    for (const field of ["implementationId", "handoverId"] as const) {
      if (typeof record[field] !== "string" || !(record[field] as string).trim()) {
        throw corrupt(`succession owed commit ${field} is invalid`);
      }
    }
    return {
      implementationId: record.implementationId as string,
      handoverId: record.handoverId as string,
    };
  });
  const handoversValue = attempt.handovers ?? [];
  if (!Array.isArray(handoversValue)) throw corrupt("succession handovers are not an array");
  const handovers: SuccessionPreparedHandover[] = handoversValue.map((entry) => {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      throw corrupt("succession handover entry is not an object");
    }
    const record = entry as Record<string, unknown>;
    for (const field of ["implementationId", "handoverId", "owner"] as const) {
      if (typeof record[field] !== "string" || !(record[field] as string).trim()) {
        throw corrupt(`succession handover ${field} is invalid`);
      }
    }
    return {
      implementationId: record.implementationId as string,
      handoverId: record.handoverId as string,
      owner: record.owner as string,
    };
  });
  const identityOnlyValue = attempt.identityOnly ?? [];
  if (!Array.isArray(identityOnlyValue) || identityOnlyValue.some((id) => typeof id !== "string" || !id.trim())) {
    throw corrupt("succession identityOnly ids are invalid");
  }
  const failure = attempt.failure ?? null;
  if (failure !== null && typeof failure !== "string") {
    throw corrupt("succession failure reason is invalid");
  }
  const stepsValue = attempt.steps ?? [];
  if (!Array.isArray(stepsValue) || stepsValue.some((step) => typeof step !== "string" || !step.trim())) {
    throw corrupt("succession step markers are invalid");
  }
  return {
    state: attempt.state as SuccessionState,
    fromTerm: attempt.fromTerm as number,
    tokenDigest: attempt.tokenDigest as string | null,
    updatedAt: attempt.updatedAt as number,
    reason,
    form,
    preparedAt,
    briefingAt,
    launchedAt,
    pane,
    owed,
    handovers,
    identityOnly: identityOnlyValue as string[],
    failure,
    steps: stepsValue as string[],
    scribe: validateScribe(attempt.scribe),
  };
}

function validateRecord(value: unknown, chain: string): SuccessionRecord {
  if (value == null || typeof value !== "object" || Array.isArray(value)) throw corrupt("not an object");
  const record = value as Record<string, unknown>;
  if (record.version !== RECORD_VERSION) {
    throw corrupt(`unsupported version ${JSON.stringify(record.version)}`);
  }
  if (record.chain !== chain) {
    throw corrupt(`chain ${JSON.stringify(record.chain)} does not match "${chain}"`);
  }
  if (!Number.isInteger(record.revision) || (record.revision as number) < 0) {
    throw corrupt("revision is invalid");
  }
  if (typeof record.updatedAt !== "number" || !Number.isFinite(record.updatedAt)) {
    throw corrupt("updatedAt is invalid");
  }
  const current = record.current;
  if (current == null || typeof current !== "object" || Array.isArray(current)) {
    throw corrupt("current term is missing");
  }
  const term = current as Record<string, unknown>;
  if (!Number.isInteger(term.term) || (term.term as number) < 1) {
    throw corrupt("current term number is invalid");
  }
  if (typeof term.sessionId !== "string" || !term.sessionId.trim()) {
    throw corrupt("current term session id is missing");
  }
  if (term.sessionFile !== null && typeof term.sessionFile !== "string") {
    throw corrupt("current term session file is invalid");
  }
  if (typeof term.startedAt !== "number" || !Number.isFinite(term.startedAt)) {
    throw corrupt("current term startedAt is invalid");
  }
  const supersededSessionIds = record.supersededSessionIds ?? [];
  if (
    !Array.isArray(supersededSessionIds) ||
    supersededSessionIds.some((id) => typeof id !== "string" || !id.trim())
  ) {
    throw corrupt("superseded session ids are invalid");
  }
  return {
    version: RECORD_VERSION,
    chain,
    revision: record.revision as number,
    current: {
      term: term.term as number,
      sessionId: term.sessionId,
      sessionFile: term.sessionFile as string | null,
      startedAt: term.startedAt as number,
    },
    succession: validateAttempt(record.succession),
    supersededSessionIds: supersededSessionIds as string[],
    updatedAt: record.updatedAt as number,
  };
}

function assertIdentity(identity: SupervisorIdentity, field: string): SupervisorIdentity {
  if (typeof identity?.sessionId !== "string" || !identity.sessionId.trim()) {
    throw invalid(`${field} session id is required.`);
  }
  const sessionFile = identity.sessionFile ?? null;
  if (sessionFile !== null && typeof sessionFile !== "string") {
    throw invalid(`${field} session file must be a string or null.`);
  }
  return { sessionId: identity.sessionId, sessionFile };
}

export function createChain(params: {
  coordinationDir: string;
  supervisor: SupervisorIdentity;
  io?: CoordinationIo;
}): SuccessionRecord {
  const io = params.io ?? nodeCoordinationIo;
  const supervisor = assertIdentity(params.supervisor, "Supervisor");
  const chain = assertImplementationId(randomUUID());
  const now = io.now();
  const record: SuccessionRecord = {
    version: RECORD_VERSION,
    chain,
    revision: 1,
    current: {
      term: 1,
      sessionId: supervisor.sessionId,
      sessionFile: supervisor.sessionFile,
      startedAt: now,
    },
    succession: null,
    supersededSessionIds: [],
    updatedAt: now,
  };
  const path = recordPath(params.coordinationDir, chain);
  io.ensureDir(successionChainDir(params.coordinationDir, chain));
  if (io.exists(path)) {
    throw new CoordinationError("exists", `A succession record for chain "${chain}" already exists.`);
  }
  io.writeAtomic(path, serialize(validateRecord(record, chain)));
  // The record precedes the index: a loser of the create race that reads the
  // winner's index always finds the winner's record already written.
  if (!createSessionIndex(params.coordinationDir, supervisor.sessionId, chain, io)) {
    io.remove(path);
    throw new CoordinationError("exists", "A succession chain already exists for this supervisor session.");
  }
  return record;
}

/**
 * The chain a supervisor session heads, created at its first call. The
 * exclusive-create index makes find-or-create atomic: one concurrent call wins
 * the index and the others return its chain, so one supervisor never splits
 * authority between two chains.
 */
export function ensureChainForSession(params: {
  coordinationDir: string;
  supervisor: SupervisorIdentity;
  io?: CoordinationIo;
}): SuccessionRecord {
  const io = params.io ?? nodeCoordinationIo;
  const supervisor = assertIdentity(params.supervisor, "Supervisor");
  const { coordinationDir } = params;
  const existing = findChainForSession(coordinationDir, supervisor.sessionId, io);
  if (existing) return requireRecord(coordinationDir, existing, io);
  const indexedChain = readSessionIndex(coordinationDir, supervisor.sessionId, io);
  if (indexedChain) {
    const indexed = requireRecord(coordinationDir, indexedChain, io);
    if (indexed.current.sessionId === supervisor.sessionId) return indexed;
    // A claim writes the index before the record, so this index survived a
    // failed claim and no longer names its session's chain. Creating another
    // chain would split authority; refusing forever is also wrong, so say how
    // to clear it.
    throw staleSessionIndexConflict(coordinationDir, supervisor.sessionId, indexedChain);
  }
  try {
    return createChain({ coordinationDir, supervisor, io });
  } catch (error) {
    // A concurrent find-or-create won the index; its chain is ours too.
    if (!(error instanceof CoordinationError) || error.code !== "exists") throw error;
  }
  const chain = findChainForSession(coordinationDir, supervisor.sessionId, io);
  if (chain) return requireRecord(coordinationDir, chain, io);
  const racedChain = readSessionIndex(coordinationDir, supervisor.sessionId, io);
  if (racedChain) {
    const raced = requireRecord(coordinationDir, racedChain, io);
    if (raced.current.sessionId === supervisor.sessionId) return raced;
    throw staleSessionIndexConflict(coordinationDir, supervisor.sessionId, racedChain);
  }
  throw new CoordinationError(
    "conflict",
    "Another session won the succession chain creation race; retry the establishment.",
    { recoverable: false },
  );
}

function staleSessionIndexConflict(coordinationDir: string, sessionId: string, chain: string): CoordinationError {
  return new CoordinationError(
    "conflict",
    `The by-session index at ${sessionIndexPath(coordinationDir, sessionId)} names chain "${chain}", whose current term ` +
      "is another session. Remove that stale index file manually, then establish again.",
    { recoverable: false },
  );
}

function requireRecord(coordinationDir: string, chain: string, io: CoordinationIo): SuccessionRecord {
  const record = readSuccessionRecord(coordinationDir, chain, io);
  if (!record) {
    throw corrupt(`chain "${chain}" named by the session index has no record`);
  }
  return record;
}

export function readSuccessionRecord(
  coordinationDir: string,
  chain: string,
  io: CoordinationIo = nodeCoordinationIo,
): SuccessionRecord | null {
  const path = recordPath(coordinationDir, chain);
  if (!io.exists(path)) return null;
  const raw = io.readFile(path);
  if (raw == null) throw corrupt(`cannot be read at ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw corrupt(`is not valid JSON at ${path}`);
  }
  return validateRecord(parsed, chain);
}

/**
 * The chain whose current term names `sessionId`. The index decides where to
 * look; a session whose term a claim moved is not returned even though its old
 * index entry remains, and an index entry with no record fails closed.
 */
export function findChainForSession(
  coordinationDir: string,
  sessionId: string,
  io: CoordinationIo = nodeCoordinationIo,
): string | null {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const chain = readSessionIndex(coordinationDir, sessionId, io);
  if (!chain) return null;
  const record = requireRecord(coordinationDir, chain, io);
  return record.current.sessionId === sessionId ? chain : null;
}

/**
 * The chain in which `sessionId` was superseded by a claim. Unlike
 * `findChainForSession` this keeps naming the chain after authority moved, so
 * the old supervisor's poll can kill its pane. A session that still heads the
 * chain, or that no record lists as superseded, is not returned.
 */
export function findChainForSupersededSession(
  coordinationDir: string,
  sessionId: string,
  io: CoordinationIo = nodeCoordinationIo,
): string | null {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const chain = readSessionIndex(coordinationDir, sessionId, io);
  if (!chain) return null;
  const record = requireRecord(coordinationDir, chain, io);
  if (record.current.sessionId === sessionId) return null;
  return record.supersededSessionIds.includes(sessionId) ? chain : null;
}

/**
 * Whether a claim superseded this session's term in any chain. `establish` of a
 * new implementation has no registry to resolve, so this history is its only
 * authority evidence (story 38). A session that is some chain's current term is
 * never superseded (D13): a reclaim restores it.
 */
export function isSupersededSession(
  coordinationDir: string,
  sessionId: string,
  io: CoordinationIo = nodeCoordinationIo,
): boolean {
  if (typeof sessionId !== "string" || !sessionId.trim()) return false;
  let superseded = false;
  for (const chain of io.readDir(successionRoot(coordinationDir)).slice().sort()) {
    if (chain === SESSION_INDEX_DIR || !isImplementationId(chain)) continue;
    const record = readSuccessionRecord(coordinationDir, chain, io);
    if (!record) continue;
    if (record.current.sessionId === sessionId) return false;
    if (record.supersededSessionIds.includes(sessionId)) superseded = true;
  }
  return superseded;
}

export function mutateSuccessionRecord<T>(
  coordinationDir: string,
  chain: string,
  mutator: (record: SuccessionRecord) => { result: T; record?: SuccessionRecord },
  options: { io?: CoordinationIo } = {},
): T {
  const io = options.io ?? nodeCoordinationIo;
  const notFound = () =>
    new CoordinationError("not-found", `No succession record for chain "${chain}" in ${coordinationDir}.`, {
      recoverable: false,
    });
  // A refused mutation must not create the chain directory: check for a record
  // before the lock (whose acquisition creates its directory), then re-read
  // inside the lock so the decision is made on the locked state.
  if (!readSuccessionRecord(coordinationDir, chain, io)) throw notFound();
  const lock = acquireLock(chainLockTarget(coordinationDir, chain), io);
  try {
    const current = readSuccessionRecord(coordinationDir, chain, io);
    if (!current) throw notFound();
    const outcome = mutator(current);
    if (outcome.record) {
      // Stamped by the transaction, not the caller: one write, one revision.
      const next = outcome.record;
      next.version = RECORD_VERSION;
      next.chain = chain;
      next.revision = current.revision + 1;
      next.updatedAt = io.now();
      io.writeAtomic(recordPath(coordinationDir, chain), serialize(validateRecord(next, chain)));
    }
    return outcome.result;
  } finally {
    lock.release();
  }
}

/**
 * The supervisor of a registry: the chain's current term when `supervisorChain`
 * is set, else the legacy establishment fields.
 *
 * Called from inside the registry lock on every authority decision, so it reads
 * the succession record with plain IO and never takes the record lock. A named
 * chain whose record is missing or corrupt refuses; the legacy fields are never
 * a fallback once a chain is named.
 */
export function resolveSupervisor(
  state: Pick<
    ImplementationState,
    "coordinationDir" | "supervisorChain" | "supervisorSessionId" | "supervisorSessionFile"
  >,
  io: CoordinationIo = nodeCoordinationIo,
): SupervisorIdentity {
  if (state.supervisorChain == null) {
    return { sessionId: state.supervisorSessionId, sessionFile: state.supervisorSessionFile ?? null };
  }
  const record = readSuccessionRecord(state.coordinationDir, state.supervisorChain, io);
  if (!record) {
    throw new CoordinationError(
      "corrupt",
      `Succession record for chain "${state.supervisorChain}" is missing; supervisor authority cannot be resolved.`,
      { recoverable: false },
    );
  }
  return { sessionId: record.current.sessionId, sessionFile: record.current.sessionFile };
}

function digestToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The identity a failure pins itself to before it takes the record lock (D29). */
export function successionAttemptIdentity(attempt: SuccessionAttempt): SuccessionAttemptIdentity {
  return {
    state: attempt.state,
    fromTerm: attempt.fromTerm,
    preparedAt: attempt.preparedAt,
    launchedAt: attempt.launchedAt,
    tokenDigest: attempt.tokenDigest,
  };
}

function matchesAttemptIdentity(attempt: SuccessionAttempt, expected: SuccessionAttemptIdentity): boolean {
  return (
    attempt.state === expected.state &&
    attempt.fromTerm === expected.fromTerm &&
    attempt.preparedAt === expected.preparedAt &&
    attempt.launchedAt === expected.launchedAt &&
    attempt.tokenDigest === expected.tokenDigest
  );
}

/** Why a late `split-window` pane id was not recorded. */
export type SuccessionLaunchedPaneOutcome =
  | "recorded"
  | "unchanged"
  | "failed"
  | "replaced"
  | "claimed";

/**
 * Record the fresh pane `split-window` created, from its printed pane id. The
 * write is pinned to the launching attempt: a claim or a later attempt changes
 * the identity, so the result reports why the id was not kept. "failed" and
 * "replaced" mean the returned pane belongs to no live attempt and may be
 * killed (D32); "claimed" means it is the successor and must not be.
 */
export function recordSuccessionLaunchedPane(params: {
  coordinationDir: string;
  chain: string;
  expected: SuccessionAttemptIdentity;
  pane: string;
  io?: CoordinationIo;
}): SuccessionLaunchedPaneOutcome {
  const io = params.io ?? nodeCoordinationIo;
  const chain = assertImplementationId(params.chain);
  const pane = params.pane.trim();
  if (!pane) throw invalid("A launched succession pane id is required.");
  if (!readSuccessionRecord(params.coordinationDir, chain, io)) return "replaced";
  return mutateSuccessionRecord<SuccessionLaunchedPaneOutcome>(
    params.coordinationDir,
    chain,
    (record) => {
      const attempt = record.succession;
      if (!attempt) return { result: "replaced" };
      if (attempt.state === "failed") return { result: "failed" };
      const sameLaunch =
        attempt.fromTerm === params.expected.fromTerm &&
        attempt.launchedAt === params.expected.launchedAt &&
        attempt.tokenDigest === params.expected.tokenDigest;
      if (!sameLaunch) return { result: "replaced" };
      if (attempt.state === "claimed" || attempt.state === "closed") return { result: "claimed" };
      if (attempt.state !== "launching") return { result: "replaced" };
      if (attempt.pane === pane) return { result: "unchanged" };
      return {
        result: "recorded",
        record: { ...record, succession: { ...attempt, pane } },
      };
    },
    { io },
  );
}

/** `<chain>.<secret>`; the chain may itself contain dots, so split at the last one. */
function parseToken(token: unknown): { chain: string; digest: string } {
  if (typeof token !== "string") throw invalid("A succession token is required.");
  const separator = token.lastIndexOf(".");
  if (separator <= 0 || separator === token.length - 1) {
    throw invalid("A succession token has the form <chain>.<secret>.");
  }
  // The token is a credential: no refusal may echo any part of it, so these
  // checks never pass the presented value to an error that quotes its input.
  const chain = token.slice(0, separator);
  if (!isImplementationId(chain)) {
    throw invalid("The succession token's chain prefix is invalid.");
  }
  if (!TOKEN_SECRET_RE.test(token.slice(separator + 1))) {
    throw invalid("A succession token secret is 32 random bytes in base64url.");
  }
  return { chain, digest: digestToken(token) };
}

export function issueSuccessionToken(params: {
  coordinationDir: string;
  chain: string;
  supervisor: SupervisorIdentity;
  /** `runtime.now()` at the launch; the claim deadline runs from it. */
  launchedAt?: number | null;
  /** The old session's `$TMUX_PANE`: the pane the launch split from. */
  pane?: string | null;
  io?: CoordinationIo;
}): { token: string; record: SuccessionRecord } {
  const io = params.io ?? nodeCoordinationIo;
  const supervisor = assertIdentity(params.supervisor, "Supervisor");
  const chain = assertImplementationId(params.chain);
  const token = `${chain}.${randomBytes(32).toString("base64url")}`;
  const tokenDigest = digestToken(token);
  const issued = mutateSuccessionRecord(
    params.coordinationDir,
    chain,
    (record) => {
      if (record.current.sessionId !== supervisor.sessionId) {
        throw new CoordinationError(
          "forbidden",
          `Only the current term of chain "${chain}" may issue a succession token.`,
          { recoverable: false },
        );
      }
      const previous = record.succession;
      const next: SuccessionRecord = {
        ...record,
        succession: {
          state: "launching",
          fromTerm: record.current.term,
          tokenDigest,
          updatedAt: io.now(),
          reason: previous?.reason ?? "command",
          form: previous?.form ?? "managed",
          preparedAt: previous?.preparedAt ?? null,
          briefingAt: previous?.briefingAt ?? null,
          launchedAt: params.launchedAt ?? null,
          pane: params.pane ?? null,
          // The claim's owed commits are exactly the handovers the brief froze.
          owed: (previous?.handovers ?? []).map(({ implementationId, handoverId }) => ({
            implementationId,
            handoverId,
          })),
          handovers: previous?.handovers ?? [],
          identityOnly: previous?.identityOnly ?? [],
          failure: previous?.failure ?? null,
          steps: previous?.steps ?? [],
          scribe: previous?.scribe ?? null,
        },
      };
      return { result: next, record: next };
    },
    { io },
  );
  return { token, record: issued };
}

function claimantHeadsChain(chain: string): CoordinationError {
  return new CoordinationError(
    "conflict",
    `This session already heads succession chain "${chain}", so it cannot claim a succession token.`,
    { recoverable: false },
  );
}

export function claimSuccession(params: {
  coordinationDir: string;
  token: string;
  claimant: SupervisorIdentity;
  io?: CoordinationIo;
}): SuccessionRecord {
  const io = params.io ?? nodeCoordinationIo;
  const claimant = assertIdentity(params.claimant, "Claimant");
  const { chain, digest } = parseToken(params.token);
  return mutateSuccessionRecord(
    params.coordinationDir,
    chain,
    (record) => {
      const attempt = record.succession;
      if (!attempt) {
        throw new CoordinationError(
          "forbidden",
          `Chain "${chain}" has no succession attempt in flight.`,
          { recoverable: false },
        );
      }
      if (attempt.state === "claimed") {
        throw new CoordinationError("conflict", `The succession token for chain "${chain}" was already claimed.`);
      }
      if (attempt.state !== "launching") {
        throw new CoordinationError(
          "conflict",
          `Chain "${chain}" is "${attempt.state}", not launching, so its token cannot be claimed.`,
        );
      }
      if (attempt.fromTerm !== record.current.term) {
        throw new CoordinationError(
          "forbidden",
          `The succession attempt for chain "${chain}" was issued for an earlier term.`,
          { recoverable: false },
        );
      }
      const stored = attempt.tokenDigest ? Buffer.from(attempt.tokenDigest, "hex") : null;
      const presented = Buffer.from(digest, "hex");
      if (!stored || stored.length !== presented.length || !timingSafeEqual(stored, presented)) {
        throw new CoordinationError(
          "forbidden",
          `The succession token does not match the digest recorded for chain "${chain}".`,
          { recoverable: false },
        );
      }
      // D9: the deadline runs from `split-window`. A late claim must not move
      // authority, so it is refused before any write.
      if (
        attempt.launchedAt !== null &&
        io.now() - attempt.launchedAt >= SUCCESSION_CLAIM_TIMEOUT_MS
      ) {
        throw new CoordinationError(
          "conflict",
          `The succession token for chain "${chain}" expired: no claim arrived within ` +
            `${Math.round(SUCCESSION_CLAIM_TIMEOUT_MS / 1000)} s of its launch.`,
          { recoverable: false },
        );
      }
      // D13: one supervisor heads one chain. A claimant that already heads a
      // chain, this one included, would otherwise split authority across two.
      if (record.current.sessionId === claimant.sessionId) {
        throw claimantHeadsChain(chain);
      }
      const claimantChain = readSessionIndex(params.coordinationDir, claimant.sessionId, io);
      if (claimantChain) {
        const claimantRecord = requireRecord(params.coordinationDir, claimantChain, io);
        if (claimantRecord.current.sessionId === claimant.sessionId) {
          throw claimantHeadsChain(claimantChain);
        }
      }
      const now = io.now();
      // Register the claimant before the record write so a later establish
      // finds and reuses this chain; the record is the authority either way.
      io.ensureDir(sessionIndexDir(params.coordinationDir));
      io.writeAtomic(sessionIndexPath(params.coordinationDir, claimant.sessionId), `${chain}\n`);
      const supersededSessionIds = record.supersededSessionIds.filter((id) => id !== claimant.sessionId);
      if (!supersededSessionIds.includes(record.current.sessionId)) {
        supersededSessionIds.push(record.current.sessionId);
      }
      const next: SuccessionRecord = {
        ...record,
        current: {
          term: record.current.term + 1,
          sessionId: claimant.sessionId,
          sessionFile: claimant.sessionFile,
          startedAt: now,
        },
        // A succession that froze no handover owes no commit, so it is complete
        // the moment the claim lands (D17).
        succession: {
          ...attempt,
          state: attempt.owed.length === 0 ? "closed" : "claimed",
          updatedAt: now,
        },
        supersededSessionIds,
      };
      return { result: next, record: next };
    },
    { io },
  );
}

/**
 * Remove one settled owed commit: the handover was committed or cancelled.
 * Returns false, writing nothing, when the chain has no such owed entry. When
 * the last entry of a `claimed` attempt is removed the record moves to
 * `closed` (D17); `closed` is the durable proof that nothing is owed.
 */
export function settleSuccessionOwed(params: {
  coordinationDir: string;
  chain: string;
  implementationId: string;
  handoverId: string;
  io?: CoordinationIo;
}): boolean {
  const io = params.io ?? nodeCoordinationIo;
  if (!readSuccessionRecord(params.coordinationDir, params.chain, io)) return false;
  return mutateSuccessionRecord<boolean>(
    params.coordinationDir,
    params.chain,
    (record) => {
      const attempt = record.succession;
      if (!attempt) return { result: false };
      const index = attempt.owed.findIndex(
        (entry) =>
          entry.implementationId === params.implementationId && entry.handoverId === params.handoverId,
      );
      if (index < 0) return { result: false };
      const owed = attempt.owed.filter((_, at) => at !== index);
      return {
        result: true,
        record: {
          ...record,
          succession: {
            ...attempt,
            owed,
            state: attempt.state === "claimed" && owed.length === 0 ? "closed" : attempt.state,
          },
        },
      };
    },
    { io },
  );
}

/**
 * Settle one owed commit after the handover change that made it unnecessary.
 * The handover change is already durable, so a record that cannot be settled is
 * logged and never fails the action (D26). Shared by cancel, commit, recover and
 * the supervisor poll's stale-entry settlement.
 */
export function settleOwedHandover(params: {
  coordinationDir: string;
  chain: string | null;
  implementationId: string;
  handoverId: string;
  action: "cancel" | "commit" | "abandon" | "settle";
}): void {
  if (params.chain == null) return;
  try {
    settleSuccessionOwed({
      coordinationDir: params.coordinationDir,
      chain: params.chain,
      implementationId: params.implementationId,
      handoverId: params.handoverId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[omp-automative-subagents] succession owed ${params.action} not settled for ` +
        `${params.implementationId} (${params.handoverId}): ${message}`,
    );
  }
}

/**
 * How one owed handover stands on its registry (D32). `settled` means the
 * commit can never be issued for it; `unreadable` keeps the obligation because
 * a corrupt registry must never drop an owed commit.
 */
export type SuccessionOwedOutcome = "outstanding" | "settled" | "unreadable";

export type SuccessionOwedLookup = (entry: SuccessionAttempt["owed"][number]) => SuccessionOwedOutcome;

/** Why an attempt may not replace the current one; null means it may. */
export interface SuccessionArmRefusal {
  code: "in-progress" | "owed-commits";
  message: string;
}

/**
 * The one armability predicate (D26, D29, D32): a claimed attempt blocks
 * re-arming until every owed handover is settled on its registry. An
 * outstanding or unreadable lookup blocks; an absent lookup treats every owed
 * entry as outstanding.
 */
export function successionArmRefusal(params: {
  chain: string;
  attempt: SuccessionAttempt | null;
  reason: "threshold" | "command";
  owedOutcome?: SuccessionOwedLookup;
}): SuccessionArmRefusal | null {
  const attempt = params.attempt;
  if (!attempt) return null;
  if (attempt.state === "claimed" && attempt.owed.length > 0) {
    const outstanding = params.owedOutcome
      ? attempt.owed.filter((entry) => params.owedOutcome!(entry) !== "settled")
      : attempt.owed;
    if (outstanding.length > 0) {
      return {
        code: "owed-commits",
        message:
          `Chain "${params.chain}" cannot be armed: its claimed succession still owes commits for handover(s) ` +
          `${outstanding.map((entry) => entry.handoverId).join(", ")}; commit or cancel them first.`,
      };
    }
  }
  const replaceable =
    params.reason === "threshold"
      ? attempt.state === "claimed" || attempt.state === "closed"
      : attempt.state === "failed" || attempt.state === "claimed" || attempt.state === "closed";
  if (!replaceable) {
    return {
      code: "in-progress",
      message:
        `Chain "${params.chain}" already has a succession attempt in state "${attempt.state}", ` +
        "so it cannot be armed.",
    };
  }
  return null;
}

/**
 * Arm succession for one chain: record an `armed` attempt awaiting the quiet
 * point. Only a new attempt may be armed; an attempt in progress
 * (`armed`/`preparing`/`briefing`/`launching`) refuses and writes nothing.
 *
 * The attempt's `updatedAt` is the armed-at time the waiting-warning escalates
 * from. A `failed` attempt is replaced only when the caller explicitly re-arms
 * (Spec exclusion: no automatic retry); the threshold path decides that before
 * calling here.
 */
export function armSuccession(params: {
  coordinationDir: string;
  chain: string;
  supervisor: SupervisorIdentity;
  reason: "threshold" | "command";
  /** Brief form fixed for this attempt. */
  form: SuccessionForm;
  /** Direct registry outcomes: an owed handover settled elsewhere does not block (D26, D32). */
  owedOutcome?: SuccessionOwedLookup;
  io?: CoordinationIo;
}): SuccessionRecord {
  const io = params.io ?? nodeCoordinationIo;
  const supervisor = assertIdentity(params.supervisor, "Supervisor");
  const chain = assertImplementationId(params.chain);
  if (params.reason !== "threshold" && params.reason !== "command") {
    throw invalid(`Unknown succession arm reason ${JSON.stringify(params.reason)}.`);
  }
  if (params.form !== "managed" && params.form !== "plain") {
    throw invalid(`Unknown succession form ${JSON.stringify(params.form)}.`);
  }
  return mutateSuccessionRecord(
    params.coordinationDir,
    chain,
    (record) => {
      if (record.current.sessionId !== supervisor.sessionId) {
        throw new CoordinationError(
          "forbidden",
          `Only the current term of chain "${chain}" may arm succession (${params.reason}).`,
          { recoverable: false },
        );
      }
      const refusal = successionArmRefusal({
        chain,
        attempt: record.succession,
        reason: params.reason,
        owedOutcome: params.owedOutcome,
      });
      if (refusal) {
        throw new CoordinationError("conflict", refusal.message, { recoverable: false });
      }
      const next: SuccessionRecord = {
        ...record,
        succession: {
          state: "armed",
          fromTerm: record.current.term,
          tokenDigest: null,
          updatedAt: io.now(),
          reason: params.reason,
          form: params.form,
          preparedAt: null,
          briefingAt: null,
          launchedAt: null,
          pane: null,
          owed: [],
          handovers: [],
          identityOnly: [],
          failure: null,
          steps: [],
          scribe: null,
        },
      };
      return { result: next, record: next };
    },
    { io },
  );
}

/**
 * Mark the chain's attempt failed with its reason and revoke any token, but
 * only while the record still carries the attempt the caller decided to fail
 * (D29). The expected identity is compared under the record lock, so a claim or
 * a re-armed attempt that wins the race keeps its state. The attempt's
 * prepared-handover evidence, identity-only ids and step markers stay durable:
 * the failure path reads them to cancel handovers and to avoid repeating a
 * step. `failed` is terminal for the attempt; `/succession` arms a new one.
 */
export function failSuccession(params: {
  coordinationDir: string;
  chain: string;
  reason: string;
  expected: SuccessionAttemptIdentity;
  io?: CoordinationIo;
}): SuccessionRecord {
  const io = params.io ?? nodeCoordinationIo;
  const chain = assertImplementationId(params.chain);
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  if (!reason) throw invalid("A succession failure reason is required.");
  return mutateSuccessionRecord(
    params.coordinationDir,
    chain,
    (record) => {
      const attempt = record.succession;
      if (!attempt) {
        throw new CoordinationError(
          "conflict",
          `Chain "${chain}" has no succession attempt to fail.`,
          { recoverable: false },
        );
      }
      if (!matchesAttemptIdentity(attempt, params.expected)) {
        throw new CoordinationError(
          "conflict",
          `Chain "${chain}" no longer holds the succession attempt this failure was raised for; nothing was changed.`,
          { recoverable: false },
        );
      }
      if (attempt.state === "claimed" || attempt.state === "closed" || attempt.state === "failed") {
        throw new CoordinationError(
          "conflict",
          `Chain "${chain}" is "${attempt.state}", so its succession attempt cannot fail again.`,
          { recoverable: false },
        );
      }
      const next: SuccessionRecord = {
        ...record,
        succession: {
          ...attempt,
          state: "failed",
          tokenDigest: null,
          owed: [],
          failure: reason,
          updatedAt: io.now(),
        },
      };
      return { result: next, record: next };
    },
    { io },
  );
}
