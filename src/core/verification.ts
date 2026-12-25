/**
 * Candidate-bound verification ledger.
 *
 * A candidate is the exact worktree content: the committed HEAD baseline plus
 * every tracked/untracked file's bytes, executable mode, and symlink target.
 * Identity is a SHA-256 over a canonical manifest. Dirty work is captured and
 * persisted as a content-addressed snapshot artifact under the coordination
 * implementation directory (never a worktree/index/commit), so the recorded
 * bytes remain reproducible and inspectable after later edits.
 *
 * Verification records append to the durable coordination registry and
 * reference their snapshot artifact. A record is `applicable` only while the
 * worktree reproduces the recorded identity *and* the artifact passes integrity
 * validation; a missing or tampered artifact unverifies the evidence.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

const MAX_CANDIDATE_ENTRIES = 2_000;
const MAX_ERROR_CHARS = 400;
const MAX_IDENTITY_PATH_CHARS = 4_096;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const MAX_BASE_CHARS = 256;
const IMPLEMENTATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PATCH_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type CandidateState = "clean" | "dirty" | "unsupported" | "unavailable";

export interface CandidateSnapshot {
  state: CandidateState;
  /** `sha256:<hex>` over the canonical manifest; null unless exact. */
  identity: string | null;
  /** Exact only when the whole observable worktree was captured. */
  exact: boolean;
  dirty: boolean;
  head: string | null;
  worktree: string;
  entries: number;
  truncated: boolean;
  /** Sensitive tracked/dirty paths make a candidate inexact (never read). */
  sensitivePathsDetected: number;
  error: string | null;
  observedAt: number;
}

export interface CandidateManifestEntry {
  path: string;
  kind: "file" | "symlink" | "deleted";
  /** Git-style mode: 100644, 100755, 120000, or 000000 for deleted. */
  mode: string;
  /** Git blob id at the recorded bytes, or null for a deletion. */
  oid: string | null;
  /** SHA-256 of the recorded bytes, or null for a deletion. */
  sha256: string | null;
  size: number;
}

export interface CandidateManifest {
  version: 2;
  head: string;
  /** Only entries that differ from HEAD, deletions, and untracked files. */
  entries: CandidateManifestEntry[];
}

export interface CandidateCapture {
  snapshot: CandidateSnapshot;
  /** Present only for exact captures. */
  manifest: CandidateManifest | null;
}

/** Raised when an artifact operation refuses unsafe or tampered state. */
export class VerificationArtifactError extends Error {
  readonly code: "conflict";
  constructor(message: string) {
    super(message);
    this.name = "VerificationArtifactError";
    this.code = "conflict";
  }
}

interface GitResult {
  ok: boolean;
  stdout: string;
  error: string | null;
}

