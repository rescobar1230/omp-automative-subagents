# Handoff: starting wave 3

For the session that runs waves 3 and 4 (X1, X2, R1, then L1, L2) of the pi → omp orchestration port. Written on 2026-11-25 by the session that ran waves 1 and 2.

Read this first. Then read:
- `docs/port-plan.md` §6.4 for the wave 3 and 4 tables;
- the two coordination briefs listed in §3.

## 1. Where things stand

**Repo.**
- `/home/rigo/projects/omp-automative-subagents`, branch `main` @ `4c91228` (tree `efe7818`).
- Local only. `origin/main` is still at `190e2b1`; nothing has been pushed (by decision, see §2).
- `.unipi/` is untracked and not ours; leave it.

**`npm run check` on `main`:** tsc clean; 400 pass, 0 fail, 1 skipped.
- The skip is expected: `tests/omp/harness.test.ts` "an unimplemented action reports it is not available" skips itself once every `subagent_handover` action has a handler.

**Waves 0–2 are merged.**

| Wave | Slice | Issue | Merge on `main` |
| --- | --- | --- | --- |
| 0 | C0, H0, P1 | #11–#13 | `678c411`, `2359f01`, `8b659f5` |
| 1 | T1, T2, T3 | #14–#16 | `6ba684f`, `d66d325`, `6a81340` |
| 1 | A1, A2, A3 | #17–#19 | `1dfbec2`, `c211bcf`, `d5b86cb` |
| 1 | B1, B2, P2 | #20–#22 | `86cc96a`, `11175e7`, `9f01951` |
| 2 | D1 prepare/ready/cancel/recover | #23 | `20a4da2` |
| 2 | D2 commit/launch/adopt | #24 | `d99ebf7` |
| 2 | D3 127k trigger + supervisor auto-commit | #25 | `eacc039` |
| 2 | D4 restart | #26 | `e352618` |
| 2 | D5 owner exit diagnostics + milestones | #27 | `85724a6` |

**Issues.**
- #11–#27 are closed, each with a comment citing its merge commit.
- Open: #28 X1, #29 X2, #30 R1, #31 L1, #32 L2, and #10 (optional; out of scope).

**Worktrees.** None. Every wave 0–2 worktree and `slice/*` branch has been removed. `git worktree list` shows only `main`.

**Coordination records.**
- `~/.omp/agent/coordination/omp-port-wave1/`:
  - `brief.md` holds invariants 1–10;
  - `decisions.md` is the decision log for all waves;
  - `reports/`.
- `~/.omp/agent/coordination/omp-port-wave2/`:
  - `brief.md` holds items 11–16 and the D1/D2 case split;
  - `reports/d1.md` through `reports/d5.md`, plus the `*.progress.md` pause notes.
- Start wave 3 in a new `~/.omp/agent/coordination/omp-port-wave3/`. Copy the templates from `~/.omp/agent/skills/matt-pocock-delegation/templates/`.
- Keep appending decisions to `omp-port-wave1/decisions.md`. It is the single log; don't start a second one.

## 2. Standing user approvals (2026-11-24; already granted, don't re-ask)

Recorded in `omp-port-wave1/decisions.md` under "Standing mandate through L2". In short:

1. **Done** means through L2: waves 3 and 4, a passing L1 live rehearsal, the extension installed, and the docs updated. #10 is out of scope.
2. **Seams.**
   - Core `node:test` for core changes.
   - The `tests/omp/harness.ts` fake host for X1/X2 and any repair.
   - L1 is a real `mp-orchestrator` run in a disposable project, recorded in `docs/verification/`.
3. **Git and issues.**
   - Workers commit on `slice/*`; the supervisor merges `--no-ff` into local `main` and runs `npm run check` after every merge.
   - Close each slice issue when it merges, citing the merge commit.
   - Remove each worktree and branch once it is merged and green.
   - **Push `main` to `origin` once, at the very end, after L2 is green.** Never at wave boundaries.
