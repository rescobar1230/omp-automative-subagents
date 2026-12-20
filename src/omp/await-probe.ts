import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import type { AwaitProbe } from "../core/await.ts";
import { readImplementation } from "../core/coordination.ts";
import { buildContinuation } from "./actions/continuation.ts";

interface GitRun {
  ok: boolean;
  stdout: string;
  error: string | null;
}

function assertNever(value: never): never {
  throw new Error(`Unexpected await milestone: ${JSON.stringify(value)}`);
}

function gitEnv(): NodeJS.ProcessEnv {
  // Same shape as core/verification.ts gitEnv: no ambient GIT_DIR/GIT_WORK_TREE
  // and no optional index locks, so a read-only observation never writes.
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

function runGit(repo: string, args: string[]): GitRun {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: gitEnv(),
    maxBuffer: 1024 * 1024,
    timeout: 5_000,
  });
  if (result.error) {
    return { ok: false, stdout: "", error: `${result.error.name}: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-2).join(" ");
    return {
      ok: false,
      stdout: result.stdout ?? "",
      error: detail || `git exited with status ${String(result.status)}`,
    };
  }
  return { ok: true, stdout: result.stdout ?? "", error: null };
}

export function nodeAwaitProbe(coordinationDir: string): AwaitProbe {
  return {
    readImplementation(implementationId) {
      return readImplementation(coordinationDir, implementationId);
    },
    milestone(state, name) {
      const { milestones } = buildContinuation(state);
      switch (name) {
        case "authorized":
          return { established: milestones.authorized.established, detail: milestones.authorized.detail };
        case "in-progress":
          return { established: milestones.inProgress.established, detail: milestones.inProgress.detail };
        case "candidate":
          return { established: milestones.candidate.established, detail: milestones.candidate.detail };
        case "checks":
          return { established: milestones.checks.established, detail: milestones.checks.detail };
        case "reviewed":
          return { established: milestones.reviewed.established, detail: milestones.reviewed.detail };
        case "integrated":
          return { established: milestones.integrated.established, detail: milestones.integrated.detail };
        case "accepted":
          return { established: milestones.accepted.established, detail: milestones.accepted.detail };
        default:
          return assertNever(name);
      }
    },
    resolveRef(repo, ref) {
      const full = runGit(repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        "--symbolic-full-name",
        "--end-of-options",
        ref,
      ]);
      if (!full.ok) {
        return { fullName: null, sha: null, error: full.error ?? "git rev-parse failed" };
      }
      const fullName = full.stdout.trim() || null;
      const shaRun = runGit(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref]);
      const sha = shaRun.ok ? shaRun.stdout.trim() || null : null;
      return { fullName, sha };
    },
    readText(path) {
      try {
        return readFileSync(path, "utf8");
      } catch (error) {
        const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null;
        if (code === "ENOENT") return null;
        throw error;
      }
    },
  };
}
