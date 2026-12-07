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
  nodeCoordinationIo,
  type CoordinationIo,
  type ImplementationState,
} from "./coordination.ts";
import { acquireLock, type LockTarget } from "./lock.ts";

export type SuccessionState = "armed" | "preparing" | "briefing" | "launching" | "claimed" | "closed" | "failed";

export interface SupervisorTerm {
  term: number; // 1-based, advanced only by a claim
  sessionId: string;
  sessionFile: string | null;
  startedAt: number;
}

export interface SuccessionAttempt {
  state: SuccessionState;
  fromTerm: number; // the term being succeeded
  tokenDigest: string | null; // sha256 hex of the whole token; the token itself is never stored
  updatedAt: number;
}

export interface SuccessionRecord {
  version: 1;
  chain: string;
  revision: number;
  current: SupervisorTerm;
  succession: SuccessionAttempt | null;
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

function chainLockTarget(coordinationDir: string, chain: string): LockTarget {
  const dir = successionChainDir(coordinationDir, chain);
  return { dir, lockPath: join(dir, LOCK_FILE) };
}

function serialize(record: SuccessionRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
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
  return {
    state: attempt.state as SuccessionState,
    fromTerm: attempt.fromTerm as number,
    tokenDigest: attempt.tokenDigest as string | null,
    updatedAt: attempt.updatedAt as number,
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
    updatedAt: now,
  };
  const path = recordPath(params.coordinationDir, chain);
  io.ensureDir(successionChainDir(params.coordinationDir, chain));
  if (io.exists(path)) {
    throw new CoordinationError("exists", `A succession record for chain "${chain}" already exists.`);
  }
  io.writeAtomic(path, serialize(validateRecord(record, chain)));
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

export function findChainForSession(
  coordinationDir: string,
  sessionId: string,
  io: CoordinationIo = nodeCoordinationIo,
): string | null {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const root = successionRoot(coordinationDir);
  const entries = io.readDir(root).slice().sort();
  for (const chain of entries) {
    try {
      assertImplementationId(chain);
    } catch {
      continue; // not a chain directory this module created
    }
    const record = readSuccessionRecord(coordinationDir, chain, io);
    if (record && record.current.sessionId === sessionId) return chain;
  }
  return null;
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

/** `<chain>.<secret>`; the chain may itself contain dots, so split at the last one. */
function parseToken(token: unknown): { chain: string; digest: string } {
  if (typeof token !== "string") throw invalid("A succession token is required.");
  const separator = token.lastIndexOf(".");
  if (separator <= 0 || separator === token.length - 1) {
    throw invalid("A succession token has the form <chain>.<secret>.");
  }
  const chain = assertImplementationId(token.slice(0, separator));
  if (!/^[A-Za-z0-9_-]{43}$/.test(token.slice(separator + 1))) {
    throw invalid("A succession token secret is 32 random bytes in base64url.");
  }
  return { chain, digest: digestToken(token) };
}

export function issueSuccessionToken(params: {
  coordinationDir: string;
  chain: string;
  supervisor: SupervisorIdentity;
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
      const next: SuccessionRecord = {
        ...record,
        succession: { state: "launching", fromTerm: record.current.term, tokenDigest, updatedAt: io.now() },
      };
      return { result: next, record: next };
    },
    { io },
  );
  return { token, record: issued };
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
      const now = io.now();
      const next: SuccessionRecord = {
        ...record,
        current: {
          term: record.current.term + 1,
          sessionId: claimant.sessionId,
          sessionFile: claimant.sessionFile,
          startedAt: now,
        },
        succession: { ...attempt, state: "claimed", updatedAt: now },
      };
      return { result: next, record: next };
    },
    { io },
  );
}
