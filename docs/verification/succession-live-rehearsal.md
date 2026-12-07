# Succession live rehearsal (issue #69)

Date: 2026-12-07. omp 19.4.0, Linux (WSL2), tmux 3.6. The supervisor ran interactively in a dedicated tmux session, `succession-rehearsal`, created for these rehearsals; the user's existing `pi-agents` session was never touched. The supervisors and successors ran on `deepseek/deepseek-v4-pro`, the fallback omp chose after warning that the configured default `claude-code/claude-opus-5-5:high` was not found. The managed owners were real `mp-orchestrator` agents.

The extension was loaded only from this ticket's worktree:

```sh
omp --no-extensions -e /home/rigo/projects/.worktrees/succession/s2-t05/src/omp/extension.ts
```

Every supervisor pane exported `OMP_SUCCESSION_THRESHOLD_TOKENS=1000` before starting omp. The default coordination directory was used (`~/.omp/agent/coordination/`), so succession records lived under `successions/<chain>/`. The project was disposable (`rehearsal-70Oy` under the ticket scratch directory), and the succession scribe was copied once to `~/.omp/agent/agents/succession-scribe.md` before the runs.

Raw pane captures, session transcripts, record snapshots, briefs and owner states are kept outside the repository under `~/.omp/agent/coordination/blueprint-succession/s2/t05/evidence/`. Every token, launch secret and digest is redacted below.

Two runs are recorded. Run A was the first full rehearsal; it exposed an isolation defect and lost the owed-commit race. Run B is the focused owed-path rerun that fixed both and is the primary evidence.

## Result

Run B ran a full live succession in real tmux, killed the successor immediately after its claim and before any commit, resumed it with `omp --resume` with authority kept, observed the "succession commit owed" line, committed the owed handover, and saw the fresh owner adopt.

| Step | Observed | Evidence |
| --- | --- | --- |
| `/succession` refuses before any implementation exists | "Succession was not armed: this session supervises no implementation. Establish or adopt one first." | `owed-rerun/01-succession-before-establish.txt` |
| `establish` reserves generation 1 and returns the task call | "Implementation rehearsal-s2t05-owed-1: generation 1 reserved..." | `owed-rerun/term1-supervisor-session.jsonl` |
| Owner reconciles | owner `AsleepSnipe` (`mp-orchestrator`); "baseline revision 1 ... reconciled for generation 1" | `owed-rerun/implementation-established.json` |
| Threshold armed, quiet point started preparing | record `state: preparing`, `reason: threshold`, steps `prepare`, `checkpoint` (the bare `armed` state was observed live, not captured) | `owed-rerun/record-preparing.json` |
| Preparing, ready, briefing, launching | record snapshots show the step markers `prepare`, `checkpoint`, `scribe`; `subagent_ready` acknowledged; scribe `SeniorMarten` wrote `brief.md` | `owed-rerun/record-preparing.json`, `owed-rerun/record-briefing.json`, `owed-rerun/record-launching.json`, `owed-rerun/brief.md` |
| tmux split-window launches the successor | record names the old pane `%15` and lists the owed handover; the successor pane `%17` was observed live, not captured | `owed-rerun/record-launching.json` |
| Fresh session claims | claim result: "you are supervisor at term 2 ... Commit owed: handover h-mxdffbqe-cea0627d for "rehearsal-s2t05-owed-1"." | `owed-rerun/claimed-successor-session.jsonl` |
| Successor killed before any commit | record `state: claimed`, term 2, owed entry present; zero `committed: generation` results in its session; later `status` still reports the handover `prepared` | `owed-rerun/record-claimed.json`, `owed-rerun/claimed-successor-session.jsonl`, `owed-rerun/resume-status-capture.txt` |
| Old pane killed after the claim | record step `kill-pane` with `pane: %15`; the final pane list has only `%16` | `owed-rerun/record-after-resume-status.json`, `owed-rerun/panes-final.txt` |
| `omp --resume` keeps authority | resumed session id unchanged in the record's `current`; no commit before the manual `status` call; `status` accepted and printed the owed line | `owed-rerun/resume-status-capture.txt`, `owed-rerun/record-after-resume-status.json` |
| Owed commit finishes the transfer | "Handover h-mxdffbqe-cea0627d committed: generation 2 is pending adoption"; record `state: closed`, `owed: []` | `owed-rerun/record-closed.json`, `owed-rerun/resumed-session-final.jsonl` |
| Fresh owner adopts | owner `YearningCaribou`, generation 2, `adopted` | `owed-rerun/implementation-adopted.json` |

### Run B: the owed-path rerun

1. Started the supervisor in a new dedicated pane with the worktree extension and the low threshold. `/succession` existed and refused on "no implementation", so the worktree copy was active. No duplicate-registration warning appeared.
2. Established `rehearsal-s2t05-owed-1` with `mp-orchestrator`, issued the returned task call, recorded a mandate revision 1, and sent the returned reconcile instruction to the owner. The owner `AsleepSnipe` reconciled and parked.
3. At the next turn end the threshold armed the chain. The driver moved through the quiet point, `prepare`, the checkpoint `write` and the owner's `subagent_ready`, then `briefing`; the scribe `SeniorMarten` wrote a five-section `brief.md` and the record entered `launching`.
4. The driver issued the token and ran `tmux split-window`, creating successor pane `%17`. The record snapshot at launch named the old pane and listed the owed handover.
5. The operator polled the record every 0.1 s. The record's `launchedAt` is 15:32:17.973 Z and the successful claim result landed at 15:32:28.928 Z. The operator killed `%17` immediately after that claim result; the kill instant itself was observed live, not captured. The claimed session contains no `committed: generation` result, and the resumed `status` still reported the handover `prepared`; the owed entry was intact.
6. The spare pane resumed the claimed session:

