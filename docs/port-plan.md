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
- **B. Capture lifecycle events and relay them.** Module state is shared across sessions in one process, so the extension instance bound to the old owner records worker lifecycle events into the registry, and the instance bound to the new owner drains them as follow-up messages. Preserves pi semantics, but depends on the retired owner's session staying live until its children finish (it may be parked after `task.agentIdleTtlMs`), and on everything sharing one process (worker threads re-import extensions; the registry is file-backed, so this works as long as every instance uses the same lock discipline).

**Decision (supervisor, 2026-11-20):** A in v1. B stays a later slice once spike S3 proves the bus behaves across parking and worker threads.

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
- **Transport.** Primary: `pi.events`, the one `EventBus` shared by all extension instances in the process. Fallback, and also what lets warnings survive a reload: the same atomic per-child telemetry file pi used (`activity.ts` / `context-policy.ts` persistence), read by the parent on `ctx.setInterval`. Spike S6 decides whether the bus alone reaches children hosted on worker threads.
- **Delivery (parent side).** The instance whose session id equals `parentId` runs the unchanged `context-policy` thresholds and dedup: specialists warn at 256k and go urgent at 512k; orchestrators and unknown roles at 75% and 90%; rearm below 65%. It injects `pi.sendMessage({customType: "subagent_context_warning", …}, {deliverAs: "aside", triggerTurn: true})`, so a busy parent sees the warning at its next step boundary and an idle parent wakes. Warnings go to the immediate parent only, as in pi.
- **Interaction with compaction.** A warning is useful only if it fires before omp compacts the child. Document that `compaction.threshold*` (or `task.agentCompactionThresholdOverrides[role]`) must sit above the warning threshold, or the child compacts first and the warning carries no lead time.
- **Managed 127k trigger.** Unchanged: the owner's own session samples usage at `turn_end` and, at or above 127,000 tokens, records the intent and fences itself (`prepare`). Set `task.agentCompactionThresholdOverrides["mp-orchestrator"]` above 127k.

Why not use `write agent://<parent>`? It needs the model to act and requires `write` in the child's tool list. Warnings have to be automatic and must not depend on the child's tools.

### 4.5 Owner exit diagnostics
pi's sentinel, `.exit` sidecar and pane fields have no omp source. Rebuild `owner.exitDiagnostics` from `lifecycle.status` and `session_shutdown`, and drop the sentinel-only reasons. The "hard kill is never observed" caveat changes: omp reports `aborted`.

### 4.6 Supervisor identity
"Supervisor" = `ctx.agent.kind === "main"` plus the session id recorded at establishment. A foreign main session (another omp process on the same coordination dir) is rejected by the existing session-identity checks.

## 5. Tool surface in omp

| Tool | Who | Notes |
| --- | --- | --- |
| `subagent_handover` | main session (mutations); exact current owner (`status`, `reconcile`) | Same actions as pi: `establish` (new: replaces `subagent({managed})`), `prepare`, `commit`, `cancel`, `mandate`, `reconcile`, `record`, `status`, `recover`, `stop`. |
| `subagent_ready` | current managed owner only | Same contract. |
| `subagent_adopt` | fresh owner only | New: claims the launch token (§4.2). |

`establish` binds a managed owner to the next `task` spawn of the named agent through `before_subagent_spawn` and the first `session_start` in that child.

## 6. Phases (vertical TDD slices)

0. **Spikes** (throwaway, results recorded in `docs/spikes.md`):
   - S1: does an extension tool named in a restricted child's frontmatter `tools:` get admitted? ("Extension tools cannot widen the restricted tool set.") If not, document the required agent definition change.
   - S2: does `pi.events` receive `task:subagent:lifecycle` for grandchildren, and does it carry `sessionFile` and the parent agent id?
   - S3: what happens to those events after the old owner is parked, and for worker-thread-hosted children?
   - S4: is `runStructuredSubagent` reachable through `pi.pi`?
   - S5: does a `tool_call` block from a parent-loaded extension apply inside a restricted child?
   - S6: does a `pi.events` emit from a child (including one hosted on a worker thread) reach the parent's extension instance? Does `ctx.getContextUsage()` return token and window values in a subagent?
1. **Core import.** Copy `coordination`, `projection`, `verification` and the trimmed `context-policy` into `src/core/`. Replace the tmux identity with `OwnerIdentity {agentId, sessionFile, runtimeId}`. Port `phase3-coordination.test.mjs` (217 cases, core-level) to `tests/core/*.test.ts`. Gate: `npm run check` green.
2. **Adapter skeleton.** `src/omp/extension.ts` plus a `package.json` `omp.extensions` entry (unique entry directory name, per the keep-going PORTING note). `establish`, `status`, `stop`, `mandate`, `reconcile`, `record`. Test against a fake `ExtensionAPI`/`ctx` harness (the counterpart of pi's `phase3-harness.mjs`).
3. **Fence and worker inventory.** `tool_call` fence for owner and stop states; lifecycle bus to `registerWorker`/`finishWorker` and the event ledger; dispatch gating through `before_subagent_spawn` (`block` when the mandate or stop gate refuses).
4. **Handover v1.** `prepare`, `subagent_ready`, quiescence (no running owner turn, zero running workers), `commit` with launch token, `subagent_adopt`, `cancel`, `recover`. Port the relevant cases from `phase3-handover.test.mjs` (245 cases; many are pane- or tmux-specific and get deleted, not re-pinned).
5. **Context monitoring** (§4.4): child sampling, bus plus file transport, parent-side warning delivery, and the automatic 127k managed trigger. Port `context-monitoring.test.mjs`.
6. **Exit diagnostics and milestones polish** (§4.5). Port `phase3-combined` cross-feature cases.
7. **Live rehearsal** in a disposable project with a real `mp-orchestrator`: establish → dispatch → stop → handover → adopt → accept. Record it in `docs/verification/`.
8. **Cutover.** Install into `~/.omp/agent/extensions/` (or `extensions:` config). Update `matt-pocock-delegation/{HANDOVER,CONTINUITY}.md` and `agents/mp-orchestrator.md`, which currently say these tools don't exist in omp. Update the README.
9. **Optional:** handover with live workers (§4.1 B).

## 7. Out of scope
tmux layout and panes, status widget, `subagent`/`subagent_message`/`subagents_list`/`ask_question`, error retry, safe_bash, claude pane plugin, pi `--no-extensions` loadout replay.

## 8. Decisions (supervisor, 2026-11-20)
1. Worker adoption across generations: v1 = commit only once workers are quiescent (§4.1 A).
2. Fresh-owner launch: model-mediated token through `before_subagent_spawn` (§4.2 A).
3. Context warnings: kept, through an extension-built parent channel (§4.4).
4. Tracking: one GitHub issue per phase in `rescobar1230/omp-automative-subagents`.
