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

## Plain succession (Slice 2, steps 1–6)

Date: 2026-12-13. omp 19.4.0, Linux (WSL2), tmux. The checks ran in a new tmux session, `plain-s2`, created for this check. The user's `pi-agents` session was not touched. Steps 1–4 ran on `deepseek/deepseek-v4-pro`. omp chose that fallback after warning that the configured default `claude-code/claude-opus-5-5:high` was not found. Step 5 ran on `deepseek/deepseek-flash` (`--model`). The scribe ran on `deepseek-flash` in every step (`model: "@specialist"`).

The extension was loaded only from the Slice 2 integration worktree (`blueprint/plain-succession-s2`, tip `94a40fd`):

```sh
export PI_CONFIG_FILES=<overlay>   # file content: extensions: []
OMP_SUCCESSION_PLAIN=1 OMP_SUCCESSION_THRESHOLD_TOKENS=28000 \
  omp --no-extensions -e /home/rigo/projects/.worktrees/plain-succession/s2-integration/src/omp/extension.ts
```

The overlay was also set in the tmux session environment (`tmux set-environment`), so split panes inherited it. The default coordination directory was used. The installed scribe `~/.omp/agent/agents/succession-scribe.md` is identical to `s2-integration/agents/succession-scribe.md` (`diff` empty). It was used as-is.

Raw evidence is kept outside the repository under `~/.omp/agent/coordination/blueprint-plain-succession/s2/manual/`. Paths below are relative to it. Succession tokens in copied panes and transcripts are replaced with `<REDACTED>` or `<SECRET>`. No token appears in this account.

### Threshold

The base context was measured in a fresh session in `~/projects/afishtant` with a one-word prompt and no tools. The first `turn_end` read 13,328 tokens (`00-base-measure-session.jsonl`). That is lower than the 21.7k noted earlier the same day. The low threshold was set to 28,000: base + about 15k, and above the first-turn reading of every session (13.5k–15.5k), so no session armed on its first turn.

### Result

| Step | Verdict | Observed | Evidence |
| --- | --- | --- | --- |
| 1. Plain session passes the threshold; brief with eleven headings; new pane claims; old pane closes | PASS on retry. First (threshold) attempt FAIL. | Chain `52868c10-…` armed at 19:58:45 Z, `reason: threshold`, `form: plain`, 32,549 tokens at arming (previous `turn_end` 27,045). The scribe wrote `## Role` plus the eleven headings. The brief check refused it: "unexpected heading(s): role". The attempt failed at 20:00:46 Z and the session kept authority. Re-armed with `/succession` at 20:01:28 Z. The second brief held exactly the eleven headings. Pane `%26` launched at 20:02:43 Z, the claim closed term 1 at 20:02:53 Z (`current.term: 2`), and pane `%25` was killed at 20:02:56 Z. | `01-step1-failed-pane.txt`, `step1/brief-term1-invalid.md`, `step1/record-failed.json`, `step1/brief-term1.md`, `step1/record-closed-term2.json`, `monitor/transitions.log` |
| 2. Successor's first answer names the next action from "Next Stage" | PASS | The brief's "Next Stage": read `agent://S2SliceFixWorker`'s report and rerun `tests/omp/succession-drain.test.ts` in the s2-integration worktree. After the claim, the successor read the brief and then read `agent://S2SliceFixWorker` twice. It then tried `ls`/`git status` in `s2-fix1`, which bash-guard held for confirmation. The operator aborted that command. Asked for its next action, it answered: "Read agent://S2SliceFixWorker report, then rerun tests/omp/succession-drain.test.ts alone in the s2-integration worktree at 94a40fd …". The Next Stage itself is wrong for this session; see Findings. | `02-successor-pane.txt`, `02-successor-first-answer-pane.txt`, `step3/term2-session.jsonl` |
| 3. Successor passes the threshold again; arms at term 2, same chain | PASS | The operator redirected term 2 to summarise four files. At 20:09:27 Z chain `52868c10-…` armed with `fromTerm: 2`, `reason: threshold`, `form: plain`, 32,018 tokens at arming. It ran on without help: brief `2/brief.md` (eleven headings), pane `%27` launched at 20:10:49 Z, claimed at 20:11:03 Z (`current.term: 3`), and pane `%26` closed at 20:11:04 Z. | `step3/record-armed-term2.json`, `step3/brief-term2.md`, `step3/record-closed-term3.json`, `step3/term3-pane.txt`, `monitor/transitions.log` |
| 4. Same start without `OMP_SUCCESSION_PLAIN` | PASS | `turn_end` readings 13,543, 21,358, 26,846, 33,633, 37,944: two above 28,000. No new directory under `successions/` (listing compared before and after). No session file is referenced by any record. No `omp-succession` message is in the transcript, and the pane holds no succession notice. | `step4/session.jsonl`, `step4/pane.txt`, `step4-successions-before.txt` |
| 5. Flash, threshold unset (168,000); arms at the first `turn_end` ≥ 168,000; claim completes | Arming PASS. Claim FAIL on the threshold attempt; PASS on the fourth (command) attempt. | Plain session in `omp-automative-subagents`, reading seven `src/core`/`tests/core` files. `turn_end` readings rose 149,484 → 161,148 → then the attempt armed at 20:15:11 Z with 169,943 tokens at arming, `reason: threshold`, `form: plain`. No compaction entry in the transcript. The brief held the eleven headings. Pane `%29` launched at 20:16:05 Z. No claim arrived: "claim timeout: no claim within 120 s of split-window" at 20:18:04 Z; pane `%29` was killed. `/succession` re-arms failed the same way twice more (`%30`, `%31`). The fourth attempt, `/succession` at about 20:25:30 Z, claimed at 20:26:55 Z (`current.term: 2`, `state: closed`), and pane `%28` closed at 20:26:56 Z. | `step5/record-armed.json`, `step5/record-failed.json`, `step5/record-failed-retry1.json`, `step5/record-closed.json`, `step5/brief.md`, `step5/brief-claimed.md`, `step5/pane-failed.txt`, `step5/predecessor-session.jsonl`, `step5/successor-*.jsonl`, `step5/successor-attempt4-pane*.txt` |
| 6. Opus `reviewer` reads the step 5 brief against its transcript | FAIL (2 of 4 criteria) | Headings: PASS, all eleven, "Questions for you" is "None.". Next Stage: PASS, "Read `tests/core/stop.test.ts` from line 301 to its end" matches the last read (`[Showing lines 1-300 of 1874 …]`). Contradiction: FAIL, two "Corrections" bullets deny facts the transcript holds (a "no edits" message exists at 20:15:17.964 Z; the 1,874-line length is shown). D23: FAIL, near-verbatim reuse of scribe wording: "Marked by hand from the transcript, never computed.", "Both clocks, as the transcript shows, marked by hand:", "Recomputed by hand at this note", and the labels "Proof line" / "Pass condition" / "What it cannot catch". | `step6-review.md` |