4. **Changes outside this repo** that are authorized:
   - an `extensions:` entry in `~/.omp/agent/config.yml`;
   - `task.agentCompactionThresholdOverrides["mp-orchestrator"]` set above 127k;
   - `matt-pocock-delegation/{HANDOVER,CONTINUITY}.md` and `agents/mp-orchestrator.md`, edited in `/home/rigo/projects/pi-agent-policies`, committed there, then rolled out to `~/.omp/agent/`;
   - a disposable scratch project for L1, with real Opus runs.
5. **L1 drift.** If real omp behaves differently from the harness, adapt the adapter and harness, add regression tests, re-run L1, and record it. Escalate only if plan §4.1 A or §4.2 A is impossible.
6. **R1.** Fix every Spec finding and every Standards finding above nitpick through repair slices. Re-review until no blocking findings remain, then merge without asking.
7. **Pacing.** Run full waves in parallel. On a 429, retry with backoff and drop to 2–3 concurrent workers.
8. **Notify** the user with `notify_user` at each wave merge and on any hard blocker.

Two later user instructions, also in `decisions.md`:
- **Caveman voice for subagents** (2026-11-25).
  - The four project profiles in `.omp/agents/` have a Voice section: messages to the parent follow the caveman ruleset the caveman plugin injects into every system prompt (`CAVEMAN MODE ACTIVE`), without re-reading `skill://caveman`. Files they write stay in normal English.
  - A revived agent keeps its spawn-time profile, so restate the voice rule in every resume message.
- **Pause and resume.** The user can pause all agent work at any time. Handle it like this:
  1. Message each worker to finish its current edit, write `reports/<slice>.progress.md`, and end as `Paused` without committing.
  2. Record the pause in `decisions.md` and the checkpoint.
  3. Resume only on an explicit instruction.

## 3. What a new session must know about `main`

**Shared modules that every slice uses.** Don't re-derive these.
- `src/omp/registry.ts` `findCallerImplementation(ctx, dir)` scans `<dir>/implementations/*` in sorted order and classifies the caller as:
  - `supervisor`, `current-owner` or `fresh-owner` (via `classifyCaller`);
  - `worker`, when the session file matches a worker;
  - `retired-owner`, when it holds a `previousOwners` lease; this comes with `retiredLease`.

  No match means unmanaged, which is never fenced. An unreadable registry throws.
- `src/omp/caller.ts`: `classifyCaller` and `holdsLease`.
- `src/omp/quiescence.ts` `ownerQuiescence(state)`: commit is allowed only after the checkpoint ack, owner telemetry settled after that ack, and zero running workers (§4.1 A).
- `src/omp/actions/continuation.ts`: `coordinationErrorResult`, `buildContinuation`, and the status, verification and milestone text.
- `src/omp/actions/mandate.ts`: `readAddressedImplementation`, `assertSupervisorCaller`.
- `src/omp/actions/commit.ts` `commitPreparedHandover(state, ctx, runtime)`. It is shared by the `commit` action and D3's automatic commit.
- `src/omp/schema.ts`: every tool's JSON schema, ported from pi without `coordination_dir`. `tests/omp/schema.test.ts` pins that each tool declares every parameter its handlers read. A new parameter must be added in both places.
- `src/omp/host.ts`: the host contract. Events are `session_start`, `session_shutdown`, `turn_end`, `agent_end`, `tool_call`, `tool_result` and `before_subagent_spawn`, plus `task:subagent:lifecycle` on `pi.events`.

> **Superseded in wave 3.** RA and RC changed the hook tables, the registry scan, polling and owner-exit evidence described below. The live table is `src/omp/hooks/index.ts`; the decisions are in `omp-port-wave1/decisions.md` (2026-11-26 entries).

