# Handoff: starting wave 1

For the agent that runs wave 1 of the pi → omp orchestration port. Written 2026-11-20 by the session that ran wave 0. Read this first, then `docs/port-plan.md` §6 and `docs/spikes.md`.

## 1. Where things stand

- **Repo:** `/home/rigo/projects/omp-automative-subagents`, branch `main` @ `0b070cb`. Local only; `origin/main` is behind at `190e2b1` and nothing has been pushed. `.unipi/` is untracked and not ours; leave it.
- **`npm run check` on `main`:** green (tsc clean; 53 tests pass, 0 fail).
- **Wave 0 is merged:**

  | Slice | Issue | Merge on `main` | What landed |
  | --- | --- | --- | --- |
  | C0 | #11 | `678c411` | `src/core/{coordination,projection,verification,session,owner-identity}.ts`, `tests/core/{helpers,smoke.test}.ts` |
  | P1 | #13 | `8b659f5` | `src/core/{context-policy,activity}.ts`, `tests/core/context.test.ts` |
  | H0 | #12 | `2359f01` | `src/omp/{host,extension,caller}.ts`, `src/omp/{actions,hooks}/index.ts`, `tests/omp/{harness,harness.test}.ts`, `package.json` `omp.extensions` |

- **Issues #11–#13 are still open.** Nobody was authorized to edit issues during wave 0. Ask the user before closing them.
- **Wave 0 worktrees** are still on disk at `/home/rigo/projects/omp-port-wt/{c0,h0,p1}`, all clean. Ask before removing them or their branches.
- **Coordination record for wave 0:** `~/.omp/agent/coordination/omp-port-wave0/`, containing `brief.md`, `checkpoint.md`, `tasks.json`, `agents.json`, `decisions.md` and `reports/{c0,p1}.md`. Start wave 1 in a new directory, for example `~/.omp/agent/coordination/omp-port-wave1/`. Copy the templates from `~/.omp/agent/skills/matt-pocock-delegation/templates/`.

## 2. Read before dispatching

1. `docs/port-plan.md` §6.2, the parallel-safety rules (one worktree per slice, file ownership, integrator-owned "hot" files, one test file per slice).
2. `docs/port-plan.md` §6.3, the wave 0 contract, and **§6.3.1, the `src/core` changes K1–K6**.
3. `docs/port-plan.md` §6.4, the wave 1 table: T1, T2, T3, A1, A2, A3, B1, B2, P2, issues #14–#22.
4. `skill://matt-pocock-delegation`, plus its `CONTINUITY.md` and `MERGING.md`, and `/home/rigo/.agents/skills/tdd/SKILL.md`.
5. Source being ported, read-only: `/home/rigo/projects/pi-interactive-subagents-custom` @ `747e11b`. Modules are in `pi-extension/subagents/`, tests in `test/`.

## 3. Before wave 1 dispatch: integrator work on `main`

Plan §6.3.1 lists core changes that wave 1 slices depend on. The integrator, meaning you in the main session or an `mp-worker` in integration mode, applies each one on `main` in its own commit, test first, before dispatching the slice that needs it.

| Change | Blocks | Summary |
| --- | --- | --- |
| K1 | P2 | Restore `agentEndWaiting()` and `agentEndDone()` on `SubagentActivityRecorder` and its noop recorder. pi source: `activity.ts` lines 69–70 and 472–481. |
| K2 | P2 | Restore `sessionShutdown(reason)` and `SubagentShutdownReason`. |
| K4 | B2 | Make `surface`, `interactive`, `cli`, `sentinelFile` and `entryCountAtRunStart` nullable in `WorkerRecord` and in the worker validator in `coordination.ts`. |

K3, the lifecycle exit reasons, is for wave 2 (D5); don't do it now. K5 means no change. K6 is optional.

T1–T3 port pi's core tests. Their cases must still pass after K1, K2 and K4. If a ported case contradicts K4, stop and ask the user. Don't weaken the case.

Slices without a K dependency (T1, T2, T3, A1, A2, A3, B1) can be dispatched from `0b070cb` right away. For B2 and P2, either wait for K1, K2 and K4 to land on `main` and branch from that commit, or dispatch them last.

## 4. Approvals the user still has to give

Ask with `ask`, in one form, before dispatch:
- **Testing seams for each wave 1 slice.** The wave 0 approvals covered C0, H0 and P1 only. Propose a seam per slice: core `node:test` for T1–T3; the `tests/omp/harness.ts` fake host for A1–A3, B1, B2 and P2. Say what each one catches and misses.
- **Git permissions.** In wave 0 the user chose: workers commit on their `slice/*` branches; the integrator merges each green slice into local `main` with `--no-ff`; no push; no issue edits. Confirm this still holds.
- **Where to stop**: after wave 1, or continue into wave 2.

