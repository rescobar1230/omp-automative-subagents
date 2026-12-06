/**
 * One-time migration: empty the owner request history of every registry in a
 * coordination directory.
 *
 * Spec #55 removes owner requests (`relay` / `slice-ready`) from the extension.
 * Before that code disappears, this tool clears the records it can no longer
 * read. It runs through `mutateImplementation`, so every write takes the
 * registry lock, rotates the previous state into `state.json.bak`, and bumps
 * the revision. A registry that still holds a pending request is refused as a
 * whole and left untouched.
 *
 * CLI (from the repository root):
 *
 *   node --import tsx src/core/migrate-requests.ts --dry-run
 *   node --import tsx src/core/migrate-requests.ts
 *   node --import tsx src/core/migrate-requests.ts [--dry-run] --dir <coordination dir>
 *
 * The default directory is `~/.omp/agent/coordination`.
 *
 * This module and its test file are intentionally standalone; the
 * request-removal ticket (#58) deletes both.
 */
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  defaultCoordinationDir,
  listImplementationIds,
  mutateImplementation,
  type CoordinationIo,
} from "./coordination.ts";

export type MigrationOutcome = "removed" | "refused" | "unchanged";

export interface RegistryMigrationResult {
  registryId: string;
  outcome: MigrationOutcome;
  /** Ids removed, or the pending ids that caused a refusal; empty when unchanged. */
  requestIds: string[];
}

/**
 * Empty `requests` in every registry under `coordinationDir`.
 *
 * Returns one result per registry, in sorted registry-id order. A dry run
 * reports what would be removed and writes no registry state. A registry with
 * any pending request is refused without removing its resolved records.
 */
export function migrateRequestHistory(
  coordinationDir: string,
  options: { dryRun?: boolean; io?: CoordinationIo } = {},
): RegistryMigrationResult[] {
  const dryRun = options.dryRun ?? false;
  return listImplementationIds(coordinationDir).map((registryId) =>
    mutateImplementation<RegistryMigrationResult>(
      coordinationDir,
      registryId,
      (state): { result: RegistryMigrationResult; persist: boolean } => {
        if (!state) {
          return { result: { registryId, outcome: "unchanged", requestIds: [] }, persist: false };
        }
        const pendingIds = state.requests
          .filter((request) => request.state === "pending")
          .map((request) => request.id);
        if (pendingIds.length > 0) {
          return { result: { registryId, outcome: "refused", requestIds: pendingIds }, persist: false };
        }
        const requestIds = state.requests.map((request) => request.id);
        if (requestIds.length === 0) {
          return { result: { registryId, outcome: "unchanged", requestIds: [] }, persist: false };
        }
        if (!dryRun) state.requests = [];
        return { result: { registryId, outcome: "removed", requestIds }, persist: !dryRun };
      },
      { io: options.io },
    ),
  );
}

const USAGE =
  "Usage: node --import tsx src/core/migrate-requests.ts [--dry-run] [--dir <coordination dir>]";

function parseMigrationArgs(argv: string[]): { dryRun: boolean; coordinationDir: string } {
  let dryRun = false;
  let coordinationDir = defaultCoordinationDir();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--dir") {
      const value = argv[index + 1];
      if (value === undefined || !value.trim()) throw new Error(`--dir requires a path. ${USAGE}`);
      if (!isAbsolute(value)) throw new Error(`--dir must be an absolute path (got ${JSON.stringify(value)}).`);
      coordinationDir = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}. ${USAGE}`);
    }
  }
  return { dryRun, coordinationDir };
}

function formatMigrationResult(result: RegistryMigrationResult, dryRun: boolean): string {
  const prefix = `registry ${result.registryId}`;
  if (result.outcome === "refused") {
    return `${prefix}: refused: pending request(s) ${result.requestIds.join(", ")}`;
  }
  if (result.outcome === "unchanged") return `${prefix}: nothing to change`;
  const verb = dryRun ? "would remove" : "removed";
  return `${prefix}: ${verb} ${result.requestIds.length} request(s): ${result.requestIds.join(", ")}`;
}

function runMigrationCli(argv: string[]): void {
  const options = parseMigrationArgs(argv);
  const results = migrateRequestHistory(options.coordinationDir, { dryRun: options.dryRun });
  for (const result of results) console.log(formatMigrationResult(result, options.dryRun));
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && pathToFileURL(resolve(invokedPath)).href === import.meta.url) {
  try {
    runMigrationCli(process.argv.slice(2));
  } catch (error) {
    console.error(`request-history migration failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