| Time (Z) | Event |
| --- | --- |
| 19:58:45 | Step 1 armed, chain `52868c10-…`, 32,549 tokens |
| 20:00:46 | Step 1 attempt failed: brief has `## Role` |
| 20:02:53 | Step 1 retry claimed, term 2 |
| 20:09:27 | Step 3 armed at term 2, 32,018 tokens |
| 20:11:03 | Term 3 claimed |
| 20:15:11 | Step 5 armed, chain `573dd495-…`, 169,943 tokens |
| 20:18:04, 20:21:37, 20:25:08 | Step 5 claim timeouts (attempts 1–3) |
| 20:26:55 | Step 5 attempt 4 claimed, term 2 |

Step 5 cost: $0.122 in total for all four attempts. Predecessor session $0.049, four scribes $0.057, four successor sessions $0.015. That is under the $0.15 budget.

### Procedure

1. A new tmux session ran a monitor (`scripts/monitor.sh`) that saved every new record revision, without the token, and every pane change (`monitor/`).
2. Base: a fresh plain session in `~/projects/afishtant` answered one word. The first `turn_end` read 13,328 tokens.
3. Steps 1–3: a plain session with threshold 28,000 summarised spec and research files, one read per turn, with no edits and no commands. After the failed first attempt, `/succession` re-armed it. The operator stopped the successor's first foreign command, asked for its next action, then gave it four files to summarise. Term 2 armed and ran on to term 3. The operator then exited term 3.
4. Step 4: the same start without `OMP_SUCCESSION_PLAIN`, the same kind of reading, past 28,000.
5. Step 5: `OMP_SUCCESSION_PLAIN=1 omp --model deepseek/deepseek-flash --max-cost 0.3 --no-extensions -e …` in `omp-automative-subagents`, threshold unset. The session read seven large core files in ranges. After each claim timeout, `/succession` re-armed it, up to the fourth attempt.
6. Step 6: one `reviewer` (Opus, `claude-opus-5-5:high`) read `step5/brief-claimed.md` against `step5/predecessor-session.jsonl` up to the fourth scribe task, and the scribe file. It wrote `step6-review.md`.
7. The monitor was stopped. The tmux session `plain-s2` ended when its last pane exited.

### Findings

