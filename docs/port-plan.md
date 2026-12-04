# Port plan: pi `subagents` orchestration → omp

Source: `rescobar1230/pi-automative-subagents` @ `747e11b`, `pi-extension/subagents/` (~22.7k lines TS, ~29k lines tests).
Target: omp 19.0.0 extension API (`@oh-my-pi/pi-coding-agent`), loaded from this repo.

## 1. Principle: port the orchestration core, not the subagent runtime

pi's extension builds two things: a **subagent runtime** (tmux panes, process launch, loadout replay, a status widget, result steering, and sentinel-based exit detection) and the **managed orchestration layer** built on top of it (registry, mandate, stop, handover, verification ledger, milestones). omp already has its own subagent runtime: the `task` tool, async jobs, automatic result delivery, `agent://` messaging, idle parking and revival, Agent Hub, restricted child tool sets, and auto-retry. Reimplementing pi's runtime on omp would give omp two subagent systems.

So the port has two parts:
- **Copy the host-free core nearly verbatim.** These are pure Node modules (`node:fs`, `node:crypto`, `git` via `spawnSync`).
- **Rewrite the host glue** (`index.ts`, `subagent-done.ts`) as a thin omp adapter that maps registry operations onto omp's tools, events and identities.

## 2. Module disposition

| pi module | Lines | Disposition | Notes |
| --- | ---: | --- | --- |
| `coordination.ts` | 6609 | **Port** to `src/core/` | Registry, leases, mandate, stop, workers, events, journal. Swap the `SurfaceIdentity` import from `tmux.ts` for an omp agent identity type. |
| `verification.ts` | 1885 | **Port** as-is | Candidate capture, snapshot artifacts, ledger. Host-free. |
| `projection.ts` | 1894 | **Port** as-is | Status, continuation and milestone views. |
| `context-policy.ts` | 543 | **Port** | Thresholds, hysteresis, dedup persistence. Used for the parent warnings and the 127k managed trigger (§4.4). |
| `session.ts` | 699 | **Partial** | Keep `SubagentLoadout` validation only as far as the registry schema needs it. omp owns transcript revival and tool restriction. |
| `activity.ts` | 586 | **Partial** | Keep the context-telemetry file write and read (the warning fallback, §4.4). Turn and tool activity snapshots become `task:subagent:lifecycle` / `progress` bus events. |
| `assistant-message.ts` | 23 | Port if still referenced | |
| `index.ts` | 8432 | **Rewrite** as `src/omp/extension.ts` | Tool registration and the tool_call fence only. Every spawn, tmux and widget path goes. |
| `subagent-done.ts` | 513 | **Rewrite** into the same extension | One factory gets rebound into every child session; branch on `ctx.agent`. |
| `tmux.ts` | 509 | **Drop** | omp has no panes to retire. |
| `status.ts` | 513 | **Drop** | Agent Hub and the pinned Subagents block replace it. |
| `error-retry.ts` | 214 | **Drop** | omp `auto_retry_*` and the existing omp keep-going port cover it. |
| `tools/safe-bash.ts` | 63 | **Drop** | Use omp tool restriction or the bash-guard extension instead. |
| `plugin/` (claude hooks) | — | **Drop** | Supported only the claude-pane launch path. |

That brings over about 11k lines of core code and drops or rewrites about 11k lines of glue.

## 3. Concept mapping

| pi concept | omp equivalent |
| --- | --- |
| `subagent({agent, task, name, cwd})` | Native `task` tool. Not ported. |
| `subagent_message` (steer or resume) | `write agent://<id>`. Revival is native. Not ported. |
| `subagents_list` | `/agents` and task agent discovery. Not ported. |
| `ask_question` | Child returns `Blocked` with one question; parent replies with `write agent://`. Not ported. |
| Agent frontmatter `subagent_agents`, `tools`, `auto-exit` | omp `spawns`, `tools`; auto-exit is inherent. |
| Session id, session file, runtime id | `ctx.agent {kind,id,name,depth,parentId}`, `ctx.sessionManager` session id and file, and a per-runtime UUID minted at `session_start`. |
| Pane identity (`SurfaceIdentity`) | omp agent id plus session file. Pane retirement becomes "mark retired; no further wakes routed". |
| Watcher exit sentinel | `task:subagent:lifecycle` with `status: completed / failed / aborted` and `sessionFile`, emitted on the parent event bus. |
| Fencing mutating tools | `pi.on("tool_call")` returning `{ block, reason }`. omp rebinds hooks into restricted children, so the owner's own session enforces the fence. |
| Result/question/context events queued to the owner | Lifecycle bus capture into the registry event ledger. Delivery to the current owner uses `pi.sendMessage({deliverAs:"followUp", triggerTurn:true})` in the owner's session. |
| Durable state dir | Unchanged: `<coordinationDir>/implementations/<id>/`. Default root moves to `~/.omp/agent/coordination/`. |

