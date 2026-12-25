# omp-automative-subagents

omp port of the managed-orchestration extension from [`rescobar1230/pi-automative-subagents`](https://github.com/rescobar1230/pi-automative-subagents) (`pi-extension/subagents`). It gives an omp main session (the **supervisor**) durable control over one long-running orchestrator subagent (the **owner**) and that owner's workers:

- a mandate the owner must reconcile before it may dispatch;
- a durable stop that fences the owner's tools and accounts for every worker;
- an explicit restart against a renewed mandate;
- a handover from a tired owner to a fresh one (prepare → ready → commit → adopt), which also fires automatically when an allowlisted owner's context reaches 127,000 tokens (by default);
- a succession from a tired supervisor to a fresh main session, which keeps supervisor authority over the same implementations and hands each running owner to a fresh generation;
- candidate-bound check, review and acceptance evidence;
- context-pressure warnings from each subagent to its direct parent.

State lives in a file registry under `~/.omp/agent/coordination/implementations/<id>/`, so it survives reloads and restarts. Under `omp --profile <name>` (or `OMP_PROFILE`), `~/.omp/agent` is the profile's agent dir, taken from `PI_CODING_AGENT_DIR`, and a tmux succession relaunch forwards the profile. Supervisor authority lives separately in a succession record under `~/.omp/agent/coordination/successions/<chain>/record.json`. The design and every difference from pi are in [`docs/port-plan.md`](docs/port-plan.md). The live rehearsal against real omp is recorded in [`docs/verification/`](docs/verification/).

## Install

Add the repository directory to `extensions:` in `~/.omp/agent/config.yml`, then restart omp. Extensions load at startup.

```yaml
extensions:
  - /home/rigo/projects/omp-automative-subagents
```

For a single run, use `omp -e /home/rigo/projects/omp-automative-subagents` instead.

Load the extension once per process: either from `extensions:` in `config.yml` or with `-e`, never both, because the successor pane loads the configured extensions itself.

omp's default compaction trigger sits far above the default 127,000-token handover threshold (690,000 tokens on 1M-context models), so the managed handover fires first without any per-agent compaction override. Leave `task.agentCompactionThresholdOverrides` unset for the owner agent: an override below the default only makes omp compact the owner earlier.

Automatic handover applies only to the owner agents named in `OMP_AUTOMATIC_HANDOVER_AGENTS` (comma-separated). Unset means `mp-orchestrator`, `mp-ticket-opus` and `mp-ticket-sonnet`; empty turns it off for every agent.

A managed owner whose durable lease names `mp-ticket-opus` or `mp-ticket-sonnet` is a ticket owner. Every request that asks a ticket owner for a checkpoint — the automatic trigger, manual `prepare`, and the supervisor succession follow-up — lists the six `##` headings of its brief in order: `Done`, `In progress`, `Failed attempts and why`, `Decisions`, `Open review findings` and `Next step`. A section with nothing to report holds `None.`, never left empty, and uncommitted worktree changes go under `In progress`. The owner writes the brief itself; no scribe is used. `mp-orchestrator` and every other owner keep today's free-form checkpoint request.

`OMP_HANDOVER_THRESHOLD_TOKENS` (a positive integer) lowers or raises the 127,000-token trigger, for example to force a handover in a rehearsal. Unset or invalid keeps 127,000.

## Supervisor succession

When the supervisor's own context fills, it can hand authority to a fresh main session and keep supervising the same implementations from there. The extension arms a succession automatically at the threshold, or on demand with `/succession`.

`OMP_SUCCESSION_THRESHOLD_TOKENS` (a positive decimal integer of current context tokens) sets the automatic trigger. Unset, or anything that is not a positive decimal integer (`0`, `-3`, `1e5`, `abc` included), keeps the 168,000-token default. Set but empty or whitespace only turns succession off, so a user can opt out without a code change.

A main session that supervises no implementation arms succession only when it is started with `OMP_SUCCESSION_PLAIN=1`; the exact value `1` opts in, and any other value, or unset, keeps the refusal for a session that supervises nothing. A **plain session** arms at the threshold or on `/succession` exactly as a supervisor does, and its attempt records `form: "plain"`. Its succession brief uses the Checkpoint-note headings instead of the five managed sections, so install the succession scribe that ships with this version: without it every plain brief fails the check. A plain session started with `--no-session` is refused at arming, with one warning per session naming the missing session file, because its scribe could neither read the transcript nor bind. A session whose term a claim has moved never arms again and logs nothing; `/succession` there says the session was superseded and names the chain. An opt-in session that supervises an implementation takes the managed path unchanged.

`/succession` arms succession now. A main session only; subagents have no command surface. It ignores the context threshold and the off switch, so a rehearsal or a re-arm after a failure needs no environment change. It still only arms: the successor starts at the next quiet point, when the supervisor's turn has ended and no owner handover, unsettled stop (`stop_requested`, or a delivery still sending), running worker, or unspawned establishment is in flight. A `stopped` implementation does not block it, even when its stop message was never delivered. Arming also sends the supervisor one steer: dispatch nothing new, let running work finish, and end the turn. It starts no turn, is sent once per attempt, and is not resent after a reload. While armed, new dispatch is refused: `establish`, `mandate`, `restart` and a new `task` fail naming the chain, while `stop`, `prepare`, `cancel`, `status`, `reconcile`, `record`, `commit`, `recover` and `write agent://` stay open. While armed and waiting, warning- and error-severity waiting reasons also reach the supervisor model as one follow-up each, except the supervisor's own unended turn: a follow-up would start the very turn the quiet point waits for, so that reason stays in the notices only. If the turn is still streaming 30 minutes after arming, the extension aborts it once and shows one error notice naming the chain, the minutes armed, and the conditions still blocking. Running workers keep running. A refusal arms nothing and sends one notice: this session supervises no implementation (set `OMP_SUCCESSION_PLAIN=1` to arm a plain session), the session has no persisted session file, an attempt is already in progress, the session was superseded by a claim, the succession scribe is missing, or arming failed (for example, a claimed succession still owes commits, or a succession record write failed).

Install the succession scribe once by copying `agents/succession-scribe.md` from this repository to `~/.omp/agent/agents/`. Without it, `/succession` refuses and names the missing path; the threshold path sends one error notice per session instead of arming.

Succession requires tmux and has no fallback. The launch needs `$TMUX` and `$TMUX_PANE` and fails before any token exists when either is missing. The old supervisor splits its own pane with `tmux split-window`, in the same working directory, forwards every `OMP_*` variable and the CLI extension paths (`-e`), and starts a fresh `omp` whose first prompt carries the single-use succession token. The fresh session claims it with `subagent_claim_succession`. The token is accepted once, within 120 seconds of the split, and only its digest is stored. Because the fresh pane is a new omp process and `--no-extensions` is not forwarded, it loads extensions from the config omp loads there: the user and project config, plus any overlay files named by `PI_CONFIG_FILES` (a platform path-list of `config.yml`-style overlays loaded for that process).

After the claim, the old supervisor kills its own pane, and its session keeps no authority: its tools refuse every implementation mutation. The succession brief is written by the scribe at `successions/<chain>/<term>/brief.md`; the succession record is `successions/<chain>/record.json`.

Succession does not retry or resume by itself. If the fresh process crashes after the claim, run `omp --resume <new supervisor session>` with the session id prefix or the session file. That session id keeps its authority, and `successions/<chain>/record.json` names it in `current.sessionId` and `current.sessionFile`.

The claim lists every handover the fresh supervisor owes a commit. It commits each one with `subagent_handover action=commit` and issues the returned task call, where the fresh owner adopts. Succession never stops an owner. The glossary defines the roles and terms used here: succession, term, supervisor chain, plain session, succession brief, succession token and succession scribe.

## Tools

omp exposes extension tools as bash tool commands: call each one as a single bare bash command, `subagent_handover -j '<json>'`. A chained, piped or redirected command is treated as plain `bash` and fenced as such.

| Tool | Caller | Purpose |
| --- | --- | --- |
| `subagent_handover` | supervisor (owner: `status` and `reconcile` only) | `action` is one of `establish`, `status`, `mandate`, `reconcile`, `record`, `stop`, `restart`, `prepare`, `commit`, `cancel` or `recover`. Every action takes exactly one `implementation`. |
| `subagent_ready` | current owner, during a prepared handover | writes the generation-tied checkpoint and acknowledges readiness |
| `subagent_adopt` | fresh owner, first call | claims the single-use launch token from its task text and adopts the handover |
| `subagent_claim_succession` | fresh main session, first call | claims the single-use succession token from its first prompt and becomes the supervisor |
| `await` | any session | waits on one durable condition with a required deadline (24 h max) and wakes the session once. |

omp has no API to spawn or message an agent from an extension. Wherever pi sent something itself, these actions return the exact `task` call or `write agent://<id>` message for the supervisor to issue. The extension observes those calls and records their outcome.

## Liveness

The supervisor polls every implementation whose execution state is `running` each tick and assigns each covered owner and worker one **liveness class** from its side effects, never from what it reports. An owner is covered when its lease is `active` or `exited`; a worker is covered when its status is `running` or its current run ended with an `aborted` or `failed` result:

- `progressing`: a side effect happened since the agent started, and the last one is within its stuck-after.
- `quiet`: the agent is within its stuck-after with no side effect yet since start, or an in-flight tool is within its budget or has an unbounded budget.
- `stuck`: no side effect for longer than its stuck-after, or an in-flight tool passed its expected-duration budget.
- `waiting`: an open question for the agent, activity phase `waiting`, or tool `ask` in flight.
- `dead`: the lifecycle ended without a terminal result; for an owner, exited or a runtime error while execution is running, and for a worker, its current run ended with an `aborted` or `failed` result.

A **side effect** is an observable change the agent caused, as opposed to what it reports. Activity updates count when the event is one of `session_start`, `turn_start`, `turn_end`, `before_provider_request`, `after_provider_response`, `tool_execution_start`, `tool_call`, `tool_result`, `tool_execution_end`, `agent_start` or `agent_end`; streaming `message_update` and other non-progress events never count. A tool call starting or ending counts, as does a commit (the mtime of `HEAD` or its branch ref) or a modified or untracked worktree file (the latest mtime among up to 2,000 paths from `git ls-files -m -o --exclude-standard`; staged-only changes are not seen), a registry record, or the agent's start.

The **stuck-after** is 15 minutes (900,000 ms) for an owner and 10 minutes (600,000 ms) for a worker by default. Quiet gaps between an agent's consecutive side effects are appended to `<coordinationDir>/liveness/<kind>.jsonl` when the agent ends. A kind with at least 10 recorded gaps calibrates its stuck-after to `max(default, nearest-rank p95 × 2)` of those gaps.

`OMP_LIVENESS_STUCK_AFTER_MS` (a positive integer of milliseconds) replaces the stuck-after of every kind and calibration, for example to force a notice in a rehearsal; `status` shows its source as `override`. Unset or invalid keeps the role default or calibrated value.

`OMP_LIVENESS_TOOL_BUDGETS` (comma-separated `name=ms` or `name=unbounded` entries, for example `bash=600000,task=unbounded`) merges over the defaults `bash=600000,task=unbounded,wait=unbounded`. Malformed entries are ignored. `dead` and `waiting` take precedence over the tool budget. Otherwise an in-flight tool past its budget makes the agent `stuck`; an unbounded tool stays `quiet`; a tool with no entry uses the agent's stuck-after.

When an agent's class changes into `stuck` or `dead`, the supervisor gets one notice per change as a steer message naming `subagent_handover -j '{"action":"status","implementation":"<id>"}'` and `subagent_handover -j '{"action":"recover","implementation":"<id>"}'`. A `stuck` agent that later becomes `dead` gets a second notice. A `dead` owner whose death comes from a recorded runtime error gets the runtime-error notice only; the liveness check sends no second notice and `status` still shows `dead`. To restart a stuck owner, run `stop`, renew the mandate (`mandate`), then `restart`. Nothing is stopped, restarted or replaced automatically.

`subagent_handover` `action=establish` takes an optional absolute `worktree` parameter for the worktree the owner and its workers use; the liveness check reads its commits and file changes. The check reads the worktree from `state.worktree`, then the latest verification record's candidate worktree, then `owner.loadout.cwd`.

`status` renders one `Liveness:` block after the owner/handover lines, with one line per covered owner and worker (the same coverage as the poller above): class, last side effect source and age, stuck-after and its source (`default`, `calibrated n=<n>` or `override`), and any in-flight tool with its age and budget. With no covered owner or worker it prints `Liveness: no running owner or worker.` Succession snapshots rendered by `implementationStatusText` include the same block. `status` stays read-only: it writes no registry record and appends no quiet gaps.

## Await

`omp-await` waits on one durable condition with a required deadline and wakes the caller once. It reads durable state only, never screen text. The extension's `await` tool uses the same core.

```sh
omp-await <condition> <args...> --deadline <dur> [--poll <dur>]
```

The condition positionals come first and take exactly the arguments shown below; only `--deadline <dur>` and `--poll <dur>` may follow, in either order. An expected line may begin with `--` because positionals are read before flags. The launcher is `bin/omp-await.mjs`; `package.json` exposes it as the `omp-await` bin. The coordination dir is `coordination/` in the agent dir: `PI_CODING_AGENT_DIR` when set, else `~/.omp/agent` from `HOME`.

Conditions:

- `milestone <impl> <name>`: `<name>` is `authorized`, `in-progress`, `candidate`, `checks`, `reviewed`, `integrated` or `accepted`. Holds when the derived milestone is established.
- `owner-state <impl> <state>`: `<state>` is `active`, `retiring`, `pending_adoption`, `paused`, `exited` or `none`. Holds when the current owner status (or `none` without an owner) equals it.
- `execution <impl> <state>`: `<state>` is `running`, `stop_requested` or `stopped`. Holds when the execution state equals it.
- `git-ref <repo> <ref>`: holds when local `git -C <repo> rev-parse --verify --quiet --symbolic-full-name --end-of-options <ref>` exits 0 and prints a non-empty `refs/...` name. A bare sha prints no name, so it never holds. Nothing fetches.
- `file-line <path> <exact line>`: holds when one line of the file, after trimming trailing whitespace (including `\r`), equals the expected line with trailing whitespace trimmed. Leading whitespace counts and a substring never matches. An empty or whitespace-only expected line is a usage error. For example, a file holding `echo "Run complete."` does not match `Run complete.`; a line `Run complete.` does.

`<repo>` and `<path>` resolve against the caller's working directory and the stored condition holds an absolute path.

Durations are `<n>s`, `<n>m` or `<n>h` with a positive decimal integer `<n>`. `--deadline` is required and caps at 24h (`24h` and `1440m` pass; `25h` and `1441m` fail). `--poll` defaults to 10s and must be at least 1s and no longer than the deadline.

A wait refuses conditions that refer to the caller: `file-line` cannot name the caller's own session file or a path inside its artifacts directory (the session file without `.jsonl`), including through a symlink; `milestone`, `owner-state` and `execution` cannot name an implementation whose current owner or a running worker is the caller. For the CLI, the caller's session file comes from `PI_SESSION_FILE` when non-empty; with none set, no session-based refusal applies. The `await` tool uses the calling session's own session file. If a `file-line` path cannot be canonicalized for a reason other than `ENOENT` or `ENOTDIR` (for example `ELOOP` or `EACCES`), the wait is a usage error naming the path and the error code.

Exit codes: `0` when held, `1` when the deadline passes with the condition still false, and `2` for a usage error or refusal. Stdout is always exactly one JSON line, except when the process is killed: the result `{"held":true,"outcome":"held","condition":"...","state":{...},"checkedAt":<ms>,"deadlineAt":<ms>}` on exit `0`, the same shape with `"held":false,"outcome":"still waiting"` and the current state on exit `1`, or `{"error":"<message>"}` on exit `2`.

The extension's `await` tool exposes the same conditions to any session. Parameters: `condition` (`milestone`, `owner-state`, `execution`, `git-ref` or `file-line`); the condition's own parameters (`implementation` with `milestone` or `state`; `repo` and `ref`; `path` and `line`); `deadline` (required duration, max `24h`); and optional `poll` (duration, default `10s`). The tool validates the condition and deadline, refuses a self-referential condition, and returns immediately. A condition already holding returns the held result in the tool result with no follow-up; otherwise the call returns with `armed: true` and one timer in the caller's session wakes the session exactly once: with `Await held: <condition>.` and the current state when the condition holds, or with `Await still waiting: <condition>; deadline <ISO> passed.` and the current state when the deadline has passed and the condition is still false. Waits live in module memory only and do not survive a reload, a shutdown or a process exit; the arm text says to call `await` again after a reload.

Blueprint completion marker: a Blueprint run writes one exact line `Run complete.` into its coordination file, and a watcher awaits it with:

```sh
omp-await file-line <coordination dir>/checkpoint.md "Run complete." --deadline <dur>
```

The same marker through the tool (any session):

```json
{"condition":"file-line","path":"<coordination dir>/checkpoint.md","line":"Run complete.","deadline":"30m"}
```

The marker's writer is a pi-agent-policies follow-up; this repository provides the `await` core, CLI, tool and documentation.

## Lifecycle

```mermaid
sequenceDiagram
  participant S as Supervisor (term 1)
  participant O as Owner gen 1
  participant Sc as Succession scribe
  participant P as tmux pane
  participant T as Supervisor (term 2)
  participant N as Owner gen 2
  participant N3 as Owner gen 3
  S->>S: establish → returns task call
  S->>O: task (mp-orchestrator)
  S->>S: mandate
  O->>O: status, reconcile, dispatch workers
  S->>S: stop → returns message
  S->>O: write agent:// (stop); fence blocks O
  S->>S: mandate rev 2, restart
  S->>S: prepare → returns message
  S->>O: write agent:// (checkpoint)
  O->>S: subagent_ready
  S->>S: commit → returns task call with token
  S->>N: task (mp-orchestrator)
  N->>N: subagent_adopt, status, reconcile
  S->>S: record check / acceptance
  S->>S: armed (/succession or threshold)
  S->>S: quiet point: turn ended, no handover, unsettled stop, worker or reservation in flight
  S->>S: prepare per running owner
  S->>N: write agent:// (checkpoint request, per owner)
  N->>S: subagent_ready (per owner)
  S->>Sc: task (succession brief)
  Sc->>S: brief.md (five managed sections, or the plain Checkpoint-note headings)
  S->>P: tmux split-window (fresh omp; token in its first prompt)
  P->>T: omp session_start
  T->>T: subagent_claim_succession
  S->>S: old pane killed after the claim
  T->>T: commit each owed handover
  T->>N3: task (fresh owner)
  N3->>T: subagent_adopt, status, reconcile
```

Rules that differ from pi, because omp behaves differently:

- **Owner exit** is recorded only from a lifecycle `failed` or `aborted` event. `completed` ends one run; the agent parks and revives on `write agent://`.
- **Commit** needs zero running workers. Live workers are not carried across a handover.
- **Worker results** are delivered by omp itself; the extension marks them delivered in the registry.
- **Retried launches** are never resent: `recover retry-commit` and `retry-adoption` are refused.

## Development

Requires Node 22. Tests load TypeScript through the project-local `tsx` loader.

```sh
npm ci
npm run check   # tsc typecheck + node --test
```

Tests drive the extension through a fake omp host (`tests/omp/harness.ts`) and core `node:test` suites (`tests/core/`). CI (`.github/workflows/ci.yml`) runs the same check on every push to `main` and every pull request.
