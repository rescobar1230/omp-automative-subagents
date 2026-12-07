/**
 * Exclusive-create coordination lock shared by the implementation registry and
 * the succession record.
 *
 * Moved verbatim from `coordination.ts` (registry error codes and message text
 * are unchanged) so a non-registry caller can lock its own directory: pass a
 * `LockTarget` whose `dir` names the directory the lock protects and whose
 * `lockPath` is the lock file inside it.
 */
import { randomUUID } from "node:crypto";
import { CoordinationError, type CoordinationIo } from "./coordination.ts";

const LOCK_RETRY_MS = 25;
const LOCK_RETRY_ATTEMPTS = 40; // ~1s of serialized contention before giving up
export const LOCK_STALE_MS = 30_000;

/** One directory protected by one exclusive-create lock file. */
export interface LockTarget {
  /** Directory whose identity the lock payload and error messages name. */
  dir: string;
  lockPath: string;
  /**
   * Subject named in busy/stale messages. Absent means the registry wording,
   * which names `dir`; callers whose lock protects something else name it here.
   */
  label?: string;
  /** Hint shown for a stale lock. Absent means the registry's recovery hint. */
  staleHint?: string;
}

export interface LockPayload {
  token: string;
  pid: number;
  at: number;
  implementationId: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* fall back to a busy wait only if atomics are unavailable */
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* spin */
    }
  }
}

export function readLock(target: LockTarget, io: CoordinationIo): LockPayload | null {
  const raw = io.readFile(target.lockPath);
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as LockPayload;
    if (isPlainObject(parsed) && typeof parsed.token === "string" && isFiniteNumber(parsed.at)) {
      return parsed;
    }
  } catch {
    /* corrupt lock is treated as held below */
  }
  return { token: "", pid: 0, at: 0, implementationId: "" };
}

export function acquireLock(
  target: LockTarget,
  io: CoordinationIo,
  options: { retryAttempts?: number; staleMs?: number } = {},
): { token: string; release: () => void } {
  const retryAttempts = options.retryAttempts ?? LOCK_RETRY_ATTEMPTS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  io.ensureDir(target.dir);
  const token = `${io.pid()}-${randomUUID()}`;

  for (let attempt = 0; attempt <= retryAttempts; attempt++) {
    const payload: LockPayload = {
      token,
      pid: io.pid(),
      at: io.now(),
      implementationId: target.dir,
    };
    if (io.createExclusive(target.lockPath, JSON.stringify(payload))) {
      return {
        token,
        release() {
          const current = readLock(target, io);
          if (current?.token === token) io.remove(target.lockPath);
        },
      };
    }

    const held = readLock(target, io);
    if (!held) {
      // Vanished between create and read; retry immediately.
      if (attempt < retryAttempts) continue;
    }
    const age = held ? Math.max(0, io.now() - held.at) : 0;
    const fileAge = Math.max(0, io.now() - (io.mtimeMs(target.lockPath) ?? io.now()));
    const recentUnreadable = !!held && !held.token && fileAge < 2_000;
    if (recentUnreadable && attempt < retryAttempts) {
      // A live writer may still be publishing (legacy/partial lock). Give it a
      // brief grace window instead of declaring it stale.
      sleepSync(LOCK_RETRY_MS);
      continue;
    }
    const ownerDead = held ? held.pid > 0 && !io.isProcessAlive(held.pid) : true;
    const stale = !held || age > staleMs || ownerDead;
    if (stale) {
      throw new CoordinationError(
        "stale-lock",
        `${target.label ?? `Coordination lock for ${target.dir}`} appears stale or unreadable ` +
          `(age ${age}ms, pid ${held?.pid ?? "unknown"}). Refusing to guess ownership.`,
        {
          hint:
            target.staleHint ??
            "Confirm no other managed runtime is active, then remove the lock file manually or via subagent_handover recover mode=clear-stale-lock with explicit confirm.",
        },
      );
    }
    if (attempt === retryAttempts) {
      throw new CoordinationError(
        "busy",
        target.label
          ? `${target.label} is busy (held by pid ${held?.pid ?? "unknown"} for ${age}ms).`
          : `Coordination registry is busy (held by pid ${held?.pid ?? "unknown"} for ${age}ms).`,
        { hint: "Retry shortly; concurrent mutations are serialized, never merged." },
      );
    }
    sleepSync(LOCK_RETRY_MS);
  }
  throw new CoordinationError("busy", "Could not acquire the coordination lock.");
}
