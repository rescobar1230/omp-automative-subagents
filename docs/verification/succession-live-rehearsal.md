# Succession live rehearsal (issue #69)

Date: 2026-12-07. omp 19.4.0, Linux (WSL2), tmux 3.6. The supervisor ran interactively in a dedicated tmux session, `succession-rehearsal`, created for this rehearsal; the user's existing `pi-agents` session was never touched. The supervisor and the successor ran on `deepseek/deepseek-v4-pro`, the fallback omp chose after warning that the configured default `claude-code/claude-opus-5-5:high` was not found. The managed owner was a real `mp-orchestrator`.

The extension was loaded only from this ticket's worktree:

```sh
omp --no-extensions -e /home/rigo/projects/.worktrees/succession/s2-t05/src/omp/extension.ts
```

The tmux pane exported `OMP_SUCCESSION_THRESHOLD_TOKENS=1000` before starting omp. The default coordination directory was used (`~/.omp/agent/coordination/`), so succession records lived under `successions/<chain>/` and the implementation under `implementations/rehearsal-s2t05-mp/`. The project was disposable (`mktemp -d -p .../scratch rehearsal-XXXX`, `git init`), and every agent session started from it. The succession scribe was copied once from `agents/succession-scribe.md` to `~/.omp/agent/agents/succession-scribe.md` before the run.

Raw pane captures, session transcripts, the succession briefs and record snapshots are kept outside the repository under `~/.omp/agent/coordination/blueprint-succession/s2/t05/evidence/`. Every token, launch secret and digest is redacted below.

## Result

A full live succession ran end to end in real tmux, and `omp --resume` restored the fresh supervisor with its authority kept. A second succession, run to observe the owed-commit path after a post-claim kill, exposed a real isolation defect in the launched pane: the pane also discovered the extension configured in `~/.omp/agent/config.yml`, and when that older copy handled the claim it rewrote the record without the succession-work fields.

| Step | Observed | Evidence |
| --- | --- | --- |
| `/succession` refuses before any implementation exists | "Succession was not armed: this session supervises no implementation. Establish or adopt one first." | pane capture |
| `establish` reserves generation 1 and returns the task call | "Implementation rehearsal-s2t05-mp: generation 1 reserved. Issue exactly this task call next" | pane capture |
| Owner spawns and reconciles | owner `ProfitableKite` (`mp-orchestrator`); "Mandate baseline revision 1 reconciled for generation 1" | owner state, pane capture |
| Threshold arms | record `state: armed`, `reason: threshold` | `record.json` |
| Quiet point starts preparing | record `state: preparing`, step `prepare`; "Handover h-mxder9a5-9333815f prepared for implementation ... generation 1 → 2" | record, pane capture |
| Owner acknowledges the checkpoint | `subagent_ready` recorded; checkpoint summary "Rehearsal managed owner; nothing dispatched or mutated. Mandate reconciled; no candidate evidence." | owner state |
| Scribe writes the brief | `HappyPike` (`succession-scribe`) wrote `brief.md` with all five required sections; record moved to `launching` | brief, record |
| tmux split-window launches the successor | new pane `%11`; command line carried `omp --model ... -e <worktree extension> "<first prompt>"` | `tmux list-panes` |
| Fresh session claims | first positional call failed with the model's own quoting drift; `subagent_claim_succession --token ...` returned "you are supervisor at term 2" | pane capture |
| Old pane killed after the claim | record step `kill-pane`; `%10` gone from `tmux list-panes` | record, `tmux list-panes` |
| `omp --resume` keeps authority | resumed session id unchanged in `record.json` `current.sessionId`; `subagent_handover status` accepted and returned the implementation status | record, pane capture |
| Fresh owner adopts after the owed commit | "Handover h-mxder9a5-9333815f committed: generation 2 is pending adoption"; owner `ContemporaryRook`, generation 2, `adopted` | pane capture, owner state |

## Steps

