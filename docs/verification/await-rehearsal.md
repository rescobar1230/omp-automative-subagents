# Await manual acceptance rehearsal (Spec #93, Slice 2)

Date: 2026-12-20. omp 19.4.0, Node v22.22.1, Linux (WSL2). The method follows the Slice 1 record, `liveness-rehearsal.md`.

Code under test: the integration worktree `/home/rigo/projects/.worktrees/liveness-await/s2-integration` at `c249b47` (branch `blueprint/liveness-await-s2`). The user's installed config loads the extension from the primary checkout, so the supervisor ran with `--no-extensions` and loaded the worktree extension with `-e`.

Working directory: a throwaway repository, `/home/rigo/projects/.worktrees/liveness-await/scratch/await-rehearsal` (one commit, `67bbbf3`). Its `checkpoint.md` held one line at the start, a quoted mention only:

```text
Next we write "Run complete."
```

Supervisor, started in its own tmux session `await-rehearsal`:

```text
cd /home/rigo/projects/.worktrees/liveness-await/scratch/await-rehearsal && /home/rigo/.omp/bin/omp --no-extensions -e /home/rigo/projects/.worktrees/liveness-await/s2-integration/src/omp/extension.ts --model deepseek/deepseek-flash --max-cost 3 --auto-approve
```

Session file: `2026-12-20T10-52-35-891Z_01a29314-fcb3-75e8-9023-a553032a4eab.jsonl`. The supervisor got four prompts (`prompt-1-tools.txt` … `prompt-4-git-ref.txt` in the evidence directory):

1. List every tool in the session and say how many are named `await`. Call no tool.
2. Run `await --help`.
3. Call `await` once: condition `file-line`, path `<scratch>/checkpoint.md`, line `Run complete.`, deadline `5m`, poll `2s`. Then quote any wake and call no tools.
4. Call `await` once: condition `git-ref`, repo `<scratch>`, ref `refs/tags/nope-tag`, deadline `1m`, poll `1s`. Then quote any wake and call no tools.

The CLI checks ran from a plain shell in the scratch repository with `node /home/rigo/projects/.worktrees/liveness-await/s2-integration/bin/omp-await.mjs`.

Evidence directory: `/home/rigo/.omp/agent/coordination/blueprint-liveness-await/s2/rehearsal/` (pane captures `pane-01` … `pane-08`, the four prompts, `armed-details.txt`, `checkpoint-before.txt`, `checkpoint-after.txt`, `cli-runs.txt`).

## Timeline (UTC)

| Time | Event |
| --- | --- |
| 10:52:34 | Supervisor started in tmux session `await-rehearsal`; extension loaded with no load or registration error in the pane |
| 10:53:03 | Prompt 1 (tool list). The model listed its top-level tools and named `await` among the extension commands |
| 10:53:35 | Prompt 2: `await --help` exited 0 and printed the `await` usage (conditions, `<deadline>`, `--poll`, …) |
| 10:54:07.014 | Prompt 3: `await file-line 5m --path …/checkpoint.md --line "Run complete." --poll 2s` returned at once: `Await armed (…): … Deadline 2026-12-20T10:59:07.008Z; poll 2s.` Tool details: `"armed":true`, `"pollMs":2000` |
| 10:54:07 – 10:55:08 | About 60 s with only the quoted mention in the file: no wake |
| 10:55:08.098 | Shell appended the exact line `Run complete.` to `checkpoint.md` |
| 10:55:09.015 | One wake (`custom_message`, `customType: await`): `Await held: file-line …/checkpoint.md Run complete.. path …/checkpoint.md: exists`. The model quoted it at 10:55:10.637 |
| 10:55:33.733 | Prompt 4: `await git-ref` on `refs/tags/nope-tag` armed, `Deadline 2026-12-20T10:56:33.727Z; poll 1s` |
| 10:55:56 – 10:55:58 | CLI checks run from the shell (below) |
| 10:56:33.743 | One wake: `Await still waiting: git-ref … refs/tags/nope-tag; deadline 2026-12-20T10:56:33.727Z passed. ref refs/tags/nope-tag: unresolved (git exited with status 1)` |
| 10:57:23 | `/exit`; tmux session killed |