function gitEnv(): NodeJS.ProcessEnv {
  // A deliberately small environment: no ambient GIT_DIR/GIT_WORK_TREE and no
  // optional index locks, so a read-only inspection never rewrites the index.
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    SystemRoot: process.env.SystemRoot,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

function runGit(worktree: string, args: string[], input?: string): GitResult {
  const result = spawnSync("git", ["-C", worktree, ...args], {
    encoding: "utf8",
    env: gitEnv(),
    input,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 20_000,
  });
  if (result.error) {
    return { ok: false, stdout: "", error: `${result.error.name}: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-2).join(" ");
    return { ok: false, stdout: result.stdout ?? "", error: detail || `git exited with status ${String(result.status)}` };
  }
  return { ok: true, stdout: result.stdout ?? "", error: null };
}

/**
 * `git patch-id --stable` of the diff from `merge-base(base, HEAD)` to `HEAD`
 * in `worktree`. An empty diff yields `patchId: null`; an unresolvable base or
 * failed merge-base yields `ok: false`.
 */
export function computePatchId(
  worktree: string,
  base: string,
): { ok: true; patchId: string | null } | { ok: false; error: string } {
  if (typeof base !== "string" || !base.trim() || base.length > MAX_BASE_CHARS) {
    return { ok: false, error: "base must be a non-empty git ref name within the length bound." };
  }
  const resolved = runGit(worktree, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (!resolved.ok) {
    return { ok: false, error: `base "${base}" is not resolvable in ${worktree}: ${resolved.error ?? "unknown error"}` };
  }
  const resolvedSha = resolved.stdout.trim();
  const merged = runGit(worktree, ["merge-base", resolvedSha, "HEAD"]);
  if (!merged.ok) {
    return { ok: false, error: `merge-base ${base} HEAD failed: ${merged.error ?? "unknown error"}` };
  }
  const mergeBase = merged.stdout.trim();
  if (!mergeBase) return { ok: false, error: `merge-base ${base} HEAD produced no commit.` };
  const diff = runGit(worktree, ["diff", "--no-color", "--no-ext-diff", mergeBase, "HEAD"]);
  if (!diff.ok) {
    return { ok: false, error: `git diff ${mergeBase} HEAD failed: ${diff.error ?? "unknown error"}` };
  }
  if (diff.stdout.trim() === "") return { ok: true, patchId: null };
  const hashed = runGit(worktree, ["patch-id", "--stable"], diff.stdout);
  if (!hashed.ok) {
    return { ok: false, error: `git patch-id --stable failed: ${hashed.error ?? "unknown error"}` };
  }
  const first = hashed.stdout.trim().split(/\s+/)[0] ?? "";
  if (!PATCH_ID_RE.test(first)) {
    return { ok: false, error: "git patch-id --stable produced no patch id." };
  }
  return { ok: true, patchId: first };
}

function clipError(value: string): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_ERROR_CHARS ? `${oneLine.slice(0, MAX_ERROR_CHARS)}…` : oneLine;
}

interface StatusEntry {
  status: string;
  path: string;
  from: string | null;
}

/**
 * Parse `git status --porcelain=v1 -z`, including rename/copy pairs. Paths are
 * kept raw (never quoted) because `-z` disables git's path quoting.
 */
function parseStatus(stdout: string): StatusEntry[] {
  const parts = stdout.split("\0");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    let from: string | null = null;
    if (status[0] === "R" || status[0] === "C") {
      from = parts[index + 1] ?? null;
      index += 1;
    }
    if (path) entries.push({ status, path, from });
  }
  return entries;
}

interface HeadTreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
}

function parseHeadTree(stdout: string): HeadTreeEntry[] {
  const entries: HeadTreeEntry[] = [];
  for (const raw of stdout.split("\0")) {
    if (!raw) continue;
    const tab = raw.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = raw.slice(0, tab).split(" ");
    const path = raw.slice(tab + 1);
    if (!mode || !type || !oid || !path) continue;
    entries.push({ mode, type, oid, path });
  }
  return entries;
}

interface IndexEntry {
  mode: string;
  oid: string;
  stage: string;
  path: string;
}

function parseIndex(stdout: string): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const raw of stdout.split("\0")) {
    if (!raw) continue;
    const tab = raw.indexOf("\t");
    if (tab < 0) continue;
    const [mode, oid, stage] = raw.slice(0, tab).split(" ");
    const path = raw.slice(tab + 1);
    if (!mode || !oid || !stage || !path) continue;
    entries.push({ mode, oid, stage, path });
  }
  return entries;
}

/**
 * Credential material is never read or captured. A *tracked* or *dirty*
 * sensitive path makes the candidate inexact so the caller cannot certify the
 * whole worktree as exact while excluding part of it. Git-ignored files are
 * outside the candidate scope by definition.
 */
const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.gh-token$/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)\.env(\..*)?$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /\.(pem|key|p12|pfx)$/,
  /(^|\/)credentials(\.json)?$/,
];

function isSensitivePath(path: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(path));
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalManifest(manifest: CandidateManifest): string {
  const entries = [...manifest.entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      mode: entry.mode,
      oid: entry.oid,
      sha256: entry.sha256,
      size: entry.size,
    }));
  return JSON.stringify({ version: 2, head: manifest.head, entries });
}

export function candidateManifestSha(manifest: CandidateManifest): string {
  return sha256Hex(canonicalManifest(manifest));
}

function candidateIdentity(manifest: CandidateManifest): string {
  return `sha256:${candidateManifestSha(manifest)}`;
}

function safeRelativePath(path: string): boolean {
  if (!path || path.length > MAX_IDENTITY_PATH_CHARS || path.includes("\0")) return false;
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  return path.split(/[\\/]/).every((segment) => segment && segment !== "." && segment !== "..");
}

function fileMode(stat: Stats): string {
  return (stat.mode & 0o111) !== 0 ? "100755" : "100644";
}

interface ManifestComputation {
  manifest: CandidateManifest | null;
  kind: "exact" | "unsupported" | "unavailable";
  reason: string | null;
  truncated: boolean;
  sensitivePathsDetected: number;
}

/**
 * Compute the content manifest twice around capture so a worktree that changes
 * mid-read is never certified exact. All tracked paths are hashed (not just the
 * paths `git status` reports) so assume-unchanged/skip-worktree edits and
 * executable-mode changes are visible. Index-only staging is intentionally not
 * part of the identity: verification describes the bytes checks run against.
 */
function hashAlgorithm(worktree: string, headOid: string): "sha1" | "sha256" {
  const result = runGit(worktree, ["rev-parse", "--show-object-format"]);
  const value = result.ok ? result.stdout.trim() : "";
  if (value === "sha1" || value === "sha256") return value;
  return headOid.length === 64 ? "sha256" : "sha1";
}

function gitBlobOid(bytes: Buffer, algorithm: "sha1" | "sha256"): string {
  return createHash(algorithm)
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

type PathSafety = { ok: true } | { ok: false; reason: string };

/**
 * Reject symlinked or non-directory ancestors for a candidate path, and verify
 * the resolved parent still lives inside the worktree. This is the deterministic
 * guard against a tracked path such as `src/config.txt` when `src` has been
 * replaced by a symlink to an external directory.
 */
function checkSymlinkFreeAncestors(root: string, relativePath: string): PathSafety {
  const segments = relativePath.split("/");
  let current = root;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { ok: false, reason: "the candidate worktree is not readable" };
  }
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = join(current, segments[index]);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch {
      // A missing ancestor means the final lstat reports a deletion; it cannot
      // be a symlink that redirects the read.
      return { ok: true };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        reason: `a symlink ancestor is not a supported exact candidate: ${segments.slice(0, index + 1).join("/")}`,
      };
    }
    if (!stat.isDirectory()) {
      return {
        ok: false,
        reason: `a non-directory ancestor is not a supported exact candidate: ${segments.slice(0, index + 1).join("/")}`,
      };
    }
  }
  let realParent: string;
  try {
    realParent = realpathSync(current === root ? root : current);
  } catch {
    return { ok: true };
  }
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
    return { ok: false, reason: `a candidate path resolves outside the worktree: ${relativePath}` };
  }
  return { ok: true };
}

/**
 * Bounded, non-following regular-file read. O_NONBLOCK prevents a FIFO swap
 * from blocking capture; O_NOFOLLOW plus fstat rejects a symlink or special file
 * even if it replaced the path after an lstat.
 */
function readRegularFileNoFollow(
  path: string,
  maxBytes: number,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error: any) {
    const code = error?.code;
    if (code === "ENOENT") return { ok: false, reason: "missing" };
    if (code === "ELOOP") return { ok: false, reason: "a symlink is not a readable regular candidate file" };
    return { ok: false, reason: `the file could not be opened safely (${String(code ?? "error")})` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: "not a regular file (FIFO, device, or directory)" };
    }
    if (stat.size > maxBytes) {
      return { ok: false, reason: `the file exceeds the ${maxBytes}-byte snapshot bound` };
    }
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) {
      return { ok: false, reason: "the file changed size during capture" };
    }
    return { ok: true, bytes };
  } finally {
    closeSync(fd);
  }
}

function computeManifest(worktree: string, head: string): ManifestComputation {
  const headTreeResult = runGit(worktree, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"]);
  if (!headTreeResult.ok) {
    return {
      manifest: null,
      kind: "unavailable",
      reason: clipError(headTreeResult.error ?? "git ls-tree failed"),
      truncated: false,
      sensitivePathsDetected: 0,
    };
  }
  const indexResult = runGit(worktree, ["ls-files", "-s", "-z"]);
  if (!indexResult.ok) {
    return {
      manifest: null,
      kind: "unavailable",
      reason: clipError(indexResult.error ?? "git ls-files failed"),
      truncated: false,
      sensitivePathsDetected: 0,
    };
  }
  const statusResult = runGit(worktree, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (!statusResult.ok) {
    return {
      manifest: null,
      kind: "unavailable",
      reason: clipError(statusResult.error ?? "git status failed"),
      truncated: false,
      sensitivePathsDetected: 0,
    };
  }

  const headTree = new Map<string, HeadTreeEntry>();
  for (const entry of parseHeadTree(headTreeResult.stdout)) {
    if (entry.type === "commit") {
      return {
        manifest: null,
        kind: "unsupported",
        reason: `a submodule/gitlink is not a supported exact candidate entry: ${entry.path}`,
        truncated: false,
        sensitivePathsDetected: 0,
      };
    }
    headTree.set(entry.path, entry);
  }
  const index = parseIndex(indexResult.stdout);
  const trackedPaths = new Set<string>();
  for (const entry of index) {
    if (entry.stage !== "0") {
      return {
        manifest: null,
        kind: "unsupported",
        reason: `an unresolved merge index entry is not a supported exact candidate: ${entry.path}`,
        truncated: false,
        sensitivePathsDetected: 0,
      };
    }
    if (entry.mode === "160000") {
      return {
        manifest: null,
        kind: "unsupported",
        reason: `a submodule/gitlink is not a supported exact candidate entry: ${entry.path}`,
        truncated: false,
        sensitivePathsDetected: 0,
      };
    }
    trackedPaths.add(entry.path);
  }
  const untrackedPaths = new Set<string>();
  for (const entry of parseStatus(statusResult.stdout)) {
    if (entry.status === "??") untrackedPaths.add(entry.path);
  }

  const paths = [...new Set([...headTree.keys(), ...trackedPaths, ...untrackedPaths])].sort();
  const sensitive = paths.filter(isSensitivePath);
  if (sensitive.length > 0) {
    return {
      manifest: null,
      kind: "unsupported",
      reason:
        `sensitive tracked/dirty path(s) prevent an exact candidate snapshot (never read): ${sensitive
          .slice(0, 5)
          .join(", ")}`,
      truncated: false,
      sensitivePathsDetected: sensitive.length,
    };
  }
  if (paths.length > MAX_CANDIDATE_ENTRIES) {
    return {
      manifest: null,
      kind: "unsupported",
      reason: `candidate has ${paths.length} entries; exact snapshots are bounded to ${MAX_CANDIDATE_ENTRIES}`,
      truncated: true,
      sensitivePathsDetected: 0,
    };
  }

  const algorithm = hashAlgorithm(worktree, head);
  const entries: CandidateManifestEntry[] = [];
  let totalBytes = 0;
  const bounded = (bytes: number): boolean => {
    totalBytes += bytes;
    return totalBytes <= MAX_SNAPSHOT_BYTES;
  };

  for (const path of paths) {
    if (!safeRelativePath(path)) {
      return {
        manifest: null,
        kind: "unsupported",
        reason: `an unsafe candidate path cannot be represented exactly: ${path.slice(0, 200)}`,
        truncated: false,
        sensitivePathsDetected: 0,
      };
    }
    const ancestors = checkSymlinkFreeAncestors(worktree, path);
    if (!ancestors.ok) {
      return {
        manifest: null,
        kind: "unsupported",
        reason: ancestors.reason,
        truncated: false,
        sensitivePathsDetected: 0,
      };
    }
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(join(worktree, path));
    } catch {
      if (headTree.has(path)) {
        entries.push({ path, kind: "deleted", mode: "000000", oid: null, sha256: null, size: 0 });
      }
      continue;
    }
    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = readlinkSync(join(worktree, path));
      } catch {
        return {
          manifest: null,
          kind: "unavailable",
          reason: `a symlink could not be read without following it: ${path}`,
          truncated: false,
          sensitivePathsDetected: 0,
        };
      }
      const bytes = Buffer.from(target, "utf8");
      if (!bounded(bytes.length)) {
        return {
          manifest: null,
          kind: "unsupported",
          reason: `candidate snapshot bytes exceed the ${MAX_SNAPSHOT_BYTES}-byte bound at ${path}`,
          truncated: true,
          sensitivePathsDetected: 0,
        };
      }
      const oid = gitBlobOid(bytes, algorithm);
      const headEntry = headTree.get(path);
      if (headEntry && headEntry.type === "blob" && headEntry.mode === "120000" && headEntry.oid === oid) continue;
      entries.push({ path, kind: "symlink", mode: "120000", oid, sha256: sha256Hex(bytes), size: bytes.length });
      continue;
    }
    if (!stat.isFile()) {
      return {
        manifest: null,
        kind: "unsupported",
        reason: `an unsupported special/directory entry prevents an exact candidate: ${path}`,
        truncated: false,
        sensitivePathsDetected: 0,
      };
    }
    const read = readRegularFileNoFollow(join(worktree, path), MAX_SNAPSHOT_BYTES);
    if (!read.ok) {
      return {
        manifest: null,
        kind: "unsupported",
        reason: `${read.reason} at candidate path: ${path}`,
        truncated: false,
        sensitivePathsDetected: 0,
      };
    }
    if (!bounded(read.bytes.length)) {
      return {
        manifest: null,
        kind: "unsupported",
        reason: `candidate snapshot bytes exceed the ${MAX_SNAPSHOT_BYTES}-byte bound at ${path}`,
        truncated: true,
        sensitivePathsDetected: 0,
      };
    }
    const mode = fileMode(stat);
    const oid = gitBlobOid(read.bytes, algorithm);
    const headEntry = headTree.get(path);
    if (headEntry && headEntry.type === "blob" && headEntry.mode === mode && headEntry.oid === oid) continue;
    entries.push({
      path,
      kind: "file",
      mode,
      oid,
      sha256: sha256Hex(read.bytes),
      size: read.bytes.length,
    });
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    manifest: { version: 2, head, entries },
    kind: "exact",
    reason: null,
    truncated: false,
    sensitivePathsDetected: 0,
  };
}

function snapshotFrom(
  worktree: string,
  head: string | null,
  observedAt: number,
  result: ManifestComputation | null,
  extraReason?: string,
): CandidateCapture {
  const exact = result?.kind === "exact" && result.manifest != null;
  const entries = result?.manifest?.entries.length ?? 0;
  const state: CandidateState =
    result?.kind === "unavailable"
      ? "unavailable"
      : result?.kind === "unsupported"
        ? "unsupported"
        : entries > 0
          ? "dirty"
          : "clean";
  return {
    snapshot: {
      state,
      identity: exact ? candidateIdentity(result!.manifest!) : null,
      exact,
      dirty: exact && entries > 0,
      head,
      worktree,
      entries,
      truncated: result?.truncated ?? false,
      sensitivePathsDetected: result?.sensitivePathsDetected ?? 0,
      error: extraReason ?? result?.reason ?? null,
      observedAt,
    },
    manifest: exact ? result!.manifest! : null,
  };
}

/**
 * Capture a reproducible candidate. Never writes to the worktree, index, or
 * repository. The manifest is computed twice; any change is `unsupported`.
 */
export function captureCandidate(input: {
  worktree: string;
  now?: () => number;
  /** Deterministic test hook: runs between the two capture passes. */
  beforeRecheck?: () => void;
}): CandidateCapture {
  const now = input.now ?? Date.now;
  const observedAt = now();
  const worktree = input.worktree;
  if (existsSync(worktree)) {
    try {
      if (!statSync(worktree).isDirectory()) {
        return snapshotFrom(worktree, null, observedAt, {
          manifest: null,
          kind: "unavailable",
          reason: "the candidate worktree path is not a directory",
          truncated: false,
          sensitivePathsDetected: 0,
        });
      }
    } catch {
      // Fall through to the git probe, which reports its own failure.
    }
  }
  const head = runGit(worktree, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok) {
    return snapshotFrom(worktree, null, observedAt, {
      manifest: null,
      kind: "unavailable",
      reason: clipError(head.error ?? "git could not resolve HEAD"),
      truncated: false,
      sensitivePathsDetected: 0,
    });
  }
  const headOid = head.stdout.trim();
  const first = computeManifest(worktree, headOid);
  if (first.kind !== "exact") return snapshotFrom(worktree, headOid, observedAt, first);

  input.beforeRecheck?.();
  const recheckHead = runGit(worktree, ["rev-parse", "--verify", "HEAD"]);
  const second = recheckHead.ok ? computeManifest(worktree, headOid) : null;
  const stable =
    recheckHead.ok &&
    recheckHead.stdout.trim() === headOid &&
    second != null &&
    second.kind === "exact" &&
    canonicalManifest(second.manifest!) === canonicalManifest(first.manifest!);
  if (!stable) {
    return snapshotFrom(worktree, headOid, observedAt, {
      manifest: null,
      kind: "unsupported",
      reason: "the worktree changed during capture; the candidate is not exact",
      truncated: false,
      sensitivePathsDetected: 0,
    });
  }
  return snapshotFrom(worktree, headOid, observedAt, first);
}

// ── Content-addressed snapshot artifacts ─────────────────────────────────────

function assertImplementationId(implementationId: string): void {
  if (!IMPLEMENTATION_ID_RE.test(implementationId)) {
    throw new VerificationArtifactError(`Invalid implementation identity for snapshot storage: ${implementationId}`);
  }
}

/** Pure path helper for documentation/tests; artifact I/O validates ancestors. */
export function candidateSnapshotsRoot(coordinationDir: string, implementationId: string): string {
  assertImplementationId(implementationId);
  return join(coordinationDir, "implementations", implementationId, "snapshots");
}

/**
 * Walk the artifact directory tree refusing symlinked/non-directory ancestors,
 * optionally creating missing directories. Returns the resolved real path.
 */
function resolveArtifactDirectory(
  coordinationDir: string,
  implementationId: string,
  extraSegments: string[],
  create: boolean,
): { ok: true; path: string } | { ok: false; reason: string } {
  assertImplementationId(implementationId);
  let current: string;
  try {
    current = realpathSync(resolve(coordinationDir));
  } catch {
    if (!create) return { ok: false, reason: "the coordination directory is not readable" };
    try {
      mkdirSync(resolve(coordinationDir), { recursive: true, mode: 0o700 });
      current = realpathSync(resolve(coordinationDir));
    } catch {
      return { ok: false, reason: "the coordination directory could not be created" };
    }
  }
  const realRoot = current;
  for (const segment of ["implementations", implementationId, "snapshots", ...extraSegments]) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\")
    ) {
      return { ok: false, reason: `invalid snapshot artifact path segment: ${segment}` };
    }
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(current);
    } catch {
      stat = null;
    }
    if (stat == null) {
      if (!create) return { ok: false, reason: `snapshot artifact directory is missing: ${segment}` };
      mkdirSync(current, { mode: 0o700 });
      continue;
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: `snapshot artifact directory contains a symlink: ${segment}` };
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: `snapshot artifact path is not a directory: ${segment}` };
    }
  }
  let real: string;
  try {
    real = realpathSync(current);
  } catch {
    return { ok: false, reason: "the snapshot artifact directory is not readable" };
  }
  if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) {
    return { ok: false, reason: "the snapshot artifact directory resolves outside the coordination directory" };
  }
  return { ok: true, path: real };
}

function readVerifiedBlob(
  blobDir: string,
  entry: CandidateManifestEntry,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
  const read = readRegularFileNoFollow(join(blobDir, entry.sha256!), entry.size);
  if (!read.ok) return { ok: false, reason: `snapshot blob ${read.reason} for ${entry.path}` };
  if (read.bytes.length !== entry.size || sha256Hex(read.bytes) !== entry.sha256) {
    return { ok: false, reason: `snapshot blob failed integrity validation for ${entry.path}` };
  }
  return read;
}

export interface CandidateSnapshotRefArtifact {
  identity: string;
  manifestSha: string;
  createdAt: number;
}

function atomicWrite(path: string, contents: Buffer | string, mode: number): void {
  const temp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(temp, contents, { mode });
  chmodSync(temp, mode);
  renameSync(temp, path);
}

/**
 * Persist the exact captured bytes as immutable content-addressed artifacts.
 * Blobs are shared per implementation (`snapshots/blobs/<sha256>`), and each
 * candidate gets `snapshots/<identity-hex>/manifest.json`.
 */
export function persistCandidateSnapshot(input: {
  capture: CandidateCapture;
  coordinationDir: string;
  implementationId: string;
  now?: () => number;
}): CandidateSnapshotRefArtifact {
  const { capture } = input;
  if (!capture.snapshot.exact || !capture.manifest || !capture.snapshot.identity) {
    throw new VerificationArtifactError(
      "Only an exact candidate with verified bytes can be persisted as a snapshot artifact.",
    );
  }
  const identityHex = capture.snapshot.identity.slice("sha256:".length);
  const snapshotDirResult = resolveArtifactDirectory(input.coordinationDir, input.implementationId, [identityHex], true);
  const blobDirResult = resolveArtifactDirectory(input.coordinationDir, input.implementationId, ["blobs"], true);
  if (!snapshotDirResult.ok) throw new VerificationArtifactError(snapshotDirResult.reason);
  if (!blobDirResult.ok) throw new VerificationArtifactError(blobDirResult.reason);
  const snapshotDir = snapshotDirResult.path;
  const blobDir = blobDirResult.path;

  const manifestSha = candidateManifestSha(capture.manifest);
  if (`sha256:${manifestSha}` !== capture.snapshot.identity) {
    throw new VerificationArtifactError("The captured candidate identity does not match its canonical manifest.");
  }
  const manifestPath = join(snapshotDir, "manifest.json");
  // Validate any existing artifact before writing anything: a damaged store is
  // refused for explicit operator action, never silently repaired.
  if (existsSync(manifestPath)) {
    const inspected = inspectCandidateSnapshot({
      coordinationDir: input.coordinationDir,
      implementationId: input.implementationId,
      candidateIdentity: capture.snapshot.identity,
    });
    if (!inspected.ok) {
      throw new VerificationArtifactError(
        `Existing snapshot artifact failed integrity validation (${inspected.reason}); archive it before re-recording.`,
      );
    }
  }
  for (const entry of capture.manifest.entries) {
    if (entry.kind === "deleted") continue;
    if (entry.sha256 == null || entry.oid == null) {
      throw new VerificationArtifactError(`Snapshot entry ${entry.path} is missing its content identity.`);
    }
    const source = join(capture.snapshot.worktree, entry.path);
    const ancestors = checkSymlinkFreeAncestors(capture.snapshot.worktree, entry.path);
    if (!ancestors.ok) {
      throw new VerificationArtifactError(`${ancestors.reason} (refusing to persist ${entry.path})`);
    }
    let bytes: Buffer;
    if (entry.kind === "symlink") {
      try {
        bytes = Buffer.from(readlinkSync(source), "utf8");
      } catch {
        throw new VerificationArtifactError(`Candidate symlink disappeared before snapshot persistence: ${entry.path}`);
      }
    } else {
      const read = readRegularFileNoFollow(source, MAX_SNAPSHOT_BYTES);
      if (!read.ok) {
        throw new VerificationArtifactError(
          `Candidate file could not be read safely before snapshot persistence (${read.reason}): ${entry.path}`,
        );
      }
      bytes = read.bytes;
    }
    if (sha256Hex(bytes) !== entry.sha256 || bytes.length !== entry.size) {
      throw new VerificationArtifactError(
        `Candidate content changed before snapshot persistence: ${entry.path}. Capture it again and re-pin.`,
      );
    }
    const blobPath = join(blobDir, entry.sha256);
    const existing = readRegularFileNoFollow(blobPath, entry.size);
    if (existing.ok) {
      if (sha256Hex(existing.bytes) !== entry.sha256 || existing.bytes.length !== entry.size) {
        throw new VerificationArtifactError(
          `Existing snapshot blob failed integrity validation (${entry.sha256}); archive the snapshot store before re-recording.`,
        );
      }
    } else if (existsSync(blobPath)) {
      throw new VerificationArtifactError(
        `Existing snapshot blob is unsafe or unreadable (${existing.reason}): ${entry.sha256}`,
      );
    } else {
      atomicWrite(blobPath, bytes, 0o600);
    }
  }

  if (!existsSync(manifestPath)) {
    atomicWrite(manifestPath, `${canonicalManifest(capture.manifest)}\n`, 0o600);
  }
  return {
    identity: capture.snapshot.identity,
    manifestSha,
    createdAt: (input.now ?? Date.now)(),
  };
}

function normalizeManifest(value: unknown): CandidateManifest {
  if (typeof value !== "object" || value == null || Array.isArray(value)) {
    throw new VerificationArtifactError("snapshot manifest is not an object");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 2) throw new VerificationArtifactError("unsupported snapshot manifest version");
  if (typeof record.head !== "string" || !/^[0-9a-f]{40,64}$/.test(record.head)) {
    throw new VerificationArtifactError("snapshot manifest HEAD is invalid");
  }
  if (!Array.isArray(record.entries) || record.entries.length > MAX_CANDIDATE_ENTRIES) {
    throw new VerificationArtifactError("snapshot manifest entries are invalid");
  }
  const seen = new Set<string>();
  let previous = "";
  const entries: CandidateManifestEntry[] = record.entries.map((raw, index) => {
    if (typeof raw !== "object" || raw == null) {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} is invalid`);
    }
    const entry = raw as Record<string, unknown>;
    if (typeof entry.path !== "string" || !safeRelativePath(entry.path) || seen.has(entry.path)) {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} path is invalid`);
    }
    if (entry.path < previous) throw new VerificationArtifactError("snapshot manifest entries are not canonical");
    previous = entry.path;
    seen.add(entry.path);
    if (entry.kind !== "file" && entry.kind !== "symlink" && entry.kind !== "deleted") {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} kind is invalid`);
    }
    if (typeof entry.mode !== "string" || !["100644", "100755", "120000", "000000"].includes(entry.mode)) {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} mode is invalid`);
    }
    if (entry.kind === "deleted") {
      if (entry.mode !== "000000" || entry.oid !== null || entry.sha256 !== null || entry.size !== 0) {
        throw new VerificationArtifactError(`snapshot manifest entry ${index} deletion is invalid`);
      }
      return { path: entry.path, kind: "deleted", mode: "000000", oid: null, sha256: null, size: 0 };
    }
    if (typeof entry.oid !== "string" || !/^[0-9a-f]{40,64}$/.test(entry.oid)) {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} blob id is invalid`);
    }
    if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} content hash is invalid`);
    }
    if (!Number.isInteger(entry.size) || (entry.size as number) < 0) {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} size is invalid`);
    }
    const expectedMode = entry.kind === "symlink" ? "120000" : "100644";
    if (entry.kind === "symlink" && entry.mode !== expectedMode) {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} symlink mode is invalid`);
    }
    if (entry.kind === "file" && entry.mode !== "100644" && entry.mode !== "100755") {
      throw new VerificationArtifactError(`snapshot manifest entry ${index} file mode is invalid`);
    }
    return {
      path: entry.path,
      kind: entry.kind,
      mode: entry.mode,
      oid: entry.oid,
      sha256: entry.sha256,
      size: entry.size as number,
    };
  });
  return { version: 2, head: record.head, entries };
}

export type CandidateSnapshotInspection =
  | {
      ok: true;
      identity: string;
      manifestSha: string;
      manifest: CandidateManifest;
      snapshotDir: string;
      blobDir: string;
    }
  | { ok: false; reason: string };

/**
 * Read-only artifact integrity validation: manifest digest, entry shape, and
 * every referenced blob's presence, size, and SHA-256.
 */
export function inspectCandidateSnapshot(input: {
  coordinationDir: string;
  implementationId: string;
  candidateIdentity: string;
}): CandidateSnapshotInspection {
  if (typeof input.candidateIdentity !== "string" || !/^sha256:[0-9a-f]{64}$/.test(input.candidateIdentity)) {
    return { ok: false, reason: "candidate identity is invalid" };
  }
  const identityHex = input.candidateIdentity.slice("sha256:".length);
  try {
    assertImplementationId(input.implementationId);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const snapshotDirResult = resolveArtifactDirectory(
    input.coordinationDir,
    input.implementationId,
    [identityHex],
    false,
  );
  if (!snapshotDirResult.ok) return { ok: false, reason: snapshotDirResult.reason };
  const blobDirResult = resolveArtifactDirectory(input.coordinationDir, input.implementationId, ["blobs"], false);
  if (!blobDirResult.ok) return { ok: false, reason: blobDirResult.reason };
  const snapshotDir = snapshotDirResult.path;
  const blobDir = blobDirResult.path;
  const manifestRead = readRegularFileNoFollow(join(snapshotDir, "manifest.json"), MAX_SNAPSHOT_MANIFEST_BYTES);
  if (!manifestRead.ok) {
    return { ok: false, reason: `snapshot manifest is unavailable (${manifestRead.reason})` };
  }
  let manifest: CandidateManifest;
  try {
    manifest = normalizeManifest(JSON.parse(manifestRead.bytes.toString("utf8")));
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const manifestSha = candidateManifestSha(manifest);
  if (`sha256:${manifestSha}` !== input.candidateIdentity) {
    return { ok: false, reason: "snapshot manifest does not reproduce the recorded candidate identity" };
  }
  for (const entry of manifest.entries) {
    if (entry.kind === "deleted") continue;
    const blob = readVerifiedBlob(blobDir, entry);
    if (!blob.ok) return { ok: false, reason: blob.reason };
  }
  return { ok: true, identity: input.candidateIdentity, manifestSha, manifest, snapshotDir, blobDir };
}

function ensureDirectoryWithoutSymlinks(root: string, segments: string[]): string {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(current);
    } catch {
      stat = null;
    }
    if (stat == null) {
      mkdirSync(current, { mode: 0o755 });
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new VerificationArtifactError(`refusing to write through a non-directory snapshot target: ${current}`);
    }
  }
  return current;
}

/**
 * Overlay a recorded candidate onto a target directory (typically a fresh
 * clone checked out at the recorded HEAD). Only manifest-listed paths are
 * written or removed; parent symlinks are never followed.
 */
export function applyCandidateSnapshot(input: {
  coordinationDir: string;
  implementationId: string;
  candidateIdentity: string;
  targetDir: string;
}): { files: number; symlinks: number; deleted: number } {
  if (!isAbsolute(input.targetDir)) {
    throw new VerificationArtifactError("The snapshot target directory must be absolute.");
  }
  const inspected = inspectCandidateSnapshot(input);
  if (!inspected.ok) {
    throw new VerificationArtifactError(`Cannot restore snapshot: ${inspected.reason}`);
  }
  const root = resolve(input.targetDir);
  mkdirSync(root, { recursive: true, mode: 0o755 });
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new VerificationArtifactError("The snapshot target must be a real directory, not a symlink.");
  }
  let files = 0;
  let symlinks = 0;
  let deleted = 0;
  for (const entry of inspected.manifest.entries) {
    const segments = entry.path.split("/");
    const parent = ensureDirectoryWithoutSymlinks(root, segments.slice(0, -1));
    const target = join(parent, segments[segments.length - 1]);
    if (!target.startsWith(`${root}${sep}`)) {
      throw new VerificationArtifactError(`Refusing a snapshot path outside the target: ${entry.path}`);
    }
    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(target);
    } catch {
      existing = null;
    }
    if (entry.kind === "deleted") {
      if (existing == null) continue;
      if (existing.isDirectory() && !existing.isSymbolicLink()) {
        throw new VerificationArtifactError(`Refusing to delete a directory while restoring ${entry.path}`);
      }
      unlinkSync(target);
      deleted += 1;
      continue;
    }
    const blob = readVerifiedBlob(inspected.blobDir, entry);
    if (!blob.ok) throw new VerificationArtifactError(`Cannot restore snapshot: ${blob.reason}`);
    const bytes = blob.bytes;
    if (existing?.isDirectory() && !existing.isSymbolicLink()) {
      throw new VerificationArtifactError(`Refusing to overwrite a directory while restoring ${entry.path}`);
    }
    if (entry.kind === "symlink") {
      if (existing) unlinkSync(target);
      symlinkSync(bytes.toString("utf8"), target);
      symlinks += 1;
      continue;
    }
    const temp = `${target}.tmp-${randomUUID()}`;
    writeFileSync(temp, bytes, { mode: entry.mode === "100755" ? 0o755 : 0o644 });
    chmodSync(temp, entry.mode === "100755" ? 0o755 : 0o644);
    renameSync(temp, target);
    files += 1;
  }
  return { files, symlinks, deleted };
}
// ── Durable ledger ───────────────────────────────────────────────────────────

const MAX_VERIFICATION_RECORDS = 64;
const MAX_SNAPSHOT_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_CONTRACT_REF_CHARS = 500;
const MAX_CONTRACT_REVISION_CHARS = 200;
const MAX_COMMAND_CHARS = 1_000;
const MAX_CLAIM_CHARS = 2_000;
const MAX_EVIDENCE_REF_CHARS = 1_000;

export type VerificationKind = "check" | "review" | "claim" | "acceptance" | "completion";

export type VerificationClassification =
  | "behavioral-pass"
  | "behavioral-red"
  | "fixture-failure"
  | "infrastructure-failure"
  | "unverified-claim"
  /** Supervisor acceptance of the exact recorded candidate; only for kind=acceptance. */
  | "supervisor-acceptance"
  /** The supervisor's record of an owner's `Complete` report for the exact candidate; only for kind=completion. */
  | "owner-completion";

export type ReviewKind = "standards" | "spec";
export type VerificationResult = "passed" | "failed";
export type ReviewResult = "pass" | "defect";

/** Structured runtime metadata only; no arbitrary environment values. */
export interface SafeEnvironment {
  runtime: "node";
  nodeVersion: string;
  platform: string;
  arch: string;
  ci: boolean;
  nodeEnv: "development" | "test" | "production" | "staging" | null;
}

export interface VerificationContract {
  ref: string;
  revision: string | null;
}

export interface VerificationTotals {
  tests: number;
  passed: number;
  failed: number;
}

/** Durable reference to the content-addressed snapshot artifact for a record. */
export interface CandidateSnapshotRef {
  identity: string;
  manifestSha: string;
  createdAt: number;
}

export interface VerificationRecord {
  id: string;
  sequence: number;
  recordedAt: number;
  recordedBySessionId: string;
  kind: VerificationKind;
  contract: VerificationContract;
  candidate: CandidateSnapshot;
  /** Artifact binding; required for check/review/acceptance/completion, optional for claims. */
  snapshot: CandidateSnapshotRef | null;
  environment: SafeEnvironment;
  checkCommand: string | null;
  classification: VerificationClassification;
  result: VerificationResult;
  behavioralClaim: string;
  evidenceRef: string;
  reviewKind: ReviewKind | null;
  reviewResult: ReviewResult | null;
  totals: VerificationTotals | null;
  /** Ref the patch-id was measured against (record `base`), or null. */
  base: string | null;
  /** `git patch-id --stable` of the diff from merge-base(base, HEAD) to HEAD; null without base, dirty, or empty diff. */
  patchId: string | null;
  /** The owner generation whose `Complete` report a completion record cites; null for every other kind. */
  ownerGeneration: number | null;
}

export interface VerificationLedger {
  version: 1;
  records: VerificationRecord[];
  /** Records dropped by the bounded history, never silently replaced. */
  omitted: number;
  nextSequence: number;
  updatedAt: number;
}

export interface VerificationRecordInput {
  kind: VerificationKind;
  contract: VerificationContract;
  candidate: CandidateSnapshot;
  snapshot: CandidateSnapshotRef | null;
  checkCommand: string | null;
  classification: VerificationClassification;
  result: VerificationResult;
  behavioralClaim: string;
  evidenceRef: string;
  reviewKind: ReviewKind | null;
  reviewResult: ReviewResult | null;
  totals: VerificationTotals | null;
  /** Ref the patch-id is measured against, or null. */
  base: string | null;
  /** Precomputed `git patch-id --stable` for a clean candidate at `base`, or null. */
  patchId: string | null;
  /** Required for kind=completion: the generation that reported `Complete`. Omitted or null for every other kind. */
  ownerGeneration?: number | null;
}

export class VerificationInputError extends Error {
  readonly code: "invalid";
  constructor(message: string) {
    super(message);
    this.name = "VerificationInputError";
    this.code = "invalid";
  }
}

const KINDS: readonly VerificationKind[] = ["check", "review", "claim", "acceptance", "completion"];
const CLASSIFICATIONS: readonly VerificationClassification[] = [
  "behavioral-pass",
  "behavioral-red",
  "fixture-failure",
  "infrastructure-failure",
  "unverified-claim",
  "supervisor-acceptance",
  "owner-completion",
];
const REVIEW_KINDS: readonly ReviewKind[] = ["standards", "spec"];
const RESULTS: readonly VerificationResult[] = ["passed", "failed"];
const REVIEW_RESULTS: readonly ReviewResult[] = ["pass", "defect"];
const NODE_ENVS: readonly NonNullable<SafeEnvironment["nodeEnv"]>[] = [
  "development",
  "test",
  "production",
  "staging",
];

/**
 * Structured environment description. Deliberately not a dump of `process.env`:
 * only derived runtime facts and a validated `NODE_ENV`/`CI` boolean are kept.
 */
export function describeSafeEnvironment(env: NodeJS.ProcessEnv = process.env): SafeEnvironment {
  const nodeEnv = env.NODE_ENV;
  return {
    runtime: "node",
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    ci: env.CI === "true" || env.CI === "1" || !!env.GITHUB_ACTIONS,
    nodeEnv: NODE_ENVS.includes(nodeEnv as NonNullable<SafeEnvironment["nodeEnv"]>)
      ? (nodeEnv as NonNullable<SafeEnvironment["nodeEnv"]>)
      : null,
  };
}

/** Strict parser for a stored environment description; never regenerated. */
function normalizeEnvironment(value: unknown): SafeEnvironment {
  if (typeof value !== "object" || value == null) {
    throw new VerificationInputError("the recorded environment is missing");
  }
  const entry = value as Record<string, unknown>;
  if (entry.runtime !== "node") throw new VerificationInputError("the recorded environment runtime is invalid");
  if (typeof entry.nodeVersion !== "string" || entry.nodeVersion.length > 64) {
    throw new VerificationInputError("the recorded node version is invalid");
  }
  if (typeof entry.platform !== "string" || entry.platform.length > 64) {
    throw new VerificationInputError("the recorded platform is invalid");
  }
  if (typeof entry.arch !== "string" || entry.arch.length > 64) {
    throw new VerificationInputError("the recorded architecture is invalid");
  }
  if (typeof entry.ci !== "boolean") throw new VerificationInputError("the recorded ci flag is invalid");
  const nodeEnv =
    entry.nodeEnv === null
      ? null
      : NODE_ENVS.includes(entry.nodeEnv as NonNullable<SafeEnvironment["nodeEnv"]>)
        ? (entry.nodeEnv as NonNullable<SafeEnvironment["nodeEnv"]>)
        : undefined;
  if (nodeEnv === undefined) throw new VerificationInputError("the recorded nodeEnv is invalid");
  return {
    runtime: "node",
    nodeVersion: entry.nodeVersion,
    platform: entry.platform,
    arch: entry.arch,
    ci: entry.ci,
    nodeEnv,
  };
}

/** Credentials must not be pasted into the free-text fields either. */
const SENSITIVE_TEXT_PATTERNS: readonly RegExp[] = [
  // key=value / Authorization: ...
  /(?:^|[\s"'])[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization|bearer|credential)[A-Za-z0-9_.-]*\s*[:=]\s*\S+/i,
  // --token=value / --password value / -H 'Authorization: Bearer ...'
  /(?:^|\s)--?(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|auth)\b\s*=?\s*\S+/i,
  // URL user:password@host
  /[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]+:[^\/\s@]+@/i,
  // Bearer/Basic credentials and well-known token shapes
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+\/=-]{8,}/i,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,})/,
];

function assertSafeText(value: string, field: string, max: number): string {
  const trimmed = value.trim();
  if (!trimmed) throw new VerificationInputError(`${field} must not be empty.`);
  if (trimmed.length > max) throw new VerificationInputError(`${field} exceeds ${max} characters.`);
  if (SENSITIVE_TEXT_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    throw new VerificationInputError(
      `${field} looks like it contains a credential assignment; remove the secret value before recording evidence.`,
    );
  }
  return trimmed;
}

function optionalSafeText(value: string | null, field: string, max: number): string | null {
  if (value == null) return null;
  return assertSafeText(value, field, max);
}

function normalizeBase(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw new VerificationInputError("base must be a git ref name or null.");
  if (!value.trim()) throw new VerificationInputError("base must not be empty.");
  if (value.length > MAX_BASE_CHARS) throw new VerificationInputError(`base exceeds ${MAX_BASE_CHARS} characters.`);
  return value;
}

function normalizePatchId(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || !PATCH_ID_RE.test(value)) {
    throw new VerificationInputError("patchId must be a lowercase hex object id (40 or 64 characters) or null.");
  }
  return value;
}

function assertTotals(totals: VerificationTotals | null): VerificationTotals | null {
  if (totals == null) return null;
  for (const key of ["tests", "passed", "failed"] as const) {
    const value = totals[key];
    if (!Number.isInteger(value) || value < 0) {
      throw new VerificationInputError(`totals.${key} must be a non-negative integer.`);
    }
  }
  return { tests: totals.tests, passed: totals.passed, failed: totals.failed };
}

function normalizeOwnerGeneration(kind: VerificationKind, value: unknown): number | null {
  if (kind !== "completion") {
    if (value != null) throw new VerificationInputError("owner_generation is only valid for kind=completion.");
    return null;
  }
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new VerificationInputError(
      "A completion record requires owner_generation: the positive integer generation that reported Complete.",
    );
  }
  return value as number;
}

function assertClassification(
  kind: VerificationKind,
  classification: VerificationClassification,
  result: VerificationResult,
  reviewKind: ReviewKind | null,
  reviewResult: ReviewResult | null,
  checkCommand: string | null,
): void {
  if (!KINDS.includes(kind)) throw new VerificationInputError(`Unknown verification kind "${String(kind)}".`);
  if (!CLASSIFICATIONS.includes(classification)) {
    throw new VerificationInputError(`Unknown classification "${String(classification)}".`);
  }
  if (!RESULTS.includes(result)) throw new VerificationInputError(`Unknown result "${String(result)}".`);
  // Supervisor acceptance is its own kind: it is never a check or a review, it
  // always records result=passed, and it carries none of their fields.
  if (kind === "acceptance") {
    if (classification !== "supervisor-acceptance") {
      throw new VerificationInputError(
        "An acceptance record is always classification supervisor-acceptance; it is never a check or a review.",
      );
    }
    if (result !== "passed") {
      throw new VerificationInputError("An acceptance record is always result=passed.");
    }
    if (checkCommand) {
      throw new VerificationInputError(
        "An acceptance record is not a check; check_command is not valid for kind=acceptance.",
      );
    }
    if (reviewKind != null || reviewResult != null) {
      throw new VerificationInputError(
        "An acceptance record is not a review; review_kind/review_result are not valid for kind=acceptance.",
      );
    }
    return;
  }
  if (classification === "supervisor-acceptance") {
    throw new VerificationInputError("supervisor-acceptance is only valid for kind=acceptance.");
  }
  // A completion record cites the owner's Complete report: like acceptance it
  // is its own kind, always passed, and carries no check or review fields.
  if (kind === "completion") {
    if (classification !== "owner-completion") {
      throw new VerificationInputError("A completion record is always classification owner-completion.");
    }
    if (result !== "passed") throw new VerificationInputError("A completion record is always result=passed.");
    if (checkCommand) {
      throw new VerificationInputError("A completion record is not a check; check_command is not valid for kind=completion.");
    }
    if (reviewKind != null || reviewResult != null) {
      throw new VerificationInputError(
        "A completion record is not a review; review_kind/review_result are not valid for kind=completion.",
      );
    }
    return;
  }
  if (classification === "owner-completion") {
    throw new VerificationInputError("owner-completion is only valid for kind=completion.");
  }
  if (kind === "claim" && classification !== "unverified-claim") {
    throw new VerificationInputError("A worker claim is unverified-claim evidence; it cannot be a passing check.");
  }
  if (kind !== "claim" && classification === "unverified-claim") {
    throw new VerificationInputError("unverified-claim is only valid for kind=claim.");
  }
  if (classification === "behavioral-pass" && result !== "passed") {
    throw new VerificationInputError("behavioral-pass evidence must record result=passed.");
  }
  if (classification === "behavioral-red" && result !== "failed") {
    throw new VerificationInputError("behavioral-red evidence must record result=failed.");
  }
  if (kind === "check" && !checkCommand) {
    throw new VerificationInputError("A check record requires the exact check command.");
  }
  if (kind === "review") {
    if (reviewKind == null || !REVIEW_KINDS.includes(reviewKind)) {
      throw new VerificationInputError("A review record requires review_kind standards or spec.");
    }
    if (reviewResult == null || !REVIEW_RESULTS.includes(reviewResult)) {
      throw new VerificationInputError("A review record requires review_result pass or defect.");
    }
    if ((reviewResult === "pass") !== (result === "passed")) {
      throw new VerificationInputError("review_result must agree with result.");
    }
  } else if (reviewKind != null || reviewResult != null) {
    throw new VerificationInputError("review_kind/review_result are only valid for kind=review.");
  }
}

function normalizeCandidate(value: CandidateSnapshot): CandidateSnapshot {
  if (!value || typeof value !== "object") throw new VerificationInputError("A candidate snapshot is required.");
  if (value.state !== "clean" && value.state !== "dirty") {
    throw new VerificationInputError(
      "Only a clean/dirty exact candidate snapshot can be recorded; unsupported and unavailable snapshots cannot be certified.",
    );
  }
  if (value.exact !== true || value.identity == null) {
    throw new VerificationInputError(
      "Only an exact candidate snapshot can be recorded; an unavailable or unsupported snapshot cannot be certified.",
    );
  }
  if (value.truncated === true) {
    throw new VerificationInputError("A truncated candidate snapshot cannot be certified exact.");
  }
  if (value.sensitivePathsDetected !== 0) {
    throw new VerificationInputError("A candidate with sensitive tracked/dirty paths cannot be certified exact.");
  }
  if (typeof value.identity !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.identity)) {
    throw new VerificationInputError("The candidate identity is not a sha256 manifest identity.");
  }
  if (typeof value.head !== "string" || !/^[0-9a-f]{40,64}$/.test(value.head)) {
    throw new VerificationInputError("The candidate head identity is invalid or missing.");
  }
  if (
    typeof value.worktree !== "string" ||
    !value.worktree ||
    value.worktree.length > MAX_IDENTITY_PATH_CHARS ||
    !isAbsolute(value.worktree)
  ) {
    throw new VerificationInputError("The candidate worktree must be a bounded absolute path.");
  }
  if (!Number.isInteger(value.entries) || value.entries < 0 || value.entries > MAX_CANDIDATE_ENTRIES) {
    throw new VerificationInputError("The candidate entry count is invalid.");
  }
  if (typeof value.dirty !== "boolean" || typeof value.truncated !== "boolean") {
    throw new VerificationInputError("The candidate dirty/truncated flags are invalid.");
  }
  if (
    !Number.isInteger(value.sensitivePathsDetected) ||
    value.sensitivePathsDetected < 0 ||
    value.sensitivePathsDetected > MAX_CANDIDATE_ENTRIES
  ) {
    throw new VerificationInputError("The candidate sensitive-path count is invalid.");
  }
  if (typeof value.observedAt !== "number" || !Number.isFinite(value.observedAt)) {
    throw new VerificationInputError("The candidate observation time is invalid.");
  }
  return {
    state: value.state,
    identity: value.identity,
    exact: true,
    dirty: value.dirty === true,
    head: value.head,
    worktree: value.worktree,
    entries: value.entries,
    truncated: false,
    sensitivePathsDetected: 0,
    // The capture error is not evidence; only structured facts are persisted.
    error: null,
    observedAt: value.observedAt,
  };
}

function normalizeSnapshotRef(
  value: CandidateSnapshotRef | null | undefined,
  candidate: CandidateSnapshot,
  kind: VerificationKind,
  allowMissing = false,
): CandidateSnapshotRef | null {
  if (value == null) {
    if (kind !== "claim" && !allowMissing) {
      throw new VerificationInputError(
        "A check/review/acceptance/completion record requires a durable content-addressed snapshot artifact; capture it before recording.",
      );
    }
    return null;
  }
  if (typeof value !== "object") throw new VerificationInputError("The snapshot reference is invalid.");
  if (typeof value.identity !== "string" || value.identity !== candidate.identity) {
    throw new VerificationInputError("The snapshot reference identity does not match the recorded candidate.");
  }
  if (typeof value.manifestSha !== "string" || !/^[0-9a-f]{64}$/.test(value.manifestSha)) {
    throw new VerificationInputError("The snapshot manifest identity is invalid.");
  }
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) {
    throw new VerificationInputError("The snapshot creation time is invalid.");
  }
  return { identity: value.identity, manifestSha: value.manifestSha, createdAt: value.createdAt };
}

function normalizeInput(
  input: VerificationRecordInput,
  environment: SafeEnvironment = describeSafeEnvironment(),
  options: { allowMissingSnapshot?: boolean } = {},
): Omit<VerificationRecord, "id" | "sequence" | "recordedAt" | "recordedBySessionId"> {
  const contractRef = assertSafeText(input.contract?.ref ?? "", "contract.ref", MAX_CONTRACT_REF_CHARS);
  const contractRevision =
    input.contract?.revision == null
      ? null
      : assertSafeText(input.contract.revision, "contract.revision", MAX_CONTRACT_REVISION_CHARS);
  const checkCommand = optionalSafeText(input.checkCommand, "check_command", MAX_COMMAND_CHARS);
  const behavioralClaim = assertSafeText(input.behavioralClaim, "behavioral_claim", MAX_CLAIM_CHARS);
  const evidenceRef = assertSafeText(input.evidenceRef, "evidence_ref", MAX_EVIDENCE_REF_CHARS);
  assertClassification(
    input.kind,
    input.classification,
    input.result,
    input.reviewKind,
    input.reviewResult,
    checkCommand,
  );
  return {
    kind: input.kind,
    contract: { ref: contractRef, revision: contractRevision },
    candidate: normalizeCandidate(input.candidate),
    snapshot: normalizeSnapshotRef(input.snapshot, input.candidate, input.kind, options.allowMissingSnapshot),
    environment: normalizeEnvironment(environment),
    checkCommand,
    classification: input.classification,
    result: input.result,
    behavioralClaim,
    evidenceRef,
    reviewKind: input.reviewKind,
    reviewResult: input.reviewResult,
    totals: assertTotals(input.totals),
    base: normalizeBase(input.base),
    patchId: normalizePatchId(input.patchId),
    ownerGeneration: normalizeOwnerGeneration(input.kind, input.ownerGeneration),
  };
}

/**
 * Append one record. The ledger is append-mostly: bounded history drops the
 * oldest records and reports the omission instead of rewriting them.
 */
export function appendVerificationRecord(
  ledger: VerificationLedger | null,
  input: VerificationRecordInput,
  meta: { now: () => number; sessionId: string },
): VerificationLedger {
  const base: VerificationLedger = ledger ?? {
    version: 1,
    records: [],
    omitted: 0,
    nextSequence: 1,
    updatedAt: 0,
  };
  const now = meta.now();
  const sequence = Number.isInteger(base.nextSequence) && base.nextSequence > 0 ? base.nextSequence : 1;
  const normalized = normalizeInput(input);
  const record: VerificationRecord = {
    ...normalized,
    id: `verification-${sequence}`,
    sequence,
    recordedAt: now,
    recordedBySessionId: meta.sessionId || "unknown",
  };
  const all = [...base.records, record];
  const overflow = Math.max(0, all.length - MAX_VERIFICATION_RECORDS);
  const records = overflow > 0 ? all.slice(overflow) : all;
  return {
    version: 1,
    records,
    omitted: base.omitted + overflow,
    nextSequence: sequence + 1,
    updatedAt: now,
  };
}

/** Strict load-time validation of the durable ledger. */
export function validateVerificationLedger(
  value: unknown,
): { ok: true; ledger: VerificationLedger } | { ok: false; reason: string } {
  if (value == null) return { ok: true, ledger: { version: 1, records: [], omitted: 0, nextSequence: 1, updatedAt: 0 } };
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "verification ledger must be an object" };
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return { ok: false, reason: `unsupported verification ledger version ${String(record.version)}` };
  if (!Array.isArray(record.records)) return { ok: false, reason: "verification records must be an array" };
  if (!Number.isInteger(record.omitted) || (record.omitted as number) < 0) {
    return { ok: false, reason: "verification omitted count is invalid" };
  }
  if (!Number.isInteger(record.nextSequence) || (record.nextSequence as number) < 1) {
    return { ok: false, reason: "verification nextSequence is invalid" };
  }
  if (typeof record.updatedAt !== "number" || !Number.isFinite(record.updatedAt)) {
    return { ok: false, reason: "verification updatedAt is invalid" };
  }
  const records: VerificationRecord[] = [];
  for (const [index, raw] of record.records.entries()) {
    if (typeof raw !== "object" || raw == null) return { ok: false, reason: `verification record ${index} is not an object` };
    const entry = raw as Record<string, unknown>;
    try {
      // SAFETY: `entry` is untrusted registry JSON. normalizeInput validates every
      // field (kind/classification/result, contract/text bounds, candidate shape,
      // snapshot binding, and stored environment) and throws VerificationInputError
      // before the value is accepted as a VerificationRecordInput. Nothing is
      // trusted from the cast itself.
      // Legacy/oldly-written records without an artifact binding remain
      // inspectable history and project as `unverified`, never as current.
      const normalized = normalizeInput(
        entry as unknown as VerificationRecordInput,
        entry.environment as SafeEnvironment,
        { allowMissingSnapshot: true },
      );
      const sequence = entry.sequence;
      const recordedAt = entry.recordedAt;
      const id = entry.id;
      const recordedBySessionId = entry.recordedBySessionId;
      if (!Number.isInteger(sequence) || (sequence as number) < 1) {
        return { ok: false, reason: `verification record ${index} sequence is invalid` };
      }
      if (typeof recordedAt !== "number" || !Number.isFinite(recordedAt)) {
        return { ok: false, reason: `verification record ${index} recordedAt is invalid` };
      }
      if (typeof id !== "string" || !id) return { ok: false, reason: `verification record ${index} id is invalid` };
      if (typeof recordedBySessionId !== "string" || !recordedBySessionId) {
        return { ok: false, reason: `verification record ${index} recorder is invalid` };
      }
      records.push({
        ...normalized,
        id,
        sequence: sequence as number,
        recordedAt,
        recordedBySessionId,
      });
    } catch (error) {
      return {
        ok: false,
        reason: `verification record ${index} is invalid: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return {
    ok: true,
    ledger: {
      version: 1,
      records: records.slice(-MAX_VERIFICATION_RECORDS),
      omitted: record.omitted as number,
      nextSequence: record.nextSequence as number,
      updatedAt: record.updatedAt,
    },
  };
}

