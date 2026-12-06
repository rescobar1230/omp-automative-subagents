# L1 managed `/blueprint` rehearsal (issue #43)

> Note: Spec #55 removed the `/blueprint` command, owner requests and run-wide stop exercised below; the dated evidence is unchanged.

Date: 2026-12-04 to 2026-12-05. omp 19.4.0, Linux (WSL2). The Supervisor ran on `claude-code/claude-opus-5-5`. The first Manager ran on `deepseek/deepseek-flash` (before `mp-manager` was pinned to Opus); the Slice 2 Manager ran on `claude-code/claude-opus-5-5`, thinking `high`. Foremen were `mp-orchestrator`, Builders `mp-worker`.

Target: the disposable repository `rescobar1230/bm-l1-scratch` (Spec issue #1, the `tally` Python CLI, 12 stories). The Supervisor was an interactive session in tmux, started as `env OMP_HANDOVER_THRESHOLD_TOKENS=40000 omp --bash-guard-blueprint`, with the extension installed through `~/.omp/agent/config.yml`. It loaded `d64616c` for planning and Slice 1, and `95e38a7` (via `omp --resume`) from the Slice 1 CI re-run onward. The operator's step log, autoconfirm log and Supervisor checkpoints are kept outside this repository, under `~/.omp/agent/coordination/bm-l1-rehearsal/` and `~/.omp/agent/coordination/blueprint-bm-l1-scratch-s{1,2}/`.

Approvals were delegated by the user to the rehearsal operator, who answered each Supervisor ask form.

## Result

All five steps were observed live.

| Step | Observed | Evidence |
| --- | --- | --- |
| 1. `/blueprint` spawns the first Manager | `/blueprint 1` established `blueprint-bm-l1-scratch-plan`, issued the `task` call, and the Manager became generation 1; mandate revision 1 and reconcile followed | step log 23:43Z |
| 2. Approve a two-Slice plan | Slice plan #2 (Slice 1: stories 1–5, 7–10, 12; Slice 2: stories 6, 11) approved through the Supervisor's ask form | step log 23:49Z |
| 3. One relayed message | `blueprint-bm-l1-scratch-s2-u01` (generation 2) filed relay `request-a8f41f17-ccf7-48cd-a13b-249a3db338e3` to `blueprint-bm-l1-scratch-s2-u02` (generation 1, running). The Supervisor delivered it once with `write agent://ForemanS2U02`; the registry records `delivery.state: delivered` | `subagent_handover status`: `relay blueprint-bm-l1-scratch-s2-u01 -> blueprint-bm-l1-scratch-s2-u02: delivered [delivery delivered]` |
| 4. Foreman handover at a lowered threshold | With `OMP_HANDOVER_THRESHOLD_TOKENS=40000`, `blueprint-bm-l1-scratch-s1-u01` handed over automatically four times (generation 1 → 5; checkpoints `h-mx9nzas8`, `h-mx9o0ycw`, `h-mx9oes5p`, `h-mx9okx2s`). Generation 4 triggered at 41,495 tokens | handover notices, registry generations |
| 5. Approve Slice 1, `slice-ready`, Foremen to a draft PR | Blueprint s1 #3 approved; the first Manager's `slice-ready` was delivered; five Unit Foremen and a final-inspection Foreman built Slice 1 to draft PR #11 (tip `a60b953`, 55/55 tests). After CI was unblocked (D5) the PR went ready and was merged as `de120c3` | PR #11, CI run `47460684381` |

Slice 2 also ran to completion: its Manager drafted and self-checked Blueprint #4, which was approved (Decision register C1–C12, M1–M3, Q1–Q2, T1–T3) and filed `slice-ready` `request-290ebbd0-a3ce-427b-bb2d-1d0d9f10eb12`, recorded `delivered`. Three Unit Foremen built it to draft PR #17 (`1898333`, CI green). Final inspection then raised two Blocking questions, #15 (stdout for a readable operand whose name is not valid UTF-8) and #16 (rows for story 6 × story 11 JSON combinations). Both were answered and applied by Amendment Foremen (`amendment-q15`, which added Unit 04 #18, and `amendment-q16`). The tip `8a7c758` passed 103 tests and CI (runs `47476312951`, `47476318104`). PR #17 was merged as `1c6893c`; the Spec is fully built.

### Managers and Foremen with generations

Generations from the registry (`owner.generation`) after the run; every implementation is stopped:

| Implementation | Role | Generation | Execution |
| --- | --- | --- | --- |
| `blueprint-bm-l1-scratch-plan` | first Manager | 1 | stopped |
| `blueprint-bm-l1-scratch-s1-u01` | Foreman | 5 | stopped |
| `blueprint-bm-l1-scratch-s1-u02` | Foreman | 1 | stopped |
| `blueprint-bm-l1-scratch-s1-u03` | Foreman | 2 | stopped |
| `blueprint-bm-l1-scratch-s1-u04` | Foreman | 1 | stopped |
| `blueprint-bm-l1-scratch-s1-u05` | Foreman | 2 | stopped |
| `blueprint-bm-l1-scratch-s1-final-inspection` | Foreman | 2 | stopped |
| `blueprint-bm-l1-scratch-s2-manager` | Slice 2 Manager | 2 | stopped |
| `blueprint-bm-l1-scratch-s2-u01` | Foreman | 2 | stopped |
| `blueprint-bm-l1-scratch-s2-u02` | Foreman | 1 | stopped |
| `blueprint-bm-l1-scratch-s2-u03` | Foreman | 2 | stopped |
| `blueprint-bm-l1-scratch-s2-u04` | Foreman | 2 | stopped |
| `blueprint-bm-l1-scratch-s2-final-inspection` | Foreman | 3 | stopped |
| `blueprint-bm-l1-scratch-s2-amendment-q15` | Amendment Foreman | 3 | stopped |
| `blueprint-bm-l1-scratch-s2-amendment-q16` | Amendment Foreman | 2 | stopped |

`subagent_handover status` from a later omp session is refused for these implementations, because the supervisor session id differs; the Supervisor session was resumed with `--resume` so its own status calls kept working.

## Paths observed live beyond the five steps

- **`recover --mode replace-owner`.** The Slice 2 Manager's generation 1 exited mid-run (D7). The Supervisor ran `subagent_handover recover --mode replace-owner --confirm`, committed it, and issued the returned launch call once; generation 2 adopted (`recover-mx9sqs4b-c731c93c`), reconciled, resumed from the committed draft `8eed10d`, and finished. Earlier rehearsals had not covered `recover` modes.
- **Resume through E5.** `omp --resume <supervisor session>` kept the supervisor session id, so every registered implementation stayed addressable and the run continued from its checkpoint.
- **Blocking question → Amendment.** Answers to #15 and #16 (labelled `answered`) re-ran build on #4; the Supervisor established one Amendment Foreman per answer, merged each, re-ran CI and marked PR #17 ready.

## Deviations

| # | Step | Deviation | Disposition |
| --- | --- | --- | --- |
| D1 | 1 | `/blueprint` preflight always refused: "task.maxRecursionDepth could not be read". omp resolves the virtual module `@oh-my-pi/pi-coding-agent/config/registry` only for a literal import specifier | **Adapter defect.** Fixed in `d64616c` (literal import; type in `src/omp/omp-settings-registry.d.ts`). Fake-host tests inject the reader, so they could not catch it |
| D2 | 1 | `/blueprint rescobar1230/bm-l1-scratch#1` refused: `gh issue view` rejects `owner/repo#N`. `/blueprint 1` works | **Fixed** after the run: `/blueprint` passes `owner/repo#N` to `gh issue view` as `N -R owner/repo` |
| D3 | 2+ | The Supervisor's piped or compound commands (`… \| head`, `cd … && git … && git push`) raise bash-guard confirmation prompts even with `--bash-guard-blueprint`, which exempts only all-`git` segments. Unattended, the run stalls at each prompt | **Fixed** after the run in `pi-agent-policies`: blueprint mode also exempts `git`/`gh` pipelines through read-only filters (`cat`, `cd`, `cut`, `grep`, `head`, `jq`, `tail`, …) with `2>&1` or `> /dev/null`; writes, substitutions, multi-line commands and high-risk git (also behind global options or a pipe) still prompt. During the run the operator answered prompts with an autoconfirm watcher, logged in `autoconfirm.log` |
| D4 | 4 | Foreman generation 5 of `s1-u01` stayed fenced: it built reconcile calls the fence does not recognise (piped, chained, missing `implementation`, CLI flags). The Supervisor's first Foreman brief template carried a bad form too | **Adapter and policy fix.** `95e38a7`: the fence refusal, restart message and `mandate` result quote the exact runnable reconcile command (`reconcileCommand` in `src/core/coordination.ts`). `pi-agent-policies` `28f18db`: extension tools are bare bash tool commands |
| D5 | 5 | All Actions runs on the private repository failed with 0 steps (no runner); the token got 403 on billing | **Environment.** User decision: the repository was made public; CI run `47460684381` passed |
| D6 | resume | Each `omp --resume` of the Supervisor replays earlier automatic-handover "complete" notices; the Supervisor re-checked status each time and nothing changed | **Fixed** after the run: the supervisor poll announces only handovers adopted after its process started |
| D7 | Slice 2 | The Slice 2 Manager died with `ENOSPC`: `/tmp` is a 4.9 GB tmpfs, and scaffold and worktree copies under `mktemp -d` filled it. The user wiped `/tmp`, which ended the Supervisor (SIGTERM) and removed the Slice 1 integration worktree | Recovered with `replace-owner` (above). Operator rule for the rest of the run: scaffolds, dry runs and worktrees under `~/projects/bm-l1-scratch-wt/`, never `/tmp`, and `TMPDIR` there for pytest. **Fixed** after the run: PROTOCOL §16 puts every `mktemp -d` under `<repo>/../.worktrees/<slug>/scratch` and sets `TMPDIR` there |
| — | 3 | Decision Q1 made the Slice 2 Units strictly sequential, and a relay to a stopped target is surfaced as "Target unavailable" without a write address (`hooks/requests.ts`). The relay was therefore filed by the finished U01 Foreman, still running, to the live U02 Foreman | By design: relays reach only running targets |

Observations:

- A 40,000-token threshold makes Foremen hand over very often: `s1-u01` handed over three times before any build work, and final inspection handed over while both reviewers ran. Useful for a rehearsal; too noisy for real runs.
- A worker result that arrives after `subagent_ready` is missing from the checkpoint (open since part 2; Slice 1 retro finding 4).
- The Slice 1 retro (22 findings) is on #3 and the Slice 2 retro on #4; their pipeline findings feed the policy repository.

## Not covered live

- `recover` modes other than `replace-owner`.
- A Manager-to-Manager relay: only one Manager is live at a time in a two-Slice run.