- **The first prompt's claim form is refused every time.** `firstPrompt` writes `subagent_claim_succession {"token":"<chain>.<secret>"}` (`src/omp/succession-launch.ts:78`). Every successor ran that text as a bash tool command, once with the JSON quoted. omp binds the whole JSON text to the positional `<token>`. `parseToken` then takes everything before the last dot, `{"token":"<chain>`, as the chain, and refuses it: "The succession token's chain prefix is invalid." (`src/core/succession.ts:773-775`). This happened in all five successors (`step3/term2-session.jsonl`, term 3, and step 5 attempts 1–3). The forms that worked were the bare positional token and `--token`. The tests call the tool directly with `{ token }` (`tests/omp/succession-launch.test.ts:342`) and pin the prompt text (`:122`), so they cannot catch it. README line 56 documents the working form, `subagent_handover -j '<json>'`.
- **That refusal turned into a claim timeout in step 5.** In attempts 1–3 the Flash successor investigated the refusal with piped or redirected bash (`grep … | head`, `ls …; cat … | head`). Each assistant message was persisted only when the pane was killed, 114–117 s later. [INFERENCE] bash-guard held each of those commands for interactive confirmation, as it visibly did for the step 2 successor (`02-successor-pane.txt`, "Potentially destructive bash command"). Nobody answered, so the 120 s claim deadline (`SUCCESSION_CLAIM_TIMEOUT_MS`, `src/core/succession.ts:153`) expired. Attempt 4 used `--token` first and claimed in 5 s. The steps 1 and 3 successors in afishtant retried with the positional form at once and claimed within seconds. So the claim succeeded only when the model guessed the right syntax before it reached a guarded command.
- **The Flash scribe wrote a managed heading into a plain brief.** The first step 1 brief opened with `## Role`, then the eleven headings. `checkBrief` refused it (`src/omp/succession-run.ts:452-458`), and the attempt failed with no automatic retry, as designed. The scribe file puts both forms' literal `##` headings in one file (`agents/succession-scribe.md:41` under `## Managed attempt`, `:79-122` under `## Plain attempt`). The later five briefs had exactly the eleven headings.
- **The step 1 and step 3 briefs describe another run, not the session.** The term 1 session was summarising afishtant files. Its scribe read `ROADMAP.md` and the newest Checkpoint, as instructed, then went further: the coordination directory, `blueprint-plain-succession/checkpoint.md`, `register.md`, Slice 2 reviews, the suite log and this check's own evidence (`step1/scribe1-session.jsonl`, `step1/scribe1-retry-session.jsonl`). It wrote a "Next Stage" about the Supervisor's Slice 2 gate. The successor began acting on it: it read `agent://S2SliceFixWorker` and tried `git status` in `s2-fix1`. The step 1 brief was not reviewed by step 6; this is the operator's reading.
- **D23: the scribe's wording leaks into the brief.** The Opus review found near-verbatim phrases from `## Plain attempt` / `## Content rules` in the step 5 brief, for example "Marked by hand from the transcript, never computed." (scribe file: "marked by hand, never computed"). They are short labels, not whole instructions.
- **The step 5 brief "corrects" facts that were right.** After three failed attempts, the fourth scribe read the earlier brief and retracted two true statements (see step 6). [INFERENCE] Earlier failed attempts leave a brief at the same path, and the next scribe treats it as an input.

### Drift

| Step | Drift | Disposition |
| --- | --- | --- |
| Setup | The configured default model was not found, so steps 1–4 ran on `deepseek/deepseek-v4-pro`. | Environment drift. |
| Setup | Base context measured 13,328, not about 21.7k. Threshold 28,000, not about 40,000. | The rule "base + about 15k, never below the base" was kept. |
| 1 | The passing attempt was armed with `/succession` after the threshold attempt failed on the brief. | Recorded as a FAIL of the threshold attempt. The rest of the flow was exercised on the retry. |
| 2 | The successor's first output was tool calls, not an answer. The operator aborted one guarded command and asked for its next action. | The answer and the tool calls both follow the brief's Next Stage. |
| 3 | The operator redirected term 2 to read afishtant files, so it would not act on the foreign Next Stage, and prompted once to continue. | The arming under test came from the threshold. |
| 5 | `--max-cost 0.3` was added as a guard. Three `/succession` re-arms were needed before a claim completed. | Recorded as a claim FAIL on the threshold attempt. |
| 5 | Bash-guard was active in `plain-s2`; `OMP_BASH_GUARD_DISABLED` was not set there. | It is a likely factor in the claim timeouts; see Findings. |
| All | Evidence copies of panes and transcripts were edited to redact tokens. | Required; nothing else was changed. |