// ── Continuation projection ──────────────────────────────────────────────────

export type EvidenceStatus = "applicable" | "stale" | "missing" | "unverified";

export interface EvidenceCategory {
  status: EvidenceStatus;
  /** True only for the latest applicable passing record; never inferred from totals. */
  passing: boolean | null;
  /**
   * True only when the latest applicable check is a fixture/infrastructure
   * failure: inconclusive evidence, neither a pass nor behavioural red. The one
   * predicate every renderer shares.
   */
  inconclusive: boolean;
  applicable: number;
  /** Applicable records that are carried by an unchanged patch-id. */
  carried: number;
  stale: number;
  unverified: number;
  latestApplicableId: string | null;
}

export interface ProjectedVerificationRecord extends VerificationRecord {
  status: EvidenceStatus;
  statusReason: string;
  /** True only for a review carried after a rebase by an unchanged patch-id. */
  carried: boolean;
  /** Explicit: aggregate suite totals never stand in for correctness. */
  aggregateTotalsAreProof: false;
}

export interface VerificationProjection {
  view: "verification";
  authority: "registry-verification-ledger";
  currentCandidate: CandidateSnapshot | null;
  candidateBinding: "current" | "stale" | "missing" | "unverified";
  ledger: { records: number; omitted: number; updatedAt: number | null };
  checks: EvidenceCategory;
  reviews: { standards: EvidenceCategory; spec: EvidenceCategory };
  claims: EvidenceCategory;
  records: ProjectedVerificationRecord[];
  blockingEvidence: Array<{ id: string; kind: VerificationKind; reason: string }>;
  /**
   * Supervisor acceptance evidence for the exact current candidate. The ledger
   * projection never establishes acceptance by itself: the derived milestones
   * view decides `accepted` from this record plus applicable passing checks and
   * Standards/Spec reviews and the absence of blocking evidence.
   */
  acceptance: EvidenceCategory & { authority: "supervisor-only"; established: false; note: string };
  /**
   * Supervisor records of an owner's `Complete` report for the exact current
   * candidate. The milestones view requires one before acceptance whenever the
   * implementation has no live owner.
   */
  completion: EvidenceCategory;
  limitations: string[];
  note: string;
}

