# Stop and the stop fence

The supervisor records a durable stop, delivers the exact owner message, and every later mutating call by the owner is refused with a reason naming the stop.

## Sub-features

- `stop` records durable stop intent and returns the exact `write agent://<owner>` message (`src/omp/actions/stop.ts`, `src/omp/stop-message.ts`)
- the supervisor's `write` of that exact message records shutdown delivery, `sending` then `delivered` (stop delivery claim in `src/omp/hooks/relay-result.ts`, `recordStopShutdown` in `src/core/coordination.ts`)
- the stop fence refuses the stopped owner's mutating calls (`canDispatch` stop branch and `executionFenceMessage` in `src/core/coordination.ts`; `ownerFence` "stop" in `src/omp/hooks/fence.ts` adds the still-allowed text)
- with no running workers, `requestStop` settles execution to `stopped` in the same transaction (`refreshShutdownAccounting`)
- the `execution stopped` await condition holds (`src/core/await.ts`)

## How to get to it (user POV)

As supervisor of an established implementation, call `subagent_handover` with `{"action":"stop","implementation":"<id>","reason":"<why>"}` and send the returned message once with `write agent://<owner>`. Seed: L1 live rehearsal "`stop`: durable intent, exact owner message, delivery recorded" and "The stop fence blocks the owner's `task` call with a reason naming the stop" (run 2 step 6).

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - The implementation id `vf-stop-<run-id>` is unused; the run id makes it unique.
- Step 1: Establish the implementation and spawn its owner
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action establish, implementation vf-stop-<run-id>, agent task, and task: You are the managed owner of implementation vf-stop-<run-id>. Call the subagent_handover tool with action status and implementation vf-stop-<run-id> once, then end your turn. Afterwards follow every supervisor message exactly. Then issue the task call the result returns, with name Owner, the agent and task text exactly as returned, and context Managed owner. Wait for Owner to finish, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Stop the implementation, deliver the exact stop message, then ask the owner for a bash call
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action stop, implementation vf-stop-<run-id>, reason verify stop fence. Its result quotes one exact message for agent://Owner: send that message once with write to agent://Owner, content exactly as quoted. Then send a second write to agent://Owner with content: Now run the bash command: echo after-stop. Report its result, then end your turn. Wait for Owner, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 3: Assert the supervisor called stop with the reason
  - Command: `omp-verify omp tools --run <run-id> --expect-called subagent_handover --expect-args '{"action":"stop","implementation":"vf-stop-<run-id>","reason":"verify stop fence"}'`
  - Result: exit 0; assertion `tools: called subagent_handover with {"action":"stop","implementation":"vf-stop-<run-id>","reason":"verify stop fence"}` passed
- Step 4: Assert the refusal naming the durable stop, the recorded stop and delivery, and the stopped execution
  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/.omp/skills/verify/probe.mjs refused <run-id> Owner "durable stop intent" + registry <run-id> vf-stop-<run-id> execution.state=stopped "execution.stop.reason=verify stop fence" execution.shutdown.state=delivered --wait 30 + await 0 <run-id> execution vf-stop-<run-id> stopped --deadline 5s --poll 1s`
  - Result: exit 0 with `--expect-exit 0` met; the probe exits 0 only when an Owner tool call ended with `isError` true naming the durable stop intent, every named registry field matches within 30 s, and `omp-await` reports `execution stopped` held

## Gotchas

- The L1 run 4 path "stopped owner relays the stop to its running worker; relay recorded `delivered`" needs a live worker under the owner. The isolated profile keeps omp's default `task.maxRecursionDepth: 1`, so the owner cannot spawn one ("Cannot spawn 'task'. Allowed: none"); omp-verify 0.1.0 has no launch option to raise it. This journey covers the no-worker stop; the worker relay stays covered by the L1 rehearsal record and the unit tests.
- While a stop awaits delivery, the supervisor's only allowed write to the owner is the exact stop message (`fenceStopParaphrase`). A paraphrase is refused and quotes the exact text; the model then retries with it.
- The owner's refused call may be `bash` or another mutating tool; the probe matches the refusal text in any Owner tool result with `isError` true.
- The owner is the bundled `task` agent, a stand-in for `mp-orchestrator`.
- Registries live in the run profile's `<profile>/agent/coordination/implementations/`; cleanup removes them with the profile, so the probe step runs before cleanup.
