# Liveness manual acceptance rehearsal (Spec #93, Slice 1)

Date: 2026-12-20. omp 19.4.0, Linux (WSL2). Decision register entry 15: the check is run by hand and recorded here, with `OMP_LIVENESS_STUCK_AFTER_MS=120000`.

Code under test: the integration worktree `/home/rigo/projects/.worktrees/liveness-await/s1-integration` at `ed547b5` (branch `blueprint/liveness-await-s1`). The user's installed config loads the extension from the primary checkout, so the supervisor ran with `--no-extensions` and loaded the worktree extension with `-e`.

Working directory: a throwaway repository, `/home/rigo/projects/.worktrees/liveness-await/scratch/rehearsal` (one commit, `c72d1a0`), so the rehearsal's coordination state stayed separate from the real run.

Supervisor, started in its own tmux session `liveness-rehearsal`:

```text
cd /home/rigo/projects/.worktrees/liveness-await/scratch/rehearsal && env OMP_LIVENESS_STUCK_AFTER_MS=120000 /home/rigo/.omp/bin/omp --no-extensions -e /home/rigo/projects/.worktrees/liveness-await/s1-integration/src/omp/extension.ts --model deepseek/deepseek-flash --max-cost 3 --auto-approve
```

The supervisor, owner and worker all ran on `deepseek/deepseek-flash` (per the session transcripts). The supervisor's prompt (`supervisor-prompt-1.txt` in the evidence directory) told it to:

1. `establish` implementation `liveness-rehearsal` with agent `mp-orchestrator` and `worktree` set to the scratch repository.
2. Record a `mandate`.
3. Issue the returned `task` call once.

The owner's task told it to run `status`, `reconcile`, and spawn one `mp-worker`. The worker was told to make no tool calls and write a 24,000-word essay as its final answer. Then the owner was to call no tools and wait.

Evidence directory: `/home/rigo/.omp/agent/coordination/blueprint-liveness-await/s1/rehearsal/` (pane captures `pane-01` … `pane-08`, the final `state.json`, `establishment.json` and `shutdown-manifest.json`).

## Timeline (UTC)

| Time | Event |
| --- | --- |
| 09:16:48 | `establish` recorded (registry revision 1); `mandate`, then the owner `task` call. The owner reconciled and spawned `mp-orchestrator.RehearsalWorker` (`mp-worker`) |
| ~09:17 | The worker began one long streamed answer with no tool calls (one assistant message, 25,606 words of text) |
| 09:19:11 | Watcher saw the stuck notice in the supervisor pane |
| ~09:19:30 | `status` showed the worker `stuck` |
| ~09:19:40 | The worker finished; the owner completed its run (`Worker completed.`) and parked |
| ~09:20:20 | Supervisor wrote to `agent://mp-orchestrator`, which woke the owner. The owner started `bash sleep 900` |
| 09:20:42 | Supervisor wrote empty content to `proc://mp-orchestrator/kill`; the owner's wake turn was cancelled ("Wake turn was cancelled: Cancelled by caller. No answer was produced."). Lifecycle exit recorded: `reason lifecycle-aborted`, observed `2026-12-20T09:20:42.927Z` |
| right after | Dead notice in the supervisor pane; `status` then showed the owner `dead` |
| 09:23:03 | `stop` recorded; the supervisor exited; tmux session killed |

## Result

| Check | Verdict | Observed | Evidence |
| --- | --- | --- | --- |
| 1. One stuck notice after 2 min with no side effects | PASS | Exactly one notice: `Agent "mp-orchestrator.RehearsalWorker" (worker, kind "mp-worker") is stuck: No side effect for 120123ms, past stuck-after 120000ms.`, `Last side effect: activity 2m ago.`, `Stuck-after: 2m (override).`, with the `status` and `recover` commands. The full scrollback holds one `is stuck:` line through the end of the run; the worker's later completion sent no further stuck notice | `pane-02-notice.txt`, `pane-08-stop.txt` |
| 2. `status` shows `stuck` | PASS | Liveness block: `- owner mp-orchestrator (mp-orchestrator): waiting; last side effect activity 2m ago; stuck-after 2m (override)` and `- worker mp-orchestrator.RehearsalWorker (mp-worker): stuck; last side effect activity 2m ago; stuck-after 2m (override)` | `pane-03-status-stuck.txt` |
| 3. `dead` on the next tick after the owner is cut | PASS (with deviation D1) | After the owner's run was aborted, exactly one notice: `Agent "mp-orchestrator" (owner, kind "mp-orchestrator") is dead: Lifecycle ended (owner exited) with no terminal result.`, `Last side effect: activity 1s ago.` (so it fired within the first poll after the exit). `status`: `Owner: generation 1, exited, …`, `Owner exit: source lifecycle, … reason lifecycle-aborted, expected no, … last tool bash`, and `- owner mp-orchestrator (mp-orchestrator): dead; last side effect activity 1m ago; stuck-after 2m (override)` | `pane-05-dead.txt`, `pane-06-status-dead.txt`, `state.json` (`owner.status: exited`, `exitDiagnostics.reason: lifecycle-aborted`) |

## Deviations

| # | Step | Deviation | Disposition |
| --- | --- | --- | --- |
| D1 | 3 | The Spec says to kill the owner's provider auth mid-run. The owner's provider auth was not cut: that would mean reading or changing credentials, which this run was not allowed to do. Instead the supervisor ended the owner's run abnormally with `write proc://mp-orchestrator/kill` while the owner ran `bash sleep 900`. omp then reported lifecycle `aborted` with no terminal result. Both paths end in the same liveness input: the owner lease is marked `exited` from a `failed`/`aborted` lifecycle. A real auth failure was not exercised | Approved by the Supervisor during the run. A provider-auth failure that surfaces as a runtime error takes the runtime-error notice path instead (register entry 16); that path was not exercised live |
| D2 | 1 | The worker was not idle in the sense of `sleep`: it streamed one long answer with no tool calls for over two minutes. Streaming `message_update` events are not side effects, so the worker's last side effect stayed at its turn start | Matches the Spec's "sleep without tool calls"; recorded so the method is clear |
| D3 | setup | The supervisor ran on `deepseek/deepseek-flash`. `mp-orchestrator`'s frontmatter names `claude-code/claude-opus-5-5`, but the owner and worker both resolved to `deepseek/deepseek-flash` in this session | Environment; does not affect the liveness checks |
| D4 | 3 | The `proc://mp-orchestrator/kill` result also said "Background job mp-orchestrator is already completed.", because the owner's first job had finished. The same write cancelled the live wake turn | Observed output; the lifecycle exit and dead notice followed |

Observation: after the dead status, the supervisor's composer showed a suggested prompt (`recover … mode replace-owner …`) that the operator did not type. It was never submitted and nothing was recovered (`pane-07-foreign-composer.txt`). This looks like omp's prompt prediction `[INFERENCE]`.

## Spend

Model spend from the session transcripts: supervisor $0.0066, owner $0.0035, worker $0.0209; total about $0.031.
