/**
 * The tmux launch of the next session (Spec #44 "Launch", stories 29–31, 45;
 * Spec #74 "First prompt", story 11): the managed supervisor or, for a plain
 * attempt, the fresh continuation of the same run.
 *
 * The old session splits its own pane and runs a fresh `omp` there. tmux
 * receives the whole command as argv entries, so no shell quoting is involved
 * and the first prompt may contain spaces and JSON. `-e` forwards every `OMP_*`
 * variable of the old process in a deterministic order, because the tmux
 * server's own environment would otherwise replace them. The succession token
 * is a credential: it travels only in the new pane's argv (and therefore its
 * first prompt), never in a record, notice or log.
 */
import { resolve } from "node:path";

import type { SuccessionForm } from "../core/succession.ts";

/**
 * Exit code and arguments of `tmux split-window`: target the old pane, run in
 * the old cwd, print the new pane id, forward the `OMP_*` environment, then run
 * `omp` with the model, optional thinking level, CLI extension paths and the
 * first prompt.
 */
export function splitWindowArgs(input: {
  pane: string;
  cwd: string;
  env: Record<string, string | undefined>;
  model: { provider: string; id: string };
  thinking: string | undefined;
  extensions: string[];
  firstPrompt: string;
}): string[] {
  const forwarded = Object.keys(input.env)
    .filter((key) => key.startsWith("OMP_") && input.env[key] !== undefined)
    .sort();
  const args = ["split-window", "-t", input.pane, "-c", input.cwd, "-P", "-F", "#{pane_id}"];
  for (const key of forwarded) args.push("-e", `${key}=${input.env[key]}`);
  args.push("--", "omp", "--model", `${input.model.provider}/${input.model.id}`);
  if (input.thinking !== undefined) args.push("--thinking", input.thinking);
  for (const path of input.extensions) args.push("-e", path);
  args.push(input.firstPrompt);
  return args;
}

/**
 * The explicit extension paths in the old process's CLI argv, resolved against
 * its cwd. Reads `-e`, `--extension` and `--hook` in value form, and
 * `--extension=` / `--hook=` in attached form; stops at `--`; ignores a missing
 * value and a value of `--`; and never treats `--trusted-extension` as an
 * extension path. Duplicates are dropped, preserving first-seen order, because
 * the loader would load the same absolute path once anyway.
 */
export function cliExtensionPaths(argv: string[], cwd: string): string[] {
  const paths: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") break;
    let value: string | null = null;
    if (arg === "-e" || arg === "--extension" || arg === "--hook") {
      const next = argv[index + 1];
      if (next !== undefined && next !== "--") {
        value = next;
        index += 1;
      }
    } else if (arg.startsWith("--extension=") || arg.startsWith("--hook=")) {
      const attached = arg.slice(arg.indexOf("=") + 1);
      if (attached) value = attached;
    }
    if (value === null) continue;
    const path = resolve(cwd, value);
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

/** The first prompt of the fresh session: claim the token, then read the brief; wording by form. */
export function firstPrompt(input: { briefPath: string; token: string; form: SuccessionForm }): string {
  if (input.form === "plain") {
    // The successor runs the claim as a bash tool command, so the token is the
    // value after `--token`. The JSON form would bind the whole object to the
    // positional `<token>`, and `parseToken` refuses its chain prefix.
    return [
      "You are the continuation of this omp run, launched in a fresh tmux pane.",
      `First call \`subagent_claim_succession --token ${input.token}\`.`,
      `Then read the brief at ${input.briefPath} and continue the current Stage from its "Next Stage" section.`,
      "Do not act before the claim succeeds.",
    ].join(" ");
  }
  const claim = `subagent_claim_succession ${JSON.stringify({ token: input.token })}`;
  return [
    "You are the next supervisor of this omp run, launched in a fresh tmux pane.",
    `First call ${claim} to take over supervisor authority.`,
    `Then read the succession brief at ${input.briefPath} and reconcile it before dispatching further work.`,
    "Do not act as supervisor before the claim succeeds.",
    "Do not ask the user anything while an implementation still runs: decide open choices yourself, and hold owed approvals until work is stopped, just before merge.",
  ].join(" ");
}
