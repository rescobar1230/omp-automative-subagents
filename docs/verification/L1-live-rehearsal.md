# L1 live rehearsal (issue #31)

Date: 2026-11-26. omp 19.0.0, Linux (WSL2). Every agent ran on `claude-code/claude-opus-5-5`: the supervisor, real `mp-orchestrator` owners, and `mp-worker` workers.

The extension was loaded from this repository with `omp -e`, together with a small event logger, in the disposable project `/home/rigo/projects/omp-l1-scratch`. Each run was a fresh `omp -p` session acting as supervisor and following a fixed step script. The scripts, step logs, hook event logs and final tables are kept outside this repository, under `~/.omp/agent/coordination/omp-port-wave3/` (`l1-supervisor-prompt*.md`, `l1-run1/` … `l1-run4/`, `reports/l1-run1-triage.md`).

## Result

The full lifecycle ran end to end against real omp, establish → dispatch → stop → handover (prepare, ready, commit, adopt) → accept, and every adapter path in it was observed live. One adapter defect showed up and was fixed (run 1, step 5). Every other drift came from the rehearsal script, not from the adapter.

| Path | Observed in | Evidence |
| --- | --- | --- |
| `establish` reserves; the returned `task` call spawns the owner, which becomes generation 1 at its `session_start` | runs 1–4 | step logs, step 1–2 |
| `mandate` → owner `status` → `reconcile` with the exact revision and digest; a short digest is refused | runs 2–4 | run 2 step 10, run 4 step 4 |
| Owner dispatches only after reconciling; the worker is recorded from lifecycle events | runs 2–4 | `Workers: 1 recorded; L1Sleeper [running]` |
| `stop`: durable intent, exact owner message, delivery recorded from the supervisor's own `write` | runs 2–4 | `shutdown message delivered` |
| The stop fence blocks the owner's `task` call with a reason naming the stop | run 2 step 6 | "has durable stop intent …" |
| The stopped owner relays the stop to its **running** worker once; the relay is recorded `delivered`; accounting stays incomplete until the worker's terminal result, then the manifest shows it terminal | run 4 step 5 | manifest `delivery.state: delivered`, `terminal.provenance: result_event` |
| The shutdown manifest projection stays current after later registry writes | runs 2–4 | `manifest projection current` (fixed in run 1, see below) |
| `restart` against a renewed mandate revision; the owner reconciles again | run 2 step 7 | gate `reconciled … baseline revision 2` |
| `prepare` → owner `subagent_ready` → `commit` (single-use token `task` call) → fresh owner `subagent_adopt` | runs 1–2 | generation 2 `adopted`; gate `stale-reconciliation` until generation 2 reconciles |
| The retired generation-1 owner is fenced | runs 1–2 step 11 | "This orchestrator generation (1) is no longer the owner …" |
| Supervisor `record` check → Standards and Spec reviews → acceptance on one pinned candidate; milestone `accepted: established` | run 3 step 7 | `accepted: established — acceptance verification-4 …` |

## Host facts confirmed (handoff-wave3 §4 risk list)

- `before_subagent_spawn` fires in the parent before the child's `session_start`.
- Lifecycle `completed` fires at the end of **every** run, including when an agent parks. `write agent://` revives a parked agent and re-emits `started` with the same `parentToolCallId`. A cold revival after a kill sends `started` with an undefined call id. `index` is the position in the spawn batch, not a revival counter. `aborted` fires on kill, and for still-live children when the parent session ends. (`failed` was never observed.) This led to decisions RA-1, RA-2 and RD-N2.
- `write agent://` wakes a parked owner. The stop, restart, prepare and mandate messages were all delivered and acted on.
- `agent.name` for a project agent is the definition name, so adoption's agent check works.
- The `tool_result` payload carries `toolName`, `toolCallId`, `input`, `content[0].text` and `isError`.
- Extension tools reach the model as `xd://` devices, and the fence handles `write xd://<tool>`.
- An owner's `task` job stays open while its worker runs, so the supervisor's `wait` on the owner also waits for the worker.

## Drift and fixes

| Run, step | Drift | Disposition |
| --- | --- | --- |
| 1, 5 | Shutdown manifest projection stale (file revision 21, registry revision 23) | **Adapter defect.** The supervisor poll now runs core `reconcileShutdown` for fenced registries, as pi's tick did (`hooks/supervisor-poll.ts`, merge `5e6a901`, regression test in `tests/omp/supervisor-poll.test.ts`). Confirmed current in runs 2–4. |
| 1, 12 | Acceptance refused: candidate changed since pinned | The run's own log files were untracked inside the candidate worktree. Logs moved outside the worktree; `HANDOVER.md` §2 now says so. |
| 1, 10 | The owner's `record` was refused | pi parity: `record` is supervisor-only. Script fixed. |
| 1, 2 | `Owner: none` right after the spawn | Establishment completes at the child's `session_start`; status ran in the same batch. Script fixed. |
| 1, 9 | Status does not name the retired owner | pi's status never did. Expectation fixed. |
| 1–3, 4 | Owner waited for its worker, so no live worker was left at stop time | Host fact above. Run 4 polled status instead of waiting and exercised the relay. |
| 2, 10 | Owner's read-only `git` through `bash` refused before reconcile | By design (invariant 5): `bash` is not a read-only tool. Documented in `HANDOVER.md` §1. |
| 4, 7 | The supervisor's final status turn hit a claude-code 429 after the worker had finished | Final accounting read directly from the registry: execution `stopped`, the worker relay `delivered`, worker `terminal` via `result_event`, manifest `current`. |

## Not covered live

- The automatic 127,000-token handover: real contexts in this rehearsal stayed far below the threshold. Covered by `tests/omp/managed-trigger.test.ts` and combined scenario 3.
- Lifecycle `failed`, never observed.
- `recover` modes other than the commit-path checks.