## 5. Environment facts learned in wave 0

**Subagents were dying mid-turn, and the fix needs an omp restart to apply.**
- *Symptom:* every Opus subagent in wave 0 failed with `Claude Code exited from signal SIGKILL`.
- *Cause:* the `claude-code` provider extension (`~/.omp/agent/extensions/claude-code/`) closed the warm `claude` processes of **every** session whenever **any** session fired `session_shutdown`. omp fires that event when it parks an idle subagent, so the first worker to finish killed the in-flight turns of the others.
- *Fix:* `src/session-cleanup.ts` now closes only the emitting session's process. Unit test: `tests/session-cleanup.test.ts`.
- *Live verification:* three parallel Opus subagents, two of which park while the third streams a long reply. The old provider killed the third 4 ms after a sibling parked; the fixed provider completed all three.
- **Only an omp process started after 2026-11-20 19:42 (local time) has the fix.** If wave 1 subagents still die with SIGKILL, check how long the omp process has been running (`ps -o lstart= -p <pid>`) before investigating further.

**Subagent commits.**
- bash-guard used to block `git commit` in subagents; it no longer does (`~/.omp/agent/extensions/bash-guard/index.ts`). `git pull`, `git push`, `reset --hard`, `clean -f` and `rm -r` are still blocked.
- Same restart caveat as the provider fix.
- If a worker reports "commits are main-session operations", the running omp is stale.

**Both extensions are backed up** in `/home/rigo/projects/pi-agent-policies/omp-extensions/` (commit `5954de2`), with SHA256 hashes in `manifest.json`. Any further change to either extension should be copied there, the manifest hashes refreshed, and the result committed.

**Agent models.**
- Project overrides in `.omp/agents/` pin `mp-worker`, `mp-debugger`, `mp-spec-reviewer` and `mp-standards-reviewer` to `claude-code/claude-opus-5-5` at `thinking: medium`.
- `mp-orchestrator` is Opus by its user-level profile.
- Check `/agents` once before the first dispatch.
- The other `mp-*` agents (`mp-scout`, `mp-researcher`, `mp-designer`) still resolve to `@specialist`, which is `deepseek/deepseek-flash`.

**bash-guard has a false positive in the main session.** Its hard-block patterns match the raw command text, so these words anywhere in a command are blocked even inside a grep pattern or a heredoc:
- `shutdown`, `reboot`, `halt` and `poweroff`;
- `rm -r…`;
- `reset --hard`.

Use the `grep` tool instead of shell grep for such patterns, and put such text in files rather than in command lines.

**Credentials.** `gh` needs `GH_TOKEN=$(cat gh-token.txt)` from the repo root. The file is gitignored; never print it or commit it.

## 6. Cautions specific to wave 1

- **H0's `Runtime.coordinationDir` is hard-wired to `defaultCoordinationDir()`** (`src/omp/extension.ts`). The harness creates `harness.coordinationDir` but doesn't inject it. A1 is the first slice to write registries through the adapter, so it needs a way to point the runtime at the harness dir, which means changing `extension.ts`, a hot file. Have A1 request the diff, or make the injection point an integrator change before dispatch, for example a factory option or an environment variable read at `session_start`. Without it, adapter tests would write to the real `~/.omp/agent/coordination/`.
- **`classifyCaller(ctx, state)`** takes `Pick<ImplementationState, "supervisorSessionId" | "owner" | "handover">`. A sub session counts as the current owner when its session file matches `owner.sessionFile` and, if `owner.ownerIdentity` is present, its agent id matches too. Every owner-only path must use it, because extension tools reach every child regardless of its `tools:` list (S1).
- **Two slices draw on overlapping pi line ranges.** B1 and A2 both port from `hand` 3828–4217: B1 takes the fence cases and A2 the stop-action cases. Split that range case by case in both briefs before dispatch.
- **Hot-file registrations:** slices may append one line each to `src/omp/actions/index.ts` (`actions`, `ownerTools`) or to `src/omp/hooks/index.ts`. Expect adjacent-line merge conflicts there, and resolve them when merging.
- **Merge gate:** merge in table order (T1, T2, T3, A1, A2, A3, B1, B2, P2) with `--no-ff`, and run `npm run check` after every merge. Don't open wave 2 until the merged `main` is green.