## 4. Gaps that need design, not translation

### 4.1 Worker adoption across owner generations (hard)
In pi, the supervisor watches every worker pane, so a fresh owner can re-attach to workers it didn't spawn. In omp, a worker's completion goes to **the session that spawned it** (worker ids look like `<owner>.<worker>`). A replacement owner is a different session, so it never receives those results.

Options:
- **A. Commit only once workers are quiescent.** `commit` requires zero running workers in the registry (as observed through lifecycle events). Simple, fail-closed, and matches what CONTINUITY.md §3 already tells omp orchestrators to do. Cost: a handover waits for long-running workers.
- **B. Capture lifecycle events and relay them.** The old owner's instance records its workers' lifecycle events into the registry (it is their direct parent, S2), and the new owner's instance drains them as follow-up messages. S3 showed this is feasible: an owner with running workers stays live and doesn't park until they finish. The registry file plus its lock is the shared channel, since module state isn't shared across worker threads.

**Decision (supervisor, 2026-11-20):** A in v1. B is a later slice (#10); S3 removed its main blocker.

### 4.2 Launching the fresh owner (hard)
pi's harness spawned the replacement process itself. An omp extension has no documented API to spawn a subagent. Options:
- **A. Model-mediated launch.** `commit` returns a single-use launch token plus an exact `task` call the supervisor must issue (`agent`, `name`, `task` text that embeds the token). `before_subagent_spawn` checks the spawn matches the committed journal entry and blocks anything else. The fresh owner calls `subagent_adopt({token})` from its first turn. Launch states `pending → sending → sent` map onto "commit recorded → `before_subagent_spawn` observed → adoption acknowledged".
- **B. Programmatic launch** via the SDK's `runStructuredSubagent` through `pi.pi`, if it is exported and usable from inside a live session (spike S4).

**Decision (supervisor, 2026-11-20):** A. It uses only documented surfaces, and `before_subagent_spawn` gives the "a send may have crossed" boundary that pi recorded.

### 4.3 Saved-sandbox replay
pi replayed a loadout snapshot so a replacement couldn't widen tools. In omp the replacement is the same agent definition (`mp-orchestrator`), restricted by omp itself. Keep the registry's loadout record as **evidence**: agent name, resolved model, tool list (taken from `before_subagent_spawn` and lifecycle data). Refuse adoption if the agent name differs. No widening is possible through this port.

### 4.4 Context pressure
omp auto-compacts and has no built-in context warnings, but the extension can build pi's parent-warning channel itself. **Decision (supervisor, 2026-11-20): keep the warnings.**

- **Sampling (child side).** The extension factory is rebound into every subagent session. In a child (`ctx.agent.kind === "sub"`), sample `ctx.getContextUsage()` at `turn_end` / `agent_end` and publish `{childId, parentId, agentName, tokens, contextWindow, model, observedAt}`.
- **Transport (revised by S6).** `pi.events` is per session: a child's emit never reaches its parent. The transport is the atomic per-child telemetry file pi used (`activity.ts` / `context-policy.ts` persistence), written under the parent's session artifacts directory and keyed by child id. The parent reads its direct children's files on `ctx.setInterval`; its lifecycle events tell it which ids to read. This works across worker threads and survives reloads.
- **Delivery (parent side).** The instance whose session id equals `parentId` runs the unchanged `context-policy` thresholds and dedup: specialists warn at 256k and go urgent at 512k; orchestrators and unknown roles at 75% and 90%; rearm below 65%. It injects `pi.sendMessage({customType: "subagent_context_warning", …}, {deliverAs: "aside", triggerTurn: true})`, so a busy parent sees the warning at its next step boundary and an idle parent wakes. Warnings go to the immediate parent only, as in pi.
- **Interaction with compaction.** A warning is useful only if it fires before omp compacts the child. Document that `compaction.threshold*` (or `task.agentCompactionThresholdOverrides[role]`) must sit above the warning threshold, or the child compacts first and the warning carries no lead time.
- **Managed 127k trigger.** Unchanged: the owner's own session samples usage at `turn_end` and, at or above 127,000 tokens (default; `OMP_HANDOVER_THRESHOLD_TOKENS` overrides it, e.g. to force a handover in a rehearsal), records the intent and fences itself (`prepare`). It applies only to owner agents in the `OMP_AUTOMATIC_HANDOVER_AGENTS` allowlist (default `mp-orchestrator`; `mp-manager` never). omp's default compaction trigger (690,000 tokens on 1M-context models) sits far above 127k, so no per-agent compaction override is needed; an override below the default only compacts the owner earlier.

Why not use `write agent://<parent>`? It needs the model to act and requires `write` in the child's tool list. Warnings have to be automatic and must not depend on the child's tools.

### 4.5 Owner exit diagnostics
pi's sentinel, `.exit` sidecar and pane fields have no omp source. Rebuild `owner.exitDiagnostics` from the `task:subagent:lifecycle` status the supervisor receives (`completed`/`failed`/`aborted`), and drop the sentinel-only reasons. `session_shutdown` also fires when an idle agent is parked (S3), so it is not evidence of owner death. The "hard kill is never observed" caveat changes: omp reports `aborted`.

### 4.6 Supervisor identity
"Supervisor" = `ctx.agent.kind === "main"` plus the session id recorded at establishment. A foreign main session (another omp process on the same coordination dir) is rejected by the existing session-identity checks.

## 5. Tool surface in omp

| Tool | Who | Notes |
| --- | --- | --- |
| `subagent_handover` | main session (mutations); exact current owner (`status`, `reconcile`) | Same actions as pi: `establish` (new: replaces `subagent({managed})`), `prepare`, `commit`, `cancel`, `mandate`, `reconcile`, `record`, `status`, `recover`, `stop`. |
| `subagent_ready` | current managed owner only | Same contract. S1: the tool reaches every child, so it rejects any caller other than the current owner (`ctx.agent.id` plus session id). |
| `subagent_adopt` | fresh owner only | New: claims the launch token (§4.2). Same caller check. |

`establish` binds a managed owner to the next `task` spawn of the named agent through `before_subagent_spawn` and the first `session_start` in that child.

## 6. Execution plan: parallel waves

Spike results S1–S6 (phase 0, issue #1) are in `docs/spikes.md`. In short:
- S1: extension tools reach every child, so owner-only tools gate on caller identity. The fence also covers `write xd://<tool>`.
- S2: lifecycle events go to the direct parent only.
- S3: lifecycle delivery crosses worker threads, and `session_shutdown` also fires when an agent is parked.
- S4: `runStructuredSubagent` is not exposed.
- S5: a parent's `tool_call` blocks apply in its children.
- S6: `pi.events` is per session, so context warnings use a file transport.

The remaining work is cut into **slices**: units of work that one subagent can finish in its own worktree without waiting on siblings. Slices run in **waves**. Every slice in a wave depends only on merged work from earlier waves.

### 6.1 Subagent model
Every implementation and review subagent in this port runs **`claude-code/claude-opus-5-5` with `thinking: medium`**. The user-level `mp-*` definitions resolve to `@specialist` (`deepseek/deepseek-flash`) with `thinking: high` or `low`. So wave 0 first adds project-local overrides in `.omp/agents/` for the agents the port uses: `mp-worker`, `mp-debugger`, `mp-spec-reviewer` and `mp-standards-reviewer`. Each copy keeps the same name, tools and body, and sets `model: claude-code/claude-opus-5-5` and `thinking: medium`. Before any slice is dispatched, confirm in `/agents` that the project copies win. The orchestrator stays `mp-orchestrator`, which is already Opus.

### 6.2 Parallel-safety rules
1. **One worktree per slice:** `git worktree add ../omp-port-wt/<slice> -b slice/<slice> main`, then `npm ci` inside it. The slice runs `npm run check` in its worktree before it reports.
2. **File ownership:** each slice creates or edits only the files listed for it in §6.4. Every other file is read-only to it.
3. **Hot files:** these belong to the integrator.
   - `src/core/**` (frozen after wave 0)
   - `src/omp/extension.ts`
   - `src/omp/host.ts`
   - `src/omp/caller.ts`
   - `tests/omp/harness.ts`
   - `tests/core/helpers.ts`
   - `package.json`
   - `tsconfig.json`

   A slice that needs a change in one of them puts the diff and the reason in its report, and the integrator applies it.

   One exception: a slice may append its own one-line registration to `src/omp/actions/index.ts` or `src/omp/hooks/index.ts`. Conflicts there are adjacent-line merges, and the integrator resolves them.
4. **Set up preconditions through the core, not through sibling actions.** A slice's tests build registry state with `src/core` APIs, for example a prepared handover or a running worker, and never call another slice's action. That is what keeps slices within a wave independent.
5. **One test file per slice**, named in §6.4. No slice edits another slice's test file.
6. **Port behavior, not hosting.** pi cases about tmux, panes, sentinels or `.exit` sidecars are deleted, not re-pinned. Each slice lists the cases it deleted in its report.
7. **Merge gate:** the integrator merges a wave's slices in table order, runs `npm run check` after every merge, and opens the next wave only when the merged `main` is green.
8. **Report format:** changed files, `npm run check` output, deleted pi cases, and requested changes to hot files.

### 6.3 Contract landed by wave 0
Later slices code against these, and only the integrator changes them:
- **`src/core/`:**
  - `coordination.ts`, `projection.ts` and `verification.ts`.
  - `session.ts`, trimmed to the `SubagentLoadout` validation that `coordination` imports.
  - `context-policy.ts` and `activity.ts`, trimmed to the telemetry file.
  - `owner-identity.ts`, which exports `OwnerIdentity {agentId, sessionFile, runtimeId}` and replaces the `SurfaceIdentity` import from `tmux.ts`.
- **`src/omp/host.ts`:** the subset of omp's `ExtensionAPI` and `ctx` that the port uses:
  - `registerTool` and `on` for `session_start`, `session_shutdown`, `turn_end`, `agent_end`, `tool_call` and `before_subagent_spawn`;
  - `pi.events` for `task:subagent:lifecycle`;
  - `sendMessage`, `ctx.setInterval`, `ctx.getContextUsage`, `ctx.agent` and `ctx.sessionManager`.
- **`src/omp/extension.ts`:** the factory.
  - It builds a per-session `Runtime` `{identity, coordinationDir, now}`.
  - It registers `subagent_handover`, `subagent_ready` and `subagent_adopt`.
  - It dispatches actions through the `Record<Action, ActionHandler>` table in `src/omp/actions/index.ts`, and hooks through the per-event handler arrays in `src/omp/hooks/index.ts`.
- **`src/omp/caller.ts`:** `classifyCaller(ctx, registry)` returns `"supervisor" | "current-owner" | "fresh-owner" | "other"`. Every gate in the port goes through it (§4.6, S1).
- **`tests/omp/harness.ts`:** a fake host.
  - It runs several sessions (main, owner, workers) over one temp coordination dir.
  - It fires hooks and emits lifecycle events to the direct parent only (S2).
  - It captures `sendMessage` calls.
  - It has a second module instance that stands in for a worker thread (S3, S6).
- **`tests/core/helpers.ts`:** temp dirs, a fake clock, and module isolation (the counterparts of pi's `local-loader`, `module-namespace` and `lifecycle-isolation`).

#### 6.3.1 Known `src/core` changes for later slices
Wave 0 copied the core with only the identity and default-root swap (C0) and trimmed the context modules to what their own ported tests used (P1). The changes below were found by diffing `main` @ `2359f01` against pi @ `747e11b`. Each is applied **by the integrator** in its own commit before the named slice is dispatched. Slices do not edit `src/core`.

| # | Change | File | Needed by | Why |
| --- | --- | --- | --- | --- |
| K1 | Restore `agentEndWaiting()` and `agentEndDone()` on `SubagentActivityRecorder` (pi `activity.ts` 69–70, 472–481), plus their noop entries | `activity.ts` | P2, D3 | P1 kept only `sessionStart`, `turnEnd`, `modelSelect`, `sessionCompact` and `toolExecutionStart`. §4.4 samples at `agent_end` as well as `turn_end`, and pi wrote the `waiting`/`done` phase there (pi `subagent-done.ts` 317–370). Without these, the parent can't tell a parked child from a running one. |
| K2 | Restore `sessionShutdown(reason)` and the `SubagentShutdownReason` type | `activity.ts` | P2, D5 | The telemetry file must record that a child session ended. Parking also fires `session_shutdown` (S3), so the reason has to be stored rather than read as death (§4.5). |
| K3 | Add omp exit sources and reasons. `OWNER_EXIT_SOURCES` gains `"lifecycle"`, and `OWNER_EXIT_REASONS` gains `"lifecycle-completed"`, `"lifecycle-failed"` and `"lifecycle-aborted"`. Keep the pi values readable for old records, but stop producing them. | `coordination.ts` 701–709 and the validator at ~1150 | D5 | Today the reasons are all tmux evidence (`sentinel`, `exit-sidecar-*`, `watcher-error`). §4.5 rebuilds diagnostics from `task:subagent:lifecycle` status. `markOwnerExited` would otherwise reject or mislabel lifecycle evidence. |
| K4 | Make worker host fields optional for omp workers. `surface`, `interactive`, `cli`, `sentinelFile` and `entryCountAtRunStart` become nullable in `WorkerRecord` (~840–862) and `validateWorker`, and the omp lifecycle id goes in `runtimeId` | `coordination.ts` | B2 | `registerWorker` requires the full pi worker shape, pane surface and sentinel file included. omp lifecycle events carry only `{id, agent, sessionFile, status, index}` (S2). Without this, B2 has to invent pane values. |
| K5 | Owner `surface` and `HandoverRecord.paneCleanup`: leave them in place. `paneCleanup` stays optional and unused, and `surface` is written as the omp agent id. | `coordination.ts` | D2 | No change needed for v1. Recorded here so D2 doesn't remove them: old registries and the T3/T1 ported tests read them. Removing them is a separate cleanup after L2. |
| K6 | Optional: restore `formatContextBadge` / `formatContextUsageGauge` | `context-policy.ts` | none planned | P1 dropped them along with the status widget (ctxmon 404–626). Restore them only if `status` output (A1) chooses to show a gauge, which the plan doesn't require. |

K1, K2 and K4 block wave 1 slices (B2, P2), so the integrator applies them on `main` before wave 1 is dispatched. K3 lands before wave 2 (D5). Each change comes with a core test in `tests/core/` written red first. T1–T3 port pi's existing core tests against the copied core, and those must still pass after K1–K4.

### 6.4 Slices
Test sources are pi files under `test/` at `747e11b`, given as line ranges: `coord` = `phase3-coordination.test.mjs`, `hand` = `phase3-handover.test.mjs`, `ctxmon` = `context-monitoring.test.mjs`, `comb` = `phase3-combined.test.mjs`.

```mermaid
graph LR
  C0 --> T1 & T2 & T3 & A1 & A2 & A3 & B1 & B2
  H0 --> A1 & A2 & A3 & B1 & B2 & P2
  P1 --> P2
  A1 & B1 & B2 --> D1 & D2
  A1 & B1 & P2 --> D3
  A2 --> D4
  B2 --> D5
  D1 & D2 & D3 & D4 & D5 & T1 & T2 & T3 & A3 --> X1 & X2 & R1
  X1 & X2 & R1 --> L1 --> L2
```

**Wave 0: foundation (3 in parallel).** Agent overrides (§6.1) land first, from the integrator.

| Slice | Scope | Owns | Ports |
| --- | --- | --- | --- |
| C0 core import | Copy `coordination`, `projection`, `verification` and the trimmed `session`. Swap in `OwnerIdentity`. Move the default root to `~/.omp/agent/coordination/`. Get it to typecheck. | `src/core/{coordination,projection,verification,session,owner-identity}.ts`, `tests/core/helpers.ts`, `tests/core/smoke.test.ts` | `coord` 264–336 (establishment smoke) |
| H0 host contract | `host.ts`, factory, empty action and hook tables, `caller.ts`, fake host harness | `src/omp/{host,extension,caller}.ts`, `src/omp/actions/index.ts`, `src/omp/hooks/index.ts`, `tests/omp/harness.ts`, the `package.json` `omp.extensions` entry (unique entry directory name) | none (harness is exercised from wave 1 on) |
| P1 context core | Trimmed `context-policy` (thresholds, hysteresis, dedup persistence) and `activity` (atomic per-child telemetry file) | `src/core/{context-policy,activity}.ts`, `tests/core/context.test.ts` | `ctxmon` 76–135, 201–404, 1012–1197 (drop "context display" 404–626, which is the status widget) |

**Wave 1: core coverage and first adapter features (9 in parallel).**

| Slice | Scope | Owns | Ports |
| --- | --- | --- | --- |
| T1 registry tests | Establishment, persistence, transitions, authority, owner replacement, pending events, loadout, identity, context intent | `tests/core/registry.test.ts` | `coord` 336–2494 |
| T2 stop tests | Stop intent, fencing, shutdown accounting and its review-stage regressions | `tests/core/stop.test.ts` | `coord` 2494–4146 |
| T3 continuation tests | Continuation view, verification snapshots and ledger, mandate, restart | `tests/core/continuation.test.ts` | `coord` 4146–6132 (drop 6132–6385, pane cleanup) |
| A1 establish and status | `establish` (binds the owner to the next `task` spawn of the named agent and to that child's first `session_start`), `status`, exact-owner read-only status | `src/omp/actions/{establish,status}.ts`, `tests/omp/establish-status.test.ts` | `hand` 104–410, 4679–5154, 6386–6487 |
| A2 stop | `stop`, and shutdown accounting fed by lifecycle events | `src/omp/actions/stop.ts`, `tests/omp/stop.test.ts` | `hand` 3828–4525 |
| A3 mandate, reconcile, record | `mandate`, `reconcile`, and `record` with the candidate-bound verification ledger | `src/omp/actions/{mandate,reconcile,record}.ts`, `tests/omp/mandate-record.test.ts` | `hand` 5154–5534, 6487–7961 |
| B1 fence | `tool_call` fence for the owner and stop states, covering `write xd://<tool>` (S1, S5) | `src/omp/hooks/fence.ts`, `tests/omp/fence.test.ts` | the fence cases inside `hand` 3828–4217 (A2 keeps the stop-action cases) |
| B2 workers and dispatch | Lifecycle to `registerWorker`/`finishWorker` and the event ledger. `before_subagent_spawn` blocks when the mandate or the stop gate refuses. | `src/omp/hooks/{lifecycle,dispatch}.ts`, `tests/omp/workers.test.ts` | `hand` 4525–4679 |
| P2 context adapter | Child sampling at `turn_end`/`agent_end`, the telemetry file under the parent's session artifacts dir, parent polling on `ctx.setInterval`, `subagent_context_warning` delivery (§4.4) | `src/omp/hooks/context.ts`, `tests/omp/context.test.ts` | `ctxmon` 135–201, 626–1012 |

**Wave 2: handover and lifecycle features (5 in parallel).**

| Slice | Scope | Owns | Ports |
| --- | --- | --- | --- |
| D1 prepare, ready, cancel, recover | `prepare`, `subagent_ready`, quiescence (no running owner turn and zero running workers, §4.1 A), `cancel`, `recover`, reload | `src/omp/actions/{prepare,cancel,recover}.ts`, `src/omp/tools/ready.ts`, `tests/omp/prepare.test.ts` | `hand` 410–2654 (prepare, ready, quiescence and cancel cases), 2654–3199 |
| D2 commit and adopt | `commit` with a single-use launch token and the exact `task` call. `before_subagent_spawn` checks the token against the journal. `subagent_adopt`. Mark the old owner retired. | `src/omp/actions/commit.ts`, `src/omp/hooks/launch.ts`, `src/omp/tools/adopt.ts`, `tests/omp/commit-adopt.test.ts` | `hand` 410–2654 (commit and adopt cases), 10170–11026 (only the "mark retired, no further wakes" behavior) |
| D3 127k trigger | The owner samples itself at `turn_end`, and at 127,000 tokens or more it records the intent and calls `prepare` through the core | `src/omp/hooks/managed-trigger.ts`, `tests/omp/managed-trigger.test.ts` | `hand` 3199–3828 |
| D4 restart | Fresh restart authorization (#6) | `src/omp/actions/restart.ts` (or the integrator-approved action it maps to), `tests/omp/restart.test.ts` | `hand` 7961–9359 |
| D5 exit diagnostics and milestones | `owner.exitDiagnostics` from lifecycle `completed`/`failed`/`aborted` (§4.5), milestone and acceptance reporting | `src/omp/hooks/exit-diagnostics.ts`, `tests/omp/exit-milestones.test.ts` | `hand` 9359–10170, 5534–6386 |

D1 and D2 split `hand` 410–2654 by test name. The integrator writes the case-by-case split into both task briefs before dispatching them.

**Wave 3: cross-feature coverage and review (3 in parallel).**

| Slice | Scope | Owns | Ports |
| --- | --- | --- | --- |
| X1 combined A | Combined scenarios 1–7 | `tests/omp/combined-a.test.ts` | `comb` 159–755 |
| X2 combined B | Combined scenarios 8–13 | `tests/omp/combined-b.test.ts` | `comb` 755–end |
| R1 review | Independent read-only spec and standards review of merged `main` against this plan (`mp-spec-reviewer` and `mp-standards-reviewer`) | the report only | none |

Fixes from X1, X2 and R1 go back to the slice that owns the file, as a repair slice.

**Wave 4: serial.**
- **L1 live rehearsal:** in a disposable project with a real `mp-orchestrator`, run establish → dispatch → stop → handover → adopt → accept. Record it in `docs/verification/`.
- **L2 cutover:**
  - Install into `~/.omp/agent/extensions/` or through `extensions:` config.
  - Update `matt-pocock-delegation/{HANDOVER,CONTINUITY}.md` and `agents/mp-orchestrator.md`, which today say these tools don't exist in omp. Port the workflow-procedure checks from `hand` 11026–end into those docs.
  - Note the compaction-threshold requirement (§4.4).
  - Update the README.
  - `mp-orchestrator.md` needs no tool-list change (S1).

**Later (optional): handover with live workers** (§4.1 B, #10). This is its own wave once L2 has shipped.

### 6.5 Issues
Each slice is one `ready-for-agent` issue, and the `Blocked by:` line in each issue mirrors the graph in §6.4. Phase issues #2–#9 are closed as superseded and point to their slices. #10 remains the optional later wave.

| Wave | Slice → issue |
| --- | --- |
| 0 | C0 #11, H0 #12, P1 #13 |
| 1 | T1 #14, T2 #15, T3 #16, A1 #17, A2 #18, A3 #19, B1 #20, B2 #21, P2 #22 |
| 2 | D1 #23, D2 #24, D3 #25, D4 #26, D5 #27 |
| 3 | X1 #28, X2 #29, R1 #30 |
| 4 | L1 #31, L2 #32 |
| Later | #10 |

## 7. Out of scope
tmux layout and panes, status widget, `subagent`/`subagent_message`/`subagents_list`/`ask_question`, error retry, safe_bash, claude pane plugin, pi `--no-extensions` loadout replay.

## 8. Decisions (supervisor, 2026-11-20)
1. Worker adoption across generations: v1 = commit only once workers are quiescent (§4.1 A).
2. Fresh-owner launch: model-mediated token through `before_subagent_spawn` (§4.2 A).
3. Context warnings: kept, through an extension-built parent channel (§4.4).
4. Tracking: one GitHub issue per slice in `rescobar1230/omp-automative-subagents` (§6.5). This replaces one issue per phase.
5. Execution: slices in parallel waves, one worktree per slice, on `claude-code/claude-opus-5-5` with medium thinking (§6).