**Hook order matters** (`src/omp/hooks/index.ts`):
- `session_start`: `completeEstablishment`, `contextSessionStart`, `startRuntimeErrorNotices`, `managedCommitSessionStart`.
- `before_subagent_spawn`: `gateFreshOwnerLaunch` first, so a blocked relaunch never marks an establishment; then `markEstablishmentSpawn`, then `gateWorkerSpawn`.
- `lifecycle`: `recordWorkerLifecycle`, `contextLifecycle`, `recordOwnerExit`.

**Invariants.** They live in `omp-port-wave1/brief.md` (1–10) and `omp-port-wave2/brief.md` (11–16). The ones most likely to surprise:
- **Owner identity is `ctx.agent.id` plus the session file, never the per-runtime UUID.** omp mints a new runtime on every revival of a parked agent. The UUID is evidence only.
- **Child session files live in the parent's artifacts dir:** `<parent>.jsonl` → `<parent>/<child-id>.jsonl`. This was observed in real omp, and the harness mirrors it. Establishment, adoption and telemetry all rely on it.
- **There is no pane send in omp.**
  - `stop` and `restart` return the exact `write agent://<owner>` message for the supervisor to send.
  - The owner's fence enforces the stop regardless.
  - A stopped owner may relay the stop to its own running workers: one `agent://` write per run, claimed through `claimWorkerShutdownSend`, with the outcome recorded at `tool_result`.
- **The fresh-owner launch is model-mediated.**
  - `commit` returns a `task` call whose text carries a 256-bit single-use token; only its sha256 is stored in `launch.json`.
  - `subagent_adopt({token})` binds the real session file and agent id under the registry lock before core `adoptGeneration`.
- **`recover replace-owner` records the recovery only.** The launch goes through `commit`; D1 changed this from pi.
- **`session_shutdown` and `agent_end` are never owner-exit evidence.** Parking fires both. Only a terminal lifecycle status counts.
- **A freshly adopted owner is fenced by the mandate gate** until the supervisor records a mandate and the owner reconciles it. This is pi semantics; it is not a bug.

## 4. Open risks carried into wave 3 (from slice reports; R1 and L1 should look at these)

**Never observed in real omp. L1 must confirm each one:**
- the real `failed`/`aborted` lifecycle payloads;
- the `tool_result` payload shape;
- `ctx.model`;
- `tokens: null` from `getContextUsage`;
- real `ctx.setInterval` timing;
- `agent.name` for project agents (adoption checks it);
- whether `before_subagent_spawn` fires before the child's `session_start`;
- whether `write agent://` wakes a parked owner (it delivers both the restart and the stop message).

**In-memory state lost on reload:**
- the D1 relay-claim map: a claimed relay stays `sending` and shows as unresolved, never replayed;
- D3's per-handover auto-commit attempt guard: a restart may re-attempt, but core and `ownerQuiescence` re-check;
- runtime-error notice dedup: one repeat notice after a reload.

> **Resolved in wave 3 (RC):** one `listImplementationIds` / `supervisedImplementations` in `registry.ts`, and one supervisor poller (`hooks/supervisor-poll.ts`, 3 s). The stop message's delivery is now recorded from the supervisor's own `write` (`hooks/relay-result.ts`).

**Crash window:** between `commitHandover` and the `launch.json` write. It leaves a committed handover with no token; recovery is `recover abandon`.

**Duplication for R1:** the registry scan of `<dir>/implementations/*` exists 7 times. Six are `listImplementationIds` functions:
- `registry.ts`
- `actions/establish.ts`
- `tools/adopt.ts`
- `hooks/exit-diagnostics.ts`
- `hooks/launch.ts`
- `hooks/runtime-error.ts`

The seventh is an inline `readdirSync` in `hooks/managed-trigger.ts`.

**Polling:** each supervisor session runs two pollers (runtime errors every 3 s, auto-commit every 5 s). Each scans every registry.

**Recorded differences from pi:**
- `priorShutdown` is `null` in restart history, because the supervisor's `write` is unobservable.
- `replace-owner` no longer launches.
- `retry-commit` and `retry-adoption` are refused; a launch is never resent.

