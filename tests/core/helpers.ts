/**
 * Shared test helpers for `src/core` suites.
 *
 * Counterparts of pi's `test/local-loader.mjs`, `test/module-namespace.mjs`
 * and `test/lifecycle-isolation.mjs`:
 * - Loading: none needed. tsx imports the TypeScript modules directly, so there
 *   is no Jiti loader or project-local package resolution to confine.
 * - Module namespaces: `mergeModuleNamespaces` merges the coordination and
 *   projection namespaces into one binding and refuses duplicate export names.
 * - Isolation: temp dirs, a fake clock injected through `CoordinationIo`, and a
 *   temp HOME so nothing resolves against the caller's real `~/.omp`.
 *   pi's `PI_SUBAGENT_*` linkage scrub does not apply: the omp port has no
 *   environment linkage to a parent registry.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeCoordinationIo, type CoordinationIo } from "../../src/core/coordination.ts";

/** Run `body` with a fresh temp directory that is removed afterwards. */
export async function withTempDir<T>(prefix: string, body: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  try {
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run `body` with `HOME` pointed at a fresh temp directory, restoring the
 * previous value afterwards. `os.homedir()` reads `HOME` on POSIX.
 */
export async function withTempHome<T>(body: (home: string) => T | Promise<T>): Promise<T> {
  return withTempDir("core-home", async (home) => {
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      return await body(home);
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });
}

export interface FakeClock {
  now(): number;
  set(ms: number): void;
  advance(ms: number): void;
}

export function createFakeClock(start = 1_700_000_000_000): FakeClock {
  let current = start;
  return {
    now: () => current,
    set(ms) {
      current = ms;
    },
    advance(ms) {
      current += ms;
    },
  };
}

/** Real filesystem coordination IO whose clock is `clock`. */
export function clockedCoordinationIo(clock: FakeClock, base: CoordinationIo = nodeCoordinationIo): CoordinationIo {
  return { ...base, now: () => clock.now() };
}

/**
 * Merge module namespaces into one binding. A duplicate export name throws
 * before any test runs, so one module can never silently shadow another.
 */
export function mergeModuleNamespaces<T extends Record<string, object>>(
  namedNamespaces: T,
): UnionToIntersection<T[keyof T]> {
  const seen = new Map<string, string>();
  const merged: Record<string, unknown> = {};
  for (const [label, namespace] of Object.entries(namedNamespaces)) {
    if (namespace === null || typeof namespace !== "object") {
      throw new TypeError(
        `mergeModuleNamespaces expected a module namespace object for "${label}", got ${typeof namespace}`,
      );
    }
    for (const name of Object.keys(namespace)) {
      const previous = seen.get(name);
      if (previous !== undefined) {
        throw new Error(
          `duplicate export "${name}": both "${previous}" and "${label}" export it. ` +
            "Extract or rename the symbol; test namespaces may not shadow each other.",
        );
      }
      seen.set(name, label);
      merged[name] = (namespace as Record<string, unknown>)[name];
    }
  }
  return merged as UnionToIntersection<T[keyof T]>;
}

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void
  ? I
  : never;
