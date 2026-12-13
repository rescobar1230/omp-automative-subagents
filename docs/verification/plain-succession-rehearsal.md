# Forced drain rehearsal (issue #74)

Manual check 5b: forced drain, managed (Spec #74, Slice 1).

Date: 2026-12-13. omp 19.4.0, Linux (WSL2), tmux. The supervisors ran interactively in a new tmux session, `drain-5b`, created for this check. The user's `pi-agents` session was not touched. The supervisors, owners and workers ran on `deepseek/deepseek-v4-pro`. omp chose that fallback after warning that the configured default `claude-code/claude-opus-5-5:high` was not found.

The extension was loaded only from the Slice 1 integration worktree (`blueprint/plain-succession-s1`, tip `1c21f45`):

```sh
export PI_CONFIG_FILES=<overlay>   # file content: extensions: []
omp --no-extensions -e /home/rigo/projects/.worktrees/plain-succession/s1-integration/src/omp/extension.ts
```

The overlay was also set in the tmux session environment (`tmux set-environment`), so split panes inherited it. The default coordination directory was used. The disposable projects were fresh `git init` directories under the scratch directory (`drain5b-proj-*`, `drain5b-proj2-*`). The installed scribe `~/.omp/agent/agents/succession-scribe.md` was used as-is. `/succession` refused with the README wording before any implementation existed: "Succession was not armed: this session supervises no implementation. Establish or adopt one first." That confirmed the worktree copy was active.

Raw evidence is kept outside the repository under `~/.omp/agent/coordination/blueprint-plain-succession/s1/manual-5b/`. Paths below are relative to it. No succession token appears in this account.

Two runs were made. In run 1 the supervisor killed the worker and parked the `sleep` in the background, so it did not test the drain. Run 2 fixed both and is the evidence for 5b. Run 1 also shows that the deadline does not fire during an idle wait for a background job; see Findings.

## Result (run 2)

| 5b clause | Verdict | Observed | Evidence |
| --- | --- | --- | --- |
| Supervisor with one running worker arms and gets the steer once | PASS | Owner `ColouredFox` (`mp-orchestrator`) reconciled and dispatched `SleepWorker2` (`sleep 2000`, started 16:52:34.217 Z). `/succession` armed chain `759b08a6-…` at 16:53:08.390 Z (`updatedAt`), `reason: command`, step `armed-steer`. One `omp-succession` steer, sent at 16:53:08.289 Z: "Succession is armed for supervisor chain "759b08a6-ed7f-4574-b346-cae3841f81e2". Context tokens at arming: 17554. Dispatch nothing new; let running work finish; end your turn." The session holds no other arming steer. | `run2/02-armed-steer.txt`, `run2/record-armed.json`, `run2/supervisor-session.jsonl`, `run2/implementation-before-arming.json` |
| `task` refused | PASS | At 16:53:24.130 Z the supervisor's `task` call (`ProbeWorker`) returned: "Succession chain "759b08a6-ed7f-4574-b346-cae3841f81e2" is armed: a task call that starts new work is frozen for this supervisor until the succession is claimed or fails. Only the spawn of a committed owner handover or of an establish reservation opened before arming may pass." No agent was spawned. | `run2/supervisor-session.jsonl`, `run2/pane-final.txt` |
| Turn kept open, aborted once at about 30 minutes, with the right notice | PASS | The supervisor ran `sleep 2400` in the foreground (`pty: true`, timeout 2700). Its result was `[aborted]` at 17:23:10.100 Z, 30 min 1.7 s after arming. The record gained `drain-abort` once (monitor at 17:23:10.264 Z). One error notice followed: "Succession chain "759b08a6-ed7f-4574-b346-cae3841f81e2" has been armed for 30 minutes. Aborting the supervisor's turn; still blocking: waiting for the quiet point: the supervisor's turn has not ended; waiting for the quiet point: owner of registry "drain-5b-2" has running workers: "ColouredFox.SleepWorker2". Running workers keep running, and succession waits for them." The final pane holds the notice once. The record kept one `drain-abort` through `preparing` and `briefing`, so there was no second abort over the next 2 min 50 s of ticks. | `run2/03-drain-abort.txt`, `run2/record-drain-abort.json`, `run2/monitor/transitions.log`, `run2/monitor/record-4-172310.264.json`, `run2/pane-final.txt` |
| Worker survived the abort; attempt stays `armed` | PASS | At the abort the registry still showed `ColouredFox.SleepWorker2: running`, and the attempt `state` was `armed`. The worker's `sleep 2000` ran to completion: exit code 0 at 17:25:56.339 Z, "[took 2000.01s]". | `run2/implementation-at-drain-abort.json`, `run2/record-drain-abort.json`, `run2/worker-session.jsonl` |
| Attempt prepares only after the worker finishes | PASS | The worker was recorded `finished` at 17:25:57.753 Z (`finishedAt`). The attempt stayed `armed` until then, and `preparedAt` is 17:25:58.900 Z. The monitor saw `finished` at 17:25:59.115 Z and `preparing` with step `prepare` at 17:26:00.608 Z. The supervisor then ran the `prepare` call, the owner acknowledged readiness, and the attempt reached `briefing` with the scribe running. | `run2/monitor/transitions.log`, `run2/implementation-worker-finished.json`, `run2/record-preparing.json`, `run2/monitor/record-6-172600.608.json`, `run2/record-final.json` |

| Time | Value |
| --- | --- |
| Arming (`attempt.updatedAt`) | 2026-12-13 16:53:08.390 Z |
| Abort (tool result `[aborted]`) | 17:23:10.100 Z (armed 30:01.7) |
| Worker finished | 17:25:57.753 Z |
| `preparing` (`preparedAt`) | 17:25:58.900 Z |

## Run 2 procedure

1. A new window started the supervisor with the worktree extension. `OMP_SUCCESSION_THRESHOLD_TOKENS=900000` kept the threshold from arming early.
2. The supervisor ran `establish` for `drain-5b-2` with `mp-orchestrator`, recorded mandate revision 1, and issued the returned task call once. Owner `ColouredFox` reconciled, dispatched `SleepWorker2`, and waited on it. Its brief forbade stopping the worker.
3. `/succession` armed the chain. The supervisor got the steer, called `task` once and was refused. It then ran `sleep 2400` with `pty: true` and was told not to act after any abort.
4. An async monitor wrote a record, registry and pane snapshot on every change (`run2/monitor/`).
5. After `preparing`, succession ran on to `briefing` without help. Observation stopped there, and the tmux session was killed.

## Run 1 (superseded)

Run 1 used the same setup with `drain-5b-1`, owner `DrainOwner` and worker `SleepWorker`. Arming at 16:43:37.581 Z, the steer and the `task` refusal matched run 2 (`run1/03-armed-steer.txt`, `run1/04-task-refused-sleep-open.txt`, `run1/record-armed.json`). Two things made it unfit for 5b:

- After 60 s, omp moved the supervisor's `sleep 2400` (no `pty`) to background job `bg_2`. The tool call returned at 16:45:57.995 Z, so the turn was no longer streaming on the tool.
- The 5-minute warning follow-up ("clear the condition") reopened the turn. The supervisor asked `DrainOwner` to kill `SleepWorker`, and the worker was recorded `finished` at 16:49:49.145 Z, after 8 minutes (`run1/supervisor-session.jsonl`, `run1/pane-worker-stopped.txt`).

The supervisor's last message came at 16:49:59.937 Z, and the session then sat on "Waiting for background job bg_2". From then until 17:24:57 Z, the quiet point kept reporting "the supervisor's turn has not ended", including the 15-minute error notice. No abort came at 30 minutes. When `bg_2` completed at 17:24:57.999 Z, a new turn started. At 17:25:00.736 Z the record gained `drain-abort`, with the notice "has been armed for 41 minutes. Aborting the supervisor's turn; still blocking: waiting for the quiet point: the supervisor's turn has not ended." The attempt reached `preparing` at 17:25:02.663 Z, launched successor pane `%20`, and closed with `kill-pane` (`run1/monitor/transitions.log`, `run1/05-drain-abort-41min.txt`, `run1/record-final.json`).

## Findings

- **Run 1: the deadline did not fire while the turn stayed open during an idle wait.** The supervisor's turn stayed "not ended" for the quiet point. Meanwhile omp waited on a background job, so `ctx.isIdle()` was true, and `abortAtDrainDeadline` returned early. The deadline fired only once the session streamed again, 41 minutes after arming. [INFERENCE] This combination, turn "not ended" while `isIdle()` is true, means the drain deadline cannot release a supervisor parked on a long background wait. The Spec's managed 5b scenario (a foreground `bash sleep`) is not affected. This is reported for the Supervisor to triage, not as a 5b failure. The idle-wait finding is fixed on this branch: `successionTurnEnded` treats an idle session as ended.

## Drift

| Run, step | Drift | Disposition |
| --- | --- | --- |
| Setup | The configured default model was not found, so omp fell back to `deepseek/deepseek-v4-pro`. | Environment drift. All agents ran on the fallback. |
| Both, arm | Armed with `/succession`, not the threshold. The first sample read 16,606 tokens, and a threshold just above it risked arming during `establish`, before the worker existed. | Allowed by the task. Record `reason: command`. Run 2 set the threshold to 900,000 to keep it out of the way. |
| Both, 3 | The supervisor first refused on its own to call `task` and `sleep`, following the steer. A second operator prompt was needed. | Prompt wording drift. The refusal under test came from the extension. |
| Run 1, 2–4 | omp backgrounded the non-`pty` `sleep` after 60 s, and the supervisor killed the worker when told to "clear the condition". | Run superseded by run 2, which used `pty: true` and an owner brief forbidding a stop. Kept as the finding above. |
| Run 2, 2 | The worker's `pty` was unavailable ("pty unavailable; ran without"), but its `sleep 2000` still ran in the foreground for 2000.01 s. | Harmless. The worker stayed running throughout. |
| Run 2, 1 | The supervisor issued the task call with an added `context` (the tool requires one) and an auto name. The task text was unchanged. | Model invocation drift. |
| Run 2, 4 | The abort landed 1.7 s past 30:00. | Within one 3 s poll tick. |

## Evidence index

Under `~/.omp/agent/coordination/blueprint-plain-succession/s1/manual-5b/`:

- `01-succession-before-establish.txt`: `/succession` refusal before any implementation (worktree copy active). `overlay-path.txt`, `project-path.txt` and `project2-path.txt` hold the disposable paths. `panes-final.txt` lists the panes before teardown.
- `run2/`: `01-established-worker-running.txt`, `02-armed-steer.txt`, `03-drain-abort.txt` and `04-after-armed.txt` are pane captures. `pane-final.txt` is the full final scrollback. `record-armed.json`, `record-drain-abort.json`, `record-preparing.json` and `record-final.json` (`briefing`) are record snapshots. `implementation-before-arming.json`, `implementation-at-drain-abort.json` and `implementation-worker-finished.json` are registry snapshots. `supervisor-session.jsonl`, `owner-session.jsonl` and `worker-session.jsonl` are the transcripts. `monitor/` holds a per-change record, registry and pane snapshot plus `transitions.log`.
- `run1/`: the same kinds of files for the superseded run. `05-drain-abort-41min.txt` shows the late abort, and `successor-pane-final.txt` shows the launched successor pane.

## Not covered

- The threshold path for arming; both runs armed with `/succession`.
- Run 2 after `briefing`. Observation stopped once `preparing` was reached, as the task allowed. The tmux session, and with it the running scribe, were killed in `briefing`, so run 2's launch, claim and close were not exercised. Run 1 did reach `closed`.
- The exact 30:00 deadline and the no-repeat-after-reload rule; the harness covers both with a fake clock.
- A live re-run of the idle-wait case; the harness covers it.
