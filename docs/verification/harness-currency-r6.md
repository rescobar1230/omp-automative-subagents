# Harness currency R6 manual acceptance (Spec #86)

Date: 2026-12-15. omp 19.4.0, Linux (WSL2). The Supervisor ran both checks in a fresh `omp -p` session.

Extension loaded explicitly with `-e`, from the integration worktree at `e0af3c1`:

```text
omp -p --no-session --no-extensions -e /home/rigo/projects/.worktrees/harness-currency-r6/s1-integration/src/omp/extension.ts --max-cost 0.5 "<prompt asking to quote the tool listing and run subagent_handover --help>"
```

omp warned that the default model `claude-code/claude-opus-5-5:high` was not found and used `deepseek/deepseek-v4-pro`.

## Result

| Check | Verdict | Observed | Evidence |
| --- | --- | --- | --- |
| 1. `subagent_handover` tool listing shows the per-action lines | PASS | `subagent_handover --help` printed the caller sentence, then one line per action for all 11 actions in `ACTIONS` order (`establish`, `prepare`, `commit`, `cancel`, `mandate`, `reconcile`, `record`, `status`, `recover`, `restart`, `stop`). The `<action>` argument description read "The handover action to run; see the tool description's per-action lines for when to use each and what it returns." | `/home/rigo/.omp/agent/coordination/blueprint-harness-currency-r6/s1/manual-1/omp-print.txt` |
| 2. `diff agents/succession-scribe.md ~/.omp/agent/agents/succession-scribe.md` shows only the story 6 sentence | PASS | The diff showed only lines 54–56, the story 6 "Open user Approvals" sentence | `/home/rigo/.omp/agent/coordination/blueprint-harness-currency-r6/s1/manual-1/scribe-diff.txt` |

Check 1 output (`omp-print.txt`):

```text
## 1) Verbatim entry from tool listing

- `subagent_handover` — Managed-owner coordination (supervisor; the exact current owner may call status and scope-free reconcile):

## 2) `subagent_handover --help` — first 20 lines

subagent_handover — Managed-owner coordination (supervisor; the exact current owner may call status and scope-free reconcile):
`establish`: start a managed implementation (supervisor only); returns the exact `task` call to spawn its owner
`prepare`: start a handover of a live owner; returns the `write agent://` checkpoint request to send (refused while stopped)
`commit`: commit a prepared live-owner handover once the checkpoint is acknowledged and no workers are running, or an owner recovery recorded by recover mode=replace-owner; returns the exact `task` call carrying the fresh owner's launch token
`cancel`: cancel a prepared handover before transfer; returns whether the restored owner resumes and the exact `write agent://` message to send
`mandate`: record or replace the structured scope baseline (supervisor only); returns the baseline revision and digest to have the owner reconcile before dispatch
`reconcile`: have the exact current owner acknowledge the mandate baseline (supervisor cannot call it); returns the reconciliation and continuation status
`record`: record candidate-bound check, review, claim, or acceptance evidence (supervisor only); returns the recorded entry and verification status
`status`: inspect an implementation (supervisor or exact live owner); returns the handover, execution, workers, events, and continuation status without writing
`recover`: recover a stuck handover, exited owner, or persistence problem (never lifts a stop; use restart); returns: no mode, the report and next step; cancel, the cancel result (and the owner's resume message when restored); replace-owner, the recovery id to commit next; abandon, the failed/paused confirmation; restore-backup, the restored continuation status; clear-stale-lock, a cleared-lock notice (confirm where required; retry-commit and retry-adoption are refused)
`restart`: restart a stopped implementation against a renewed mandate baseline (supervisor only); returns the authorization and, when an owner is active, the exact `write agent://` message to resume it
`stop`: record a durable stop for an implementation (supervisor only); returns the exact `write agent://` stop message when an owner lease exists and the stop is new, and shutdown accounting (no worker is killed)

Usage:
  subagent_handover <action> [OPTIONS] [@FILE] [-]

Arguments:
  <action> {establish|prepare|commit|cancel|mandate|reconcile|record|status|recover|restart|stop}  The handover action to run; see the tool description's per-action lines for when to use each and what it returns.
```

Check 2 output (`scribe-diff.txt`):

```text
$ diff agents/succession-scribe.md ~/.omp/agent/agents/succession-scribe.md
54,56c54,56
< continue. Say that each owed approval is asked at the completion report,
< never mid-run while an implementation still works. List every one so none is
< asked twice.
---
> continue. Say when each owed approval is asked: once work is stopped, just
> before merge or at the completion report, never mid-run while an
> implementation still works. List every one so none is asked twice.
exit=1
```

The live copy `~/.omp/agent/agents/succession-scribe.md` is updated by the afishtant session after the run, outside this run.

## Finding

The one-line system-prompt tool summary shows only the first line of the `subagent_handover` description, the caller sentence ending with a colon. The per-action lines do not appear there; they appear in the command's help (`subagent_handover --help`), as check 1 observed.

## Drift

| Check | Drift | Disposition |
| --- | --- | --- |
| 1 | Check 1 ran before merge, from the integration worktree, per Decision register entry 4; the Spec says "after merge", from the primary checkout. | Listed for the user to confirm. The Supervisor reruns check 1 from the primary checkout after merge and reports it in the completion report. |
| Setup | omp warned that the default model `claude-code/claude-opus-5-5:high` was not found and used `deepseek/deepseek-v4-pro`. | Environment drift. Check 1 ran on the fallback; check 2 needs no model. |
| 2 | The live copy still carries the old sentence; it was not changed in this run. | The afishtant session applies the story 6 sentence to the live copy after the run, outside this run. |
