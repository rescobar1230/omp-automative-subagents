# Harness currency R6 manual acceptance (Spec #86)

Date: 2026-12-15. omp 19.4.0, Linux (WSL2). Manual checks ran in fresh `omp -p` sessions.

Extension loaded explicitly with `-e`. First run, from the integration worktree at `e0af3c1`:

```text
omp -p --no-session --no-extensions -e /home/rigo/projects/.worktrees/harness-currency-r6/s1-integration/src/omp/extension.ts --max-cost 0.5 "<prompt asking to quote the tool listing and run subagent_handover --help>"
```

Second run, from the `s1-fix` worktree after the description change:

```text
omp -p --no-session --no-extensions -e /home/rigo/projects/.worktrees/harness-currency-r6/s1-fix/src/omp/extension.ts --max-cost 0.5 "Do two things and nothing else. 1) Quote verbatim, in a fenced block, the full entry for the subagent_handover tool command exactly as it appears in your tool listing / system prompt (summary text included). 2) Run the bash command 'subagent_handover --help' and paste its first 20 lines verbatim in a fenced block. Make no other tool calls."
```

Third run, from the `s1-fix` worktree after shortening the summary first line, with the same command:

```text
omp -p --no-session --no-extensions -e /home/rigo/projects/.worktrees/harness-currency-r6/s1-fix/src/omp/extension.ts --max-cost 0.5 "Do two things and nothing else. 1) Quote verbatim, in a fenced block, the full entry for the subagent_handover tool command exactly as it appears in your tool listing / system prompt (summary text included). 2) Run the bash command 'subagent_handover --help' and paste its first 20 lines verbatim in a fenced block. Make no other tool calls."
```

All three runs warned that the default model `claude-code/claude-opus-5-5:high` was not found and used `deepseek/deepseek-v4-pro`.

## Result

| Check | Verdict | Observed | Evidence |
| --- | --- | --- | --- |
| 1a. System-prompt summary lists every action | PASS | The summary shows the caller sentence followed by all 11 actions in order through `stop.`, with no `…` before `stop`: `subagent_handover — Managed-owner coordination (supervisor; current owner: status, scope-free reconcile): establish, prepare, commit, cancel, mandate, reconcile, record, status, recover, restart, stop.` | `/home/rigo/.omp/agent/coordination/blueprint-harness-currency-r6/s1/manual-1/omp-print-3.txt` |
| 1b. `subagent_handover --help` shows one line per action | PASS | The help printed the caller sentence with all 11 actions ending `stop.`, then one line per action for all 11 actions in `ACTIONS` order (`establish`, `prepare`, `commit`, `cancel`, `mandate`, `reconcile`, `record`, `status`, `recover`, `restart`, `stop`). The `<action>` argument description read "The handover action to run; see the tool description's per-action lines for when to use each and what it returns." | `/home/rigo/.omp/agent/coordination/blueprint-harness-currency-r6/s1/manual-1/omp-print-3.txt` |
| 2. `diff agents/succession-scribe.md ~/.omp/agent/agents/succession-scribe.md` shows only the story 6 sentence | PASS | The diff showed only lines 54–56, the story 6 "Open user Approvals" sentence | `/home/rigo/.omp/agent/coordination/blueprint-harness-currency-r6/s1/manual-1/scribe-diff.txt` |

Check 1 output (`omp-print-3.txt`):

````text
Warning: Default model claude-code/claude-opus-5-5:high not found. Using deepseek/deepseek-v4-pro
Working...
1) Verbatim entry from the tool listing:

```
subagent_handover — Managed-owner coordination (supervisor; current owner: status, scope-free reconcile): establish, prepare, commit, cancel, mandate, reconcile, record, status, recover, restart, stop.
```

2) First 20 lines of `subagent_handover --help`:

```
subagent_handover — Managed-owner coordination (supervisor; current owner: status, scope-free reconcile): establish, prepare, commit, cancel, mandate, reconcile, record, status, recover, restart, stop.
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

Options:
  --action {establish|prepare|commit|cancel|mandate|reconcile|record|status|recover|restart|stop}  The handover action to run; see the tool description's per-action lines for when to use each and what it returns.  (required)
  --implementation <STRING>  Managed implementation identity (required for every action).
  --agent <STRING>  For action=establish: the agent definition the managed owner runs (for example mp-orchestrator).
```
````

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

omp 19.4.0 shows only the first line of an extension tool's description in the system-prompt tool summary and truncates that one-line summary at ~197 characters including the trailing `…`. The first line was shortened to fit the cut: it is 181 characters and lists all 11 actions through `stop.` in the summary, so no truncation occurs. The per-action lines still appear only in the command's help (`subagent_handover --help`), as check 1b observed.

## Drift

| Check | Drift | Disposition |
| --- | --- | --- |
| 1a | The first run (`omp-print.txt`, at `e0af3c1`) showed the system-prompt summary with the caller sentence and no action names. | Led to Decision register entry 6: the description's first line now lists the action names, and check 1 was split into 1a and 1b. |
| 1a, 1b | All three check 1 runs ran before merge, per Decision register entry 4; the Spec says "after merge", from the primary checkout. The first ran from the integration worktree, the second and third from the `s1-fix` worktree. | Listed for the user to confirm. The Supervisor reruns check 1 from the primary checkout after merge and reports it in the completion report. |
| 1a | The one-line system-prompt summary was truncated before `stop` (202 chars against omp 19.4.0's ~197-char cut). | Resolved by shortening the first line to 181 chars so every action name fits before the cut; the third run (`omp-print-3.txt`) shows 1a PASS. |
| Setup | omp warned that the default model `claude-code/claude-opus-5-5:high` was not found and used `deepseek/deepseek-v4-pro`. | Environment drift. All three check 1 runs used the fallback; check 2 needs no model. |
| 2 | The live copy is updated by the afishtant session after the run. | Outside this run; the diff above is the observed run evidence. |