### Evidence index

Under `~/.omp/agent/coordination/blueprint-plain-succession/s2/manual/`:

- `overlay-path.txt`, `start-time.txt`, `successions-before.txt`, `step4-successions-before.txt`, `step5-successions-before.txt`: setup and chain listings. `scripts/monitor.sh`: the monitor.
- `00-base-measure-pane.txt`, `00-base-measure-session.jsonl`: base context.
- `01-step1-failed-pane.txt`; `step1/`: `brief-term1-invalid.md`, `record-failed.json`, `brief-term1.md`, `record-closed-term2.json`, `term1-session.jsonl`, `scribe1-session.jsonl` (refused brief), `scribe1-retry-session.jsonl`.
- `02-successor-pane.txt`, `02-successor-first-answer-pane.txt`: step 2.
- `step3/`: `record-armed-term2.json`, `brief-term2.md`, `record-closed-term3.json`, `term2-session.jsonl`, `term3-pane.txt`.
- `step4/`: `pane.txt`, `session.jsonl`.
- `step5/`: `record-armed.json`, `record-failed.json`, `record-failed-retry1.json`, `record-closed.json`, `brief.md` (attempt 1), `brief-retry1.md` (attempt 2), `brief-claimed.md` (attempt 4), `pane-failed.txt`, `predecessor-session.jsonl`, `successor-<session>.jsonl` (four successors, redacted), `successor-attempt4-pane.txt`, `successor-attempt4-pane-final.txt`.
- `step6-review.md`: the Opus reviewer's report.
- `monitor/`: every record revision of both chains, and `transitions.log`.

### Not covered

- Step 5's ordering against omp compaction on a smaller window. Flash has a 1M window, as the Spec notes.
- A claim on a threshold-armed step 5 attempt. Only the fourth, command-armed attempt claimed.
- Step 6 review of the step 1 and step 3 briefs. Their off-task Next Stage is the operator's reading, not a reviewed verdict.
- Whether bash-guard caused the step 5 stalls. The panes of attempts 1–3 were not captured live.
- A fix or re-test for any finding.

### Re-check on b06212d

After the repairs (D26 at `1d6a90e`, D27 at `b06212d`), steps 1, 5 (arming and claim) and 6 were re-run live on 2026-12-13 in a new tmux session, `plain-s2b`, with the same setup. Evidence is under `s2/manual/recheck/`.

| Re-check | Verdict | Observed | Evidence |
| --- | --- | --- | --- |
| R1. Steps 1 and 3: threshold attempt, claim with `--token` | PASS | Chain `e37b27c0-…`: term 1 armed at the threshold, the brief held exactly the eleven headings, and the successor claimed on its first call with `subagent_claim_succession --token …`. Term 2 armed at the threshold, wrote an eleven-heading brief, and term 3 claimed on its first call. | `r1/brief-term1.md`, `r1/brief-term2.md`, `r1/term3-pane.txt`, `monitor/transitions.log` |
| R2. Step 5: Flash, threshold unset (168,000) | Arming and claim PASS, with drift | Chain `60126961-…` armed at 21:11:55 Z, `reason: threshold`, `form: plain`, 175,276 tokens at arming. The brief held the eleven headings. The successor claimed at 21:12:55 Z, about 4 s after launch, with `--token`. | `r2/brief.md`, `r2/predecessor-session.jsonl`, `monitor/` |
| R3. Step 6: Opus `reviewer` reads the R2 brief against its transcript | FAIL (2 of 4 criteria) | Headings PASS; Next Stage PASS (resume at line 2101 of `continuation.test.ts`). Contradiction FAIL: an unfounded `Corrections` bullet about the operator's nudges, `coordination.ts` given as 7000 lines against the tool's 6780, and a time account that calls about 10 of 11.5 idle minutes "chunked reads". D23 FAIL: softer echoes of scribe wording ("hand-marked", "cannot catch", "No merges, no repairs"). | `r3-review.md` |

Drift:

- R1: an operator `/exit` produced an extra `turn_end`, which armed term 3 (revision 25) before the session exited. The record stays armed at term 3; nothing else ran.
- R2: `plain-s2b` lacked `tmux set-environment PI_CONFIG_FILES`, so the successor pane loaded the `main` extension too. Its claim wrote `form: managed` on the closed record. The predecessor had the overlay, so arming and the brief are clean. The claim command is parsed by omp before either extension sees it, and R1 proved it on a clean setup, so R2 was not re-run.

Outcome: the claim-form finding and the managed-heading finding are fixed. Brief accuracy and scribe-wording reuse (step 6) still fail; per D17 they are scribe model quality with no automated check.
