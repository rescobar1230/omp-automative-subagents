# Spike results (issue #1)

Observed on omp 19.0.0, 2026-11-20, using model `deepseek/deepseek-flash` in print mode (`omp -p --wait-async`). The probe was a throwaway extension loaded with `-e`. It registered a `spike_probe` tool and logged hooks and bus traffic to JSONL. Project agents lived in a scratch repo's `.omp/agents/`. Nothing from the spikes was kept in this repo.

Runs:
- **A:** main → `spike-parent` → `spike-child`, plus a control agent `spike-noprobe`.
- **B:** 12 concurrent `spike-leaf` agents, to force worker threads.
- **C:** owner → slow leaf with `task.agentIdleTtlMs: 5000`, to observe parking.

## S1: extension tools in restricted children
**Answer:** admitted, and **not restricted by `tools:`**.
- `spike-parent` (`tools: read, spike_probe, task, wait`) and `spike-child` (`tools: read, spike_probe`) both called `spike_probe`. Their `session_start` active tool lists included it.
- The control `spike-noprobe` (`tools: read`) **also** had `spike_probe` in its active tools. omp also adds `write` and the `xd://` device `notify_user` to every child.

**Effect:** an extension tool reaches every child, whether or not that child's `tools:` lists it. Owner-only tools (`subagent_ready`, `subagent_adopt`, the owner actions of `subagent_handover`) must reject a caller that isn't the current owner, using `ctx.agent` and the session id. They can't rely on the agent definition to hide them. Main can reach extension tools as `xd://` devices through `write` (main called `write xd://spike_probe`). So the fence (§4, phase 3) must treat `write` to an `xd://` device as a call of that device's tool.

## S2: lifecycle events for grandchildren
**Answer:** each session's instance receives `task:subagent:lifecycle` for **its direct children only**.
- Main received `started`/`completed` for `SpikeParent` and `SpikeNoProbe`. `SpikeParent` received them for `SpikeParent.SpikeChild`. Main never saw the grandchild.
- Payload: `{id, agent, parentToolCallId, detached, agentSource, status, sessionFile, index}`. The `id` is dotted for nested agents (`SpikeParent.SpikeChild`), so the parent id is the prefix. `sessionFile` is the child's JSONL path.
- `task:subagent:progress` and `task:subagent:event` follow the same direct-parent scope. `event` is high-volume (~2,400 frames in run A).

**Effect:** worker inventory is recorded by the owner's own instance, since the owner is the workers' direct parent. The supervisor sees only the owner's lifecycle.

## S3: parking and worker threads
**Answer:**
- **Worker threads.** In run B, 4 of 12 leaves ran on worker thread 1 under a **separate module instance**, while main ran on thread 0. Main still received all 24 lifecycle events (12 `started`, 12 `completed`). Lifecycle delivery crosses threads.
- **Parking.** In run C the owner ended its turn at 4.7 s without waiting. Its task job stayed open until its child completed at 68.1 s; omp then woke the owner (`agent_end` at 69.7 s), and only after that did main receive `Owner completed`. The owner parked about 5 s later, and parking fired `session_shutdown` (74.7 s). An owner with running workers therefore stays live and receives their events. We did not observe an owner parking while a child was still running.

**Effect:**
- §4.1 B (relaying from a retired owner) is feasible: the old owner can't park while its workers run.
- `session_shutdown` also fires on parking, so exit diagnostics (§4.5) must not treat it as owner death. Use lifecycle `completed`/`failed`/`aborted` instead.

## S4: `runStructuredSubagent` through `pi.pi`
**Answer:** not exposed. `pi.pi.runStructuredSubagent` is `undefined`. Related exports do exist (`TaskTool`, `runSubagentRunRequest`, `runSubagentFollowUpTurn`, `subagentRunRequest`, `TASK_SUBAGENT_*_CHANNEL`), but they are undocumented internals.

**Effect:** none. The model-mediated token launch (§4.2 A) stands.

## S5: parent-loaded `tool_call` block inside restricted children
**Answer:** yes. The probe's block on `read BLOCKME.txt` fired in `spike-parent` and the grandchild `spike-child`, and the model saw `SPIKE_BLOCKED by parent-loaded extension`. `read ok.txt` passed.

**Effect:** the phase 3 fence works as planned.

## S6: context usage and the bus between child and parent
**Answer:**
- `ctx.getContextUsage()` works in subagents: `{tokens, contextWindow, percent}` at every `turn_end`, e.g. `{tokens: 3947, contextWindow: 1000000, percent: 0.39}`.
- **`pi.events` is per session.** Each of the 15 `spike:ctx` emits in run A, and all of them in run B, was received only by the emitting session's own instance. A child's emit never reached its parent.
- Module state is shared by sessions on the same thread (one instance id on thread 0) but not across worker threads.

**Effect on §4.4:** the warning transport cannot be `pi.events`. Use a file: each child writes atomic telemetry to a path keyed by its own id, under the parent's session artifacts directory (derivable from the parent's `sessionFile`). The parent reads its direct children's files on `ctx.setInterval`, selecting them from the ids its lifecycle events report. This works across worker threads and reloads, and it is pi's `activity.ts` design, so it becomes the primary transport, not the fallback.
