# omp-automative-subagents

omp port of the managed-orchestration extension from [`rescobar1230/pi-automative-subagents`](https://github.com/rescobar1230/pi-automative-subagents) (`pi-extension/subagents`). It gives an omp main session (the **supervisor**) durable control over one long-running orchestrator subagent (the **owner**) and that owner's workers:

- a mandate the owner must reconcile before it may dispatch;
- a durable stop that fences the owner's tools and accounts for every worker;
- an explicit restart against a renewed mandate;
- a handover from a tired owner to a fresh one (prepare → ready → commit → adopt), which also fires automatically when an allowlisted owner's context reaches 127,000 tokens (by default);
- candidate-bound check, review and acceptance evidence;
- context-pressure warnings from each subagent to its direct parent;
- owner-to-supervisor `request`s (`relay` between Managers, `slice-ready`) and a run-wide `stop` for a Blueprint run;
- the `/blueprint <spec> [ref: <owner>/<repo>]` command, which starts a managed Blueprint run or resumes one that already has registered implementations. `<spec>` is a file path, an issue number, `<owner>/<repo>#<number>`, or an issue URL.

State lives in a file registry under `~/.omp/agent/coordination/implementations/<id>/`, so it survives reloads and restarts. The design and every difference from pi are in [`docs/port-plan.md`](docs/port-plan.md). The live rehearsal against real omp is recorded in [`docs/verification/`](docs/verification/).

## Install

Add the repository directory to `extensions:` in `~/.omp/agent/config.yml`, then restart omp. Extensions load at startup.

```yaml
extensions:
  - /home/rigo/projects/omp-automative-subagents
```

For a single run, use `omp -e /home/rigo/projects/omp-automative-subagents` instead.

omp's default compaction trigger sits far above the default 127,000-token handover threshold (690,000 tokens on 1M-context models), so the managed handover fires first without any per-agent compaction override. Leave `task.agentCompactionThresholdOverrides` unset for the owner agent: an override below the default only makes omp compact the owner earlier.

Automatic handover applies only to the owner agents named in `OMP_AUTOMATIC_HANDOVER_AGENTS` (comma-separated). Unset means `mp-orchestrator`; empty turns it off for every agent. `mp-manager` never gets it, even if listed.

`OMP_HANDOVER_THRESHOLD_TOKENS` (a positive integer) lowers or raises the 127,000-token trigger, for example to force a handover in a rehearsal. Unset or invalid keeps 127,000.

`/blueprint` needs `task.maxRecursionDepth` of at least 2 and a `GH_TOKEN` that `gh api user` accepts.

## Tools

omp exposes extension tools as bash tool commands: call each one as a single bare bash command, `subagent_handover -j '<json>'`. A chained, piped or redirected command is treated as plain `bash` and fenced as such.

| Tool | Caller | Purpose |
| --- | --- | --- |
| `subagent_handover` | supervisor (owner: `status`, `reconcile` and `request` only) | `action` is one of `establish`, `status`, `mandate`, `reconcile`, `record`, `stop`, `restart`, `prepare`, `commit`, `cancel`, `recover` or `request`. Every action takes `implementation`, except `stop` with `run` (stops every implementation of one Blueprint run). |
| `subagent_ready` | current owner, during a prepared handover | writes the generation-tied checkpoint and acknowledges readiness |
| `subagent_adopt` | fresh owner, first call | claims the single-use launch token from its task text and adopts the handover |

omp has no API to spawn or message an agent from an extension. Wherever pi sent something itself, these actions return the exact `task` call or `write agent://<id>` message for the supervisor to issue. The extension observes those calls and records their outcome.

## Lifecycle

```mermaid
sequenceDiagram
  participant S as Supervisor (main)
  participant O as Owner gen 1
  participant N as Owner gen 2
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