function recordStatus(
  record: VerificationRecord,
  current: CandidateSnapshot | null,
  validateSnapshot: ((record: VerificationRecord) => { ok: true } | { ok: false; reason: string }) | undefined,
): { status: EvidenceStatus; reason: string } {
  if (record.kind === "claim" || record.classification === "unverified-claim") {
    return { status: "unverified", reason: "Worker-reported claim; no command or independent evidence is recorded." };
  }
  if (!record.candidate.exact || record.candidate.identity == null) {
    return { status: "unverified", reason: "The recorded candidate was not exact." };
  }
  if (!current) {
    return { status: "unverified", reason: "No current candidate snapshot is available." };
  }
  if (!current.exact || current.identity == null) {
    return { status: "unverified", reason: "The current worktree cannot be captured exactly." };
  }
  if (record.candidate.worktree !== current.worktree) {
    return { status: "unverified", reason: "The record was taken against a different worktree." };
  }
  if (record.candidate.identity !== current.identity) {
    return { status: "stale", reason: "The worktree no longer reproduces the recorded candidate." };
  }
  // Applicability requires the durable snapshot artifact to be present and
  // intact. A missing/tampered artifact unverifies evidence even when the
  // current worktree happens to match the recorded identity.
  if (!record.snapshot) {
    return { status: "unverified", reason: "No durable candidate snapshot artifact was recorded." };
  }
  if (!validateSnapshot) {
    return { status: "unverified", reason: "Candidate snapshot artifacts could not be validated." };
  }
  const artifact = validateSnapshot(record);
  if (!artifact.ok) {
    return { status: "unverified", reason: `The candidate snapshot artifact failed validation: ${artifact.reason}` };
  }
  return { status: "applicable", reason: "The worktree reproduces the recorded exact candidate and its snapshot artifact is intact." };
}