```sh
env PI_CONFIG_FILES=<overlay> OMP_SUCCESSION_THRESHOLD_TOKENS= \
  omp --resume <claimed-session-file> --no-extensions \
  -e /home/rigo/projects/.worktrees/succession/s2-t05/src/omp/extension.ts
```

   The empty `OMP_SUCCESSION_THRESHOLD_TOKENS` turned automatic succession off for the resumed process. It printed "Previous OMP process exited before completing the turn." and stayed idle; it did not replay or commit.
7. A `subagent_handover status` call from the resumed session was accepted. Its output included:

```text
Implementation rehearsal-s2t05-owed-1: handover prepared (h-mxdffbqe-cea0627d)
Execution: running
Owner: generation 1, retiring, ...
...
succession commit owed (handover h-mxdffbqe-cea0627d)
```

8. The resumed supervisor ran `subagent_handover action=commit`. It returned the fresh-owner task call; issuing it spawned `YearningCaribou`, which adopted generation 2.

### Isolation for the launched pane

`splitWindowArgs` forwards `OMP_*` variables and `-e` paths, but not `--no-extensions`, so the successor pane also discovers `~/.omp/agent/config.yml` (the primary checkout, an older slice). Before run B, the operator used the documented `PI_CONFIG_FILES` environment variable: an overlay file containing `extensions: []`, set in the tmux session environment so the split pane inherits it. No `config.yml` was edited. Under that overlay the launched claim returned the worktree copy's wording (including "Commit owed") and the record kept the succession-work fields, which shows the older copy was not the handler. Run A, without the overlay, failed that isolation check.

## Run A: first full rehearsal and its limits

A full succession ran end to end: the first supervisor (worktree extension only) established `rehearsal-s2t05-mp`, armed at the low threshold, prepared `ProfitableKite`'s handover (1 → 2), took `subagent_ready`, had the scribe write the brief, split the pane, claimed term 2, and killed the old pane `%10`.

The successor was killed after the claim to test resume, but the commit had already finished 0.6 s before the SIGHUP. The transcript shows the commit result at 15:13:36.262 Z, session exit at 15:13:36.907 Z, resume activation at 15:13:43.439 Z, and the `status` call at 15:13:51.659 Z, with no post-resume commit. Resume therefore kept authority (same session id, `status` accepted), but nothing was owed at that point, so run A did not exercise the owed path. The false "resume replayed the commit" account in the first version of this file is corrected here.

Run A also ran a second succession. Without the overlay, the successor pane's duplicate extension registration resolved to the older configured copy; its claim returned wording without "Commit owed" and rewrote the record to only `{state, fromTerm, tokenDigest, updatedAt}`. `owed`, `handovers`, `pane` and the step markers were dropped, so the old pane `%12` was not killed, and the term-3 `status` (accepted) showed no owed line. `evidence/record-after-second-claim.json` preserves that stripped record.

## Drift

| Run, step | Drift | Disposition |
| --- | --- | --- |
| A, 5 (successor claim) | The successor pane did not receive `--no-extensions` and discovered the extension in `config.yml`; duplicate registration resolved to the older copy on the second succession. | Fixed for run B with the `PI_CONFIG_FILES` overlay (`extensions: []`) inherited by the split pane. Without that isolation the successor can write an older-schema record. |
| A, 5 | The second claim stripped `owed`, `handovers`, `pane` and step markers. | Consequence of the row above. The old pane stayed alive and term-3 `status` showed no owed line. Record kept in `evidence/record-after-second-claim.json`. |
| A, 9 | The successor was killed after its commit completed (0.6 s), so the resumed status could not show owed. | Account corrected. Run B killed before any commit and captured the owed line. |
| B, 5 | The successor's first claim call passed the token inside a JSON string, producing "The succession token's chain prefix is invalid."; the retry with the bare token succeeded. | Model invocation drift. The tool refused without changing the record. |
| Setup | The configured default model was not found; omp fell back to `deepseek/deepseek-v4-pro`. | Environment drift. Both supervisors and the owners ran on the fallback. |

## Evidence index

Under `~/.omp/agent/coordination/blueprint-succession/s2/t05/evidence/`:

- Run B: `owed-rerun/` holds the setup capture, per-state record snapshots, launch/final pane lists, the claimed successor and resumed session transcripts, the resume status capture, the brief and owner states.
- Run A: `term2-session.jsonl` and `term3-session.jsonl` hold the first successor and term-3 transcripts; `new-pane-claim-scrollback.txt` and `second-successor-claim-scrollback.txt` hold pane scrollbacks; `record-after-second-claim.json` holds the stripped record.
- Run A's per-state record snapshots were not kept. Its account cites the saved transcripts (`term2-session.jsonl`, `term3-session.jsonl`) and the pane scrollbacks; statements in Run A's prose that those artifacts do not show were observed live, not captured.

## Not covered

- The automatic trigger at the default 127,000 tokens; these runs used 1,000 to force it.
- Succession refused for missing tmux, missing scribe or claim timeout; those refusal paths are unit-tested, not re-run live here.
- Automatic retry or automatic resume: the Spec excludes both; the post-claim crash was recovered manually with `--resume`.
- Carrying live workers across a succession: excluded by the Spec.
