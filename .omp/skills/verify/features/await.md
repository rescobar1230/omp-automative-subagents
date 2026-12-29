# await

The `await` tool arms one durable condition and returns at once; a condition that already holds returns "Await held" immediately.

## Sub-features

- `await` tool with condition `file-line` (`src/omp/tools/await.ts`, `awaitRequestFromParams` in `src/core/await.ts`)
- immediate held result when the condition already holds (`observeCondition`)
- `omp-await` CLI (`bin/omp-await.mjs`, `src/cli/await.ts`): exit 0 held, 1 still waiting, 2 refused

## How to get to it (user POV)

In an omp session with this extension loaded, call `await` with `{"condition":"file-line","path":"<file>","line":"<exact line>","deadline":"1m","poll":"1s"}`. Seed: `docs/verification/await-rehearsal.md`.

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
- Step 1: Write a file with the awaited line and await it
  - Command: `omp-verify omp prompt --run <run-id> --timeout 300 -- "Run this one bash command: printf 'Run complete.\n' > done.txt && realpath done.txt. Call the printed absolute path F. Then call the await tool once, directly as its own tool call and never from inside eval, with condition file-line, path F, line Run complete., deadline 1m, poll 1s. Quote its result and reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Assert the await tool was called for that line without error
  - Command: `omp-verify omp tools --run <run-id> --expect-called await --expect-args '{"condition":"file-line","line":"Run complete."}' --expect-no-error`
  - Result: exit 0; assertions `tools: called await with {"condition":"file-line","line":"Run complete."}` and `tools: no error` passed
- Step 3: Assert the product's await CLI refuses a poll longer than the deadline
  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/.omp/skills/verify/probe.mjs await 2 <run-id> git-ref <repo> HEAD --deadline 1s --poll 2s`
  - Result: exit 0 with `--expect-exit 0` met; the probe exits 0 only when `omp-await` exits 2 for the refused request

## Gotchas

- `--expect-no-error` covers every main-session call in the run; a failing helper command (for example a mistyped bash line) fails step 2.
- The driving model may call `await` as a bash tool command; `omp tools` reports it as `await` with `via: "bash"`, so step 2 holds either way.
- A call made from inside the `eval` tool (for example `tool.bash({command: "await ..."})`) is not reported by `omp tools` as `await`, so step 2 fails with `no call named await` even when the await held; the step 1 prompt forbids the eval route.
- A wait that has not yet held wakes the session later with one `custom_message`; this journey uses a held condition so the prompt settles at once. The deferred wake is covered by the await rehearsal record.
- `poll` must be at least 1s and no longer than `deadline`; `omp-await` without `--poll` defaults to 10s, so a deadline under 10s needs an explicit `--poll`.