function category(records: ProjectedVerificationRecord[], fallbackUnverified: boolean): EvidenceCategory {
  const applicable = records.filter((record) => record.status === "applicable");
  const latestApplicable = applicable.reduce<ProjectedVerificationRecord | null>(
    (latest, record) => (latest == null || record.sequence > latest.sequence ? record : latest),
    null,
  );
  const status: EvidenceStatus =
    applicable.length > 0
      ? "applicable"
      : records.some((record) => record.status === "stale")
        ? "stale"
        : records.length > 0 || fallbackUnverified
          ? "unverified"
          : "missing";
  let passing: boolean | null = null;
  if (latestApplicable) {
    if (latestApplicable.kind === "review") {
      passing = latestApplicable.reviewResult === "pass";
    } else if (latestApplicable.kind === "acceptance") {
      // Presence of an applicable supervisor acceptance claim; the milestone
      // still requires green checks and both reviews alongside it.
      passing = latestApplicable.classification === "supervisor-acceptance" && latestApplicable.result === "passed";
    } else if (latestApplicable.kind === "completion") {
      passing = latestApplicable.classification === "owner-completion" && latestApplicable.result === "passed";
    } else if (latestApplicable.classification === "behavioral-pass") {
      passing = latestApplicable.result === "passed";
    } else if (latestApplicable.classification === "behavioral-red") {
      passing = false;
    }
    // Fixture/infrastructure failures are inconclusive: neither a pass nor a
    // reproduced behavioral defect.
  }
  return {
    status,
    passing,
    inconclusive:
      status === "applicable" &&
      passing === null &&
      (latestApplicable?.classification === "fixture-failure" ||
        latestApplicable?.classification === "infrastructure-failure"),
    applicable: applicable.length,
    carried: applicable.filter((record) => record.carried).length,
    stale: records.filter((record) => record.status === "stale").length,
    unverified: records.filter((record) => record.status === "unverified").length,
    latestApplicableId: latestApplicable?.id ?? null,
  };
}