## Result

| Check | Verdict | Observed | Evidence |
| --- | --- | --- | --- |
| 1. `await` registered with no name clash | PASS (with deviation D1) | The extension loaded without error. omp 19.4.0 exposes extension tools as commands run through `bash`; `await` was listed once among them. `await --help` exited 0 with the extension's own description and parameters, and both later calls ran the extension tool (`toolCommands[].tool: "await"`, `mode: "execute"`, `exitCode: 0`). No other `await` was present to shadow it | `pane-02-tool-list.txt`, `pane-03-await-help.txt`, `armed-details.txt` |
| 2. Tool armed wake on `file-line` | PASS | The call returned at once with `armed: true`. The quoted mention `Next we write "Run complete."` did not wake the session over about 60 s of 2 s polls. After the exact line was appended, exactly one `Await held: …` wake arrived 0.9 s later. The session file holds one `await` custom message for this wait | `pane-04-armed.txt`, `pane-05-held.txt`, `armed-details.txt`, `checkpoint-before.txt`, `checkpoint-after.txt` |
| 3. Tool deadline wake on `git-ref` | PASS | Exactly one wake 16 ms after the 1 min deadline: `Await still waiting: …; deadline 2026-12-20T10:56:33.727Z passed. ref refs/tags/nope-tag: unresolved (git exited with status 1)`. The full scrollback holds one `Await held` and one `Await still waiting` wake box | `pane-07-deadline-wake.txt` |
| 4. CLI exit codes | PASS | Held: exit 0, one JSON line `{"held":true,"outcome":"held",…,"state":{…,"exists":true},…}` in 0.3 s. Missing line with `--deadline 2s --poll 1s`: exit 1, one JSON line `{"held":false,"outcome":"still waiting",…}` after 2.25 s. `--deadline 25h`: exit 2, `{"error":"Duration \"25h\" exceeds the 24h maximum."}` | `cli-runs.txt` |

CLI runs, verbatim (`<S>` stands for the scratch repository path):

```text
$ node .../bin/omp-await.mjs file-line <S>/checkpoint.md "Run complete." --deadline 10s
{"held":true,"outcome":"held","condition":"file-line <S>/checkpoint.md Run complete.","state":{"path":"<S>/checkpoint.md","exists":true},"checkedAt":1797764156604,"deadlineAt":1797764166604}
exit=0
$ node .../bin/omp-await.mjs file-line <S>/checkpoint.md "Never written." --deadline 2s --poll 1s
{"held":false,"outcome":"still waiting","condition":"file-line <S>/checkpoint.md Never written.","state":{"path":"<S>/checkpoint.md","exists":true},"checkedAt":1797764158861,"deadlineAt":1797764158859}
exit=1
$ node .../bin/omp-await.mjs file-line <S>/checkpoint.md "Run complete." --deadline 25h
{"error":"Duration \"25h\" exceeds the 24h maximum."}
exit=2
```

## Deviations

| # | Step | Deviation | Disposition |
| --- | --- | --- | --- |
| D1 | 1 | omp 19.4.0 does not put extension tools in the model's top-level tool inventory. It lists them under "More commands" and the model runs them through `bash` (`await file-line 5m --path …`). Asked for its tools, the model answered that no top-level tool is named `await` and that `await` is a `bash` command. The check therefore rests on the `await --help` output and the two executed calls, not on the model's tool list | Host behaviour; the tool is present once and callable |
| D2 | 2 | The Spec's `armed: true` appears in the tool result details (the session record), not in the pane text. The pane shows `Await armed (…)` with the deadline and poll | Recorded from `armed-details.txt` |
| D3 | prompts 1, 4 | The supervisor's composer twice showed a suggested prompt that the operator did not type: after prompt 1 (`Now list every bash subcommand …`) and after prompt 4 armed (`Await timed out: … still waiting.`, then a further `await` call). Neither was submitted; the composer was cleared before `/exit` | Same prompt-prediction observation as Slice 1 `[INFERENCE]`; no effect on the checks |

## Spend

Model spend from the session transcript: supervisor $0.004.