**Stale doc:** `docs/port-plan.md` §6.2 lists the hot files as of wave 0. The live list is in `omp-port-wave2/brief.md` § "Permissions and mandate".

## 5. Next steps

1. **Wave 3, in parallel, at most 3 at a time.** Use `mp-worker` for X1/X2 and the two reviewers for R1.
   - **X1 (#28):** `tests/omp/combined-a.test.ts`. Ports pi `test/phase3-combined.test.mjs` scenarios 1–7 (lines 159–755).
   - **X2 (#29):** `tests/omp/combined-b.test.ts`. Ports scenarios 8–13 (lines 755–1298).
   - Both are test-only slices. A failing scenario is a finding. The repair goes back to the owning module as a repair slice; don't patch it in the test.
   - Pane-only assertions are deleted and listed. Example: scenario 1's "retires the outgoing pane exactly once" becomes "the retired owner is fenced and gets no wakes".
   - **R1 (#30):** independent read-only review of `main` against `docs/port-plan.md` and both briefs. `mp-spec-reviewer` and `mp-standards-reviewer` run in one batch.
     - Supply a diff artifact (`git diff 190e2b1...HEAD` or per-module snapshots), since reviewers have no shell.
     - Supply the code-review smell baseline.
     - Pin the reviewed candidate: branch, commit and tree.
     - Keep the Standards and Spec reports separate.
2. **Repairs.** Fix findings with `mp-worker` repair slices, then re-review until no blocking findings remain (decision 6). Merge, close #28–#30, notify the user.
3. **L1 (#31).**
   - Install the extension for a fresh omp process: an `extensions:` entry pointing at `/home/rigo/projects/omp-automative-subagents`, or `omp -e`.
   - In a scratch project with a real `mp-orchestrator`, run establish → dispatch a worker → stop → handover (prepare, ready, commit, adopt) → accept.
   - Record it in `docs/verification/`. Fix any drift (decision 5), then re-run.
4. **L2 (#32).** Install permanently, set the compaction threshold, update the policy docs in `pi-agent-policies` and roll them out, port the workflow checks from `hand` 11026 to the end into those docs, and update the README.
5. **Push** `main` once, after L2 is green. Write the final report and notify.

## 6. Environment facts

- **Rate limits.**
  - Wave 1: nine Opus workers in parallel hit `429 … rate limit` within about 2 minutes.
  - Wave 2: five workers hit the claude-code usage limit at about 17 minutes in (it reset at 03:00 UTC).
  - Run at most 3 at once. Tell workers to commit as soon as each vertical slice is green, so an interruption loses less.
  - A failed run's worktree keeps its uncommitted work. Resume with `write agent://<id>` and tell it to continue from `git status`.
- **bash-guard hard blocks** match raw command text: `shutdown`, `reboot`, `halt`, `poweroff`, `rm -r…`, `reset --hard`.
  - Use the `grep` tool, not shell grep, for such patterns.
  - Workers commit with `git commit -F <msgfile>` when a message contains those words.
- **Workers once edited the main checkout through a relative path.** Every brief must say: absolute paths only, check `pwd`.
- **`gh`** needs `GH_TOKEN=$(cat gh-token.txt)` from the repo root. The file is gitignored; never print it or commit it.
- **Commits from the main session** go through the eval `commit` namespace (`commit.draft()`), not `git add` / `git commit`. Merges and conflict resolution are plain `git merge --no-ff`.
- **Agent models.** `.omp/agents/` pins `mp-worker`, `mp-debugger`, `mp-spec-reviewer` and `mp-standards-reviewer` to `claude-code/claude-opus-5-5` at `thinking: medium`. `mp-orchestrator` (user-level) is Opus too.
- **SIGKILL fix (from wave 0).** Only an omp process started after 2026-11-20 19:42 has the claude-code provider fix. Current omp processes date from 2026-11-25, so they have it.
