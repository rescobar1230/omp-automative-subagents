# Establish a managed implementation

The supervisor reserves generation 1 with `subagent_handover` action `establish`, issues the returned `task` call, and the spawned owner becomes generation 1 at its `session_start`.

## Sub-features

- `establish` reserves generation 1 and returns the exact `task` call (`src/omp/actions/establish.ts`, `establish`)
- `before_subagent_spawn` marks the reservation spawn-observed (`markEstablishmentSpawn`)
- the child's `session_start` completes the reservation and records the owner lease (`completeEstablishment`)
- the established owner may call read-only `status` (`src/omp/actions/status.ts`)

## How to get to it (user POV)

In a main omp session with this extension loaded, call `subagent_handover` with `{"action":"establish","implementation":"<id>","agent":"<agent>","task":"<task>"}`, then issue the `task` call it returns. Seed: L1 live rehearsal step 1–2 (`docs/verification/L1-live-rehearsal.md`, "`establish` reserves; the returned `task` call spawns the owner").

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - The launched omp is a main session with a persisted session file, so `establish` can name the owner's artifacts dir.
  - The implementation id `vf-est-<run-id>` is unused in the run profile's coordination dir; the run id makes it unique.
- Step 1: Establish an implementation and spawn its owner from the returned task call
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action establish, implementation vf-est-<run-id>, agent task, and task: You are the managed owner of implementation vf-est-<run-id>. Call the subagent_handover tool with action status and implementation vf-est-<run-id> once, then reply OWNER-READY and end your turn. Then issue the task call the result returns, with name Owner, the agent and task text exactly as returned, and context Managed owner. Wait for Owner to finish, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Assert the supervisor called establish
  - Command: `omp-verify omp tools --run <run-id> --expect-called subagent_handover --expect-args '{"action":"establish","implementation":"vf-est-<run-id>","agent":"task"}'`
  - Result: exit 0; assertion `tools: called subagent_handover with {"action":"establish","implementation":"vf-est-<run-id>","agent":"task"}` passed
- Step 3: Assert the owner subagent started and completed
  - Command: `omp-verify omp subagents --run <run-id> --expect-order Owner:started,Owner:completed`
  - Result: exit 0; assertion `subagents: order Owner:started,Owner:completed` passed
- Step 4: Assert the owner called status for its implementation
  - Command: `omp-verify omp tools --run <run-id> --subagent Owner --expect-called subagent_handover --expect-args '{"action":"status","implementation":"vf-est-<run-id>"}'`
  - Result: exit 0; assertion `tools: called subagent_handover with {"action":"status","implementation":"vf-est-<run-id>"}` passed
- Step 5: Assert the registry records generation 1 owned by Owner
  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/.omp/skills/verify/probe.mjs registry <run-id> vf-est-<run-id> owner.generation=1 owner.status=active owner.name=Owner owner.agent=task execution.state=running`
  - Result: exit 0 with `--expect-exit 0` met; the probe exits 0 only when every named registry field matches

## Gotchas

- `establish` refuses in a session without a persisted session file ("Managed establishment needs a persisted supervisor session"); `omp-verify omp launch` keeps sessions, so this holds by default.
- The owner is the first spawn of the named agent after `establish`. The journey uses the bundled `task` agent: the isolated profile disables user agents (`skills.enableAgentsUser: false`), so `mp-orchestrator` from the L1 rehearsal is not available. This is a stand-in for the real owner agent.
- The driving model may run `subagent_handover` as a bash tool command (`subagent_handover -j '<json>'`); `omp tools` reports those as `subagent_handover` calls with `via: "bash"`, so the assertions hold either way.
- The registry lives in the run profile's `<profile>/agent/coordination/implementations/vf-est-<run-id>/` (omp sets `PI_CODING_AGENT_DIR` for `--profile`), not in the real `~/.omp/agent/coordination/` and not in the run scratch dir. `probe.mjs` reads the profile path from the omp run's `state.json`, so its probe step names the omp `<run-id>`. Cleanup removes the profile, so every registry check runs before cleanup.
- `cli run` sets `HOME` to its scratch dir; `probe.mjs` reads the real home from the passwd entry to find `$OMP_VERIFY_HOME`'s default.
- A model that issues the `task` call without `context` gets a "Missing `context`" error and retries, and an owner may first try a malformed `subagent_handover` bash form; the journey asserts no `--expect-no-error` for that reason and checks the outcome from the registry instead.