/**
 * Whether a stale review carries across a rebase: same worktree, clean exact
 * current candidate, recorded patch-id equal to the current patch-id at the
 * record's `base`, and an intact snapshot artifact. Checks and acceptance
 * never carry.
 */
function reviewCarries(
  record: VerificationRecord,
  current: CandidateSnapshot | null,
  options: {
    validateSnapshot?: (record: VerificationRecord) => { ok: true } | { ok: false; reason: string };
    currentPatchId?: (base: string) => string | null;
  },
): boolean {
  if (record.kind !== "review") return false;
  if (!current || !current.exact || current.identity == null || current.dirty) return false;
  if (record.candidate.worktree !== current.worktree) return false;
  if (record.base == null || record.patchId == null) return false;
  if (options.currentPatchId?.(record.base) !== record.patchId) return false;
  if (!record.snapshot || !options.validateSnapshot) return false;
  return options.validateSnapshot(record).ok;
}

/**
 * Project the ledger against the worktree as it is now. Nothing here grants
 * acceptance: `applicable` means "this evidence describes the exact current
 * candidate", not "the work is correct".
 */
export function projectVerification(
  ledger: VerificationLedger | null,
  options: {
    currentCandidate: CandidateSnapshot | null;
    validateSnapshot?: (record: VerificationRecord) => { ok: true } | { ok: false; reason: string };
    currentPatchId?: (base: string) => string | null;
  },
): VerificationProjection {
  const current = options.currentCandidate;
  const records: ProjectedVerificationRecord[] = (ledger?.records ?? []).map((record) => {
    const status = recordStatus(record, current, options.validateSnapshot);
    if (status.status === "stale" && reviewCarries(record, current, options)) {
      return {
        ...record,
        status: "applicable",
        statusReason:
          `The ticket's patch-id at ${record.base} is unchanged since review; review carried after rebase.`,
        carried: true,
        aggregateTotalsAreProof: false,
      };
    }
    return { ...record, status: status.status, statusReason: status.reason, carried: false, aggregateTotalsAreProof: false };
  });
  const checks = records.filter((record) => record.kind === "check");
  const standards = records.filter((record) => record.kind === "review" && record.reviewKind === "standards");
  const spec = records.filter((record) => record.kind === "review" && record.reviewKind === "spec");
  const claims = records.filter((record) => record.kind === "claim");
  const acceptances = records.filter((record) => record.kind === "acceptance");
  const completions = records.filter((record) => record.kind === "completion");
  const latest = records.reduce<ProjectedVerificationRecord | null>(
    (winner, record) => (winner == null || record.sequence > winner.sequence ? record : winner),
    null,
  );
  const candidateBinding: VerificationProjection["candidateBinding"] =
    records.length === 0
      ? "missing"
      : !current || !current.exact || current.identity == null
        ? "unverified"
        : latest?.status === "applicable"
          ? "current"
          : latest?.status === "stale"
            ? "stale"
            : "unverified";
  const blockingEvidence = records
    .filter(
      (record) =>
        record.status === "applicable" &&
        ((record.kind === "review" && record.reviewResult === "defect") ||
          (record.kind === "check" && record.classification === "behavioral-red" && record.result === "failed")),
    )
    .map((record) => ({ id: record.id, kind: record.kind, reason: record.behavioralClaim }));
  const limitations: string[] = [
    "Evidence is registry-recorded and bound to exact candidate identities plus durable content-addressed snapshot artifacts; an `applicable` record is not proof of correctness.",
    "Aggregate test totals are displayed but never treated as correctness or acceptance evidence.",
  ];
  if (records.length === 0) {
    limitations.push("No verification records exist; absence is missing evidence, not verified clean.");
  }
  if (ledger && ledger.omitted > 0) {
    limitations.push(`${ledger.omitted} older verification record(s) were dropped by bounded history.`);
  }
  if (!current) limitations.push("No candidate worktree is recorded, so no record can be confirmed current.");
  else if (!current.exact) limitations.push("The current worktree is not an exact snapshot; records stay unverified.");
  if (current && current.sensitivePathsDetected > 0) {
    limitations.push("Sensitive tracked/dirty paths make the current candidate inexact; they are never read.");
  }
  return {
    view: "verification",
    authority: "registry-verification-ledger",
    currentCandidate: current,
    candidateBinding,
    ledger: {
      records: records.length,
      omitted: ledger?.omitted ?? 0,
      updatedAt: ledger?.updatedAt ?? null,
    },
    checks: category(checks, false),
    reviews: {
      standards: category(standards, false),
      spec: category(spec, false),
    },
    claims: category(claims, false),
    records,
    blockingEvidence,
    acceptance: {
      ...category(acceptances, false),
      authority: "supervisor-only",
      established: false,
      note:
        "This ledger records the supervisor's acceptance claim; it never establishes acceptance by itself. The derived " +
        "milestones view reports acceptance as established only while an applicable acceptance record for the exact current " +
        "candidate co-exists with applicable passing checks, Standards and Spec reviews, and no blocking evidence.",
    },
    completion: category(completions, false),
    limitations: limitations.slice(0, 8),
    note:
      "Registry verification ledger: each record names the exact candidate it observed. Records survive reload; edits make earlier " +
      "records stale rather than silently current.",
  };
}