1. Started the supervisor in the dedicated pane with the worktree extension and the low threshold. Confirmed the worktree copy was active: `/succession` existed, ran, and refused on "no implementation" instead of "unknown command". No duplicate-registration warning appeared.
2. Ran the managed-owner sequence from the supervisor: `subagent_handover action=establish` for `rehearsal-s2t05-mp` with `mp-orchestrator`, issued the returned `task` call, recorded a mandate revision 1, and sent the returned reconcile instruction to the owner. The owner reconciled and parked.
3. Let the threshold arm the chain at the next supervisor turn end. Record: `state: armed`, `reason: threshold`.
4. At the quiet point the driver sent one `prepare` follow-up. The supervisor ran it once; the owner showed a prepared handover.
5. The driver sent one checkpoint `write`; the owner answered with `subagent_ready` and the record moved to `briefing`.
6. The driver wrote the snapshots and sent the single scribe `task` call. The scribe wrote the brief; the driver checked its five sections and moved to `launching`.
7. The driver checked `$TMUX` and `$TMUX_PANE`, issued the single-use token, and ran `tmux split-window` in the old cwd. The new pane started a fresh `omp` with the claim instruction as its first prompt.
8. The successor claimed the token and became term 2. The old supervisor's poll then wrote the `kill-pane` step and ran `tmux kill-pane` on `%10`.
9. To test recovery, the new pane was killed right after the claim, while its claimed succession still owed one handover. A new pane ran:

```sh
omp --resume /home/rigo/.omp/agent/sessions/<project>/<timestamp>_<session-id>.jsonl \
  --no-extensions -e /home/rigo/projects/.worktrees/succession/s2-t05/src/omp/extension.ts
```

   Resume kept the same session id, so the record's current term still named it. omp first printed "Previous OMP process exited before completing the turn." and replayed the interrupted turn, which ran the owed `commit` before the manual `status` call. `subagent_handover status` was then accepted and returned the implementation. The owed line ("succession commit owed (handover ...)") was therefore settled by the replay and did not appear in that later status output. The claim result and the record at claim time did carry the owed entry.
10. The commit returned the fresh-owner `task` call. Issuing it spawned `ContemporaryRook`, which called `subagent_adopt` and became generation 2 with the handover `adopted`.
11. A second succession then armed automatically (the low threshold was still exported). It ran prepare, ready, scribe and launch again and claimed term 3. The second successor pane was killed immediately after the claim to probe the owed/resume path, which exposed the drift below.

## Drift

| Step | Drift | Disposition |
| --- | --- | --- |
| 8, 11 | The successor pane did not receive `--no-extensions`. `splitWindowArgs` forwards `OMP_*` variables and `-e` paths only, so the new pane may also discover the extension configured in `~/.omp/agent/config.yml` (the primary checkout, an older slice). | Confirmed. Isolation is not guaranteed: the first successor's claim used the worktree copy (the record kept `owed`, and the result had its wording), while the second claim returned the older copy's wording and rewrote the record. |
| 11 | The older copy's claim stripped the record to `{state, fromTerm, tokenDigest, updatedAt}`. `owed`, `handovers`, `pane` and the step markers disappeared. | Consequence of the row above. With `pane` gone, the term-2 supervisor could not kill its own pane; `%12` stayed alive until the rehearsal cleaned it up. The status call from the resumed term-3 supervisor was accepted but showed no "succession commit owed" line. |
| 8 | The successor's first claim call passed the token positionally, and the model's quoting produced "The succession token's chain prefix is invalid." The retry with `--token` succeeded. | Model invocation drift, not an adapter defect. The tool refused without changing the record. |
| 9 | `omp --resume` replayed the interrupted turn and ran the owed `commit` before the operator's `status` call. | Expected omp resume behaviour. It made the "owed commits shown" read race the replay; the owed entry was observed in the claim result and the record before resume instead. |
| Setup | The configured default model was not found; omp fell back to `deepseek/deepseek-v4-pro`. | Environment drift. Both supervisors and the owner ran on the fallback. |

## Not covered

- The automatic trigger at the default 127,000 tokens; this run used 1,000 to force it.
- A succession refused for missing tmux, missing scribe or claim timeout; the refusal paths are unit-tested, not re-run live here.
- Automatic retry or automatic resume: the Spec excludes both; the post-claim crash was recovered manually with `--resume`.
- Carrying live workers across a succession: excluded by the Spec.
