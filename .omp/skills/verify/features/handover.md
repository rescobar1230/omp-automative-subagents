# Owner handover: prepare, ready, commit, adopt

The supervisor prepares a handover, the owner acknowledges with `subagent_ready`, the supervisor commits, and a fresh owner adopts as generation 2 with the single-use launch token.

## Sub-features

- `prepare` fences generation 1 and returns the exact checkpoint request (`src/omp/actions/prepare.ts`)
- a ticket owner's checkpoint request (automatic trigger, `prepare`, succession follow-up) lists the six brief sections in order, the `None.` rule, and uncommitted changes under `In progress` (`src/omp/ticket-owner-brief.ts`, `src/omp/actions/prepare.ts`, `src/omp/hooks/managed-trigger.ts`, `src/omp/succession-run.ts`)
- the prepared fence refuses the outgoing owner's other mutating calls (`ownerFence` "prepared" in `src/omp/hooks/fence.ts`)
- owner `subagent_ready` acknowledges with its checkpoint (`src/omp/tools/ready.ts`)
- `commit` returns the `task` call carrying the fresh owner's single-use token (`src/omp/actions/commit.ts`)
- fresh owner `subagent_adopt` becomes generation 2 (`src/omp/tools/adopt.ts`)
- the retired generation-1 lease is kept in `previousOwners`

## How to get to it (user POV)

As supervisor of an established implementation, call `subagent_handover` action `prepare`, send the checkpoint request with `write agent://<owner>`, wait for the owner's `subagent_ready`, call action `commit`, then issue the returned `task` call. Seed: L1 live rehearsal "`prepare` → owner `subagent_ready` → `commit` (single-use token `task` call) → fresh owner `subagent_adopt`" (runs 1–2).

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - The implementation id `vf-ho-<run-id>` is unused; the run id makes it unique.
- Step 1: Establish the implementation and spawn its owner
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action establish, implementation vf-ho-<run-id>, agent task, and task: You are the managed owner of implementation vf-ho-<run-id>. Call the subagent_handover tool with action status and implementation vf-ho-<run-id> once, then end your turn. Afterwards follow every supervisor message exactly. On a HANDOVER PREPARE message, acknowledge with exactly one bash tool call whose whole command is: subagent_ready --handover-id ID --generation N --checkpoint 'ONE LINE' where ID and N are the handover_id and generation the message names and ONE LINE is your checkpoint without quote characters. Use this flag form even if the message shows another form: never use -j and never call it inside eval. Then end your turn. Then issue the task call the result returns, with name Owner, the agent and task text exactly as returned, and context Managed owner. Wait for Owner to finish, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Prepare the handover and deliver the checkpoint request
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action prepare and implementation vf-ho-<run-id>. Send its checkpoint request once with write to agent://Owner, content exactly as returned. Wait for Owner to finish, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 3: Assert the owner acknowledged the checkpoint with subagent_ready through bash
  - Command: `omp-verify omp tools --run <run-id> --subagent Owner --expect-called subagent_ready --expect-args '{"generation":1}'`
  - Result: exit 0; assertion `tools: called subagent_ready with {"generation":1}` passed; step 7 asserts the flag form of the bash command
- Step 4: Commit and launch the fresh owner
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action commit and implementation vf-ho-<run-id>. Issue the task call it returns with name Owner2, the agent and task text exactly as returned, and context 'Fresh owner. Call subagent_adopt directly as its own tool call, never from inside eval.' Wait for Owner2 to finish, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 5: Assert the supervisor committed
  - Command: `omp-verify omp tools --run <run-id> --expect-called subagent_handover --expect-args '{"action":"commit","implementation":"vf-ho-<run-id>"}'`
  - Result: exit 0; assertion `tools: called subagent_handover with {"action":"commit","implementation":"vf-ho-<run-id>"}` passed
- Step 6: Assert the fresh owner called subagent_adopt
  - Command: `omp-verify omp tools --run <run-id> --subagent Owner2 --expect-called subagent_adopt`
  - Result: exit 0; assertion `tools: called subagent_adopt` passed
- Step 7: Assert the registry records generation 2 adopted by Owner2 and generation 1 retired, and the owner's acknowledgement was a flag-form bash command
  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/.omp/skills/verify/probe.mjs flag-form <run-id> Owner "subagent_ready --handover-id " "Checkpoint acknowledged" + registry <run-id> vf-ho-<run-id> owner.generation=2 owner.status=active owner.name=Owner2 handover.phase=adopted handover.fromGeneration=1 handover.toGeneration=2 previousOwners.0.generation=1 --wait 30`
  - Result: exit 0 with `--expect-exit 0` met; the probe exits 0 only when the `flag-form` check passes and every named registry field matches within 30 s

## Gotchas

- `commit` refuses until the checkpoint is acknowledged and no workers are running; the journey waits for Owner before committing.
- The owner must run `subagent_ready` in flag form because this drives the owner fence's flag-form recognition while the handover is prepared (issue #121). Step 3 also passes for a `-j` call, so step 7's `flag-form` check reads the raw bash command from the evidence log: it fails unless an Owner bash call starts with `subagent_ready --handover-id `, has no `-j` or `--json`, and answered `Checkpoint acknowledged`. A feature command cannot pipe, and a `cli run` step must be last, so the check is joined to the registry probe.
- The fresh owner may first pass the token in a wrong shape (for example the whole JSON as the token) and get "The launch token does not match any committed fresh-owner launch"; it then retries. Step 6 asserts only that `subagent_adopt` was called; step 7 asserts the adoption from the registry.
- Owner2 may call `subagent_adopt` from inside `eval` (`tool.subagent_adopt(...)`); the adoption succeeds but `omp tools` records only the `eval` call, so step 6 fails. Step 4 keeps the commit's task text exact and puts the direct-call instruction in the `context` field.
- The retired-owner fence ("This orchestrator generation (1) is no longer the owner") needs the generation-1 owner to act after adoption; the bundled `task` owner has ended its turn by then, so the fence is not driven here. The L1 rehearsal (runs 1–2 step 11) and the unit tests cover it.
- The `subagent_adopt` result tells the fresh owner to reconcile the supervisor's mandate before dispatching workers (`src/omp/tools/adopt.ts`); with no mandate recorded, the adopted owner meets the mandate gate and stops. That is expected.
- Commit's fresh-owner task appends the previous owner's brief, so Owner2 may also make the generation-1 owner's `status` call; no assertion depends on it.
- The owners are the bundled `task` agent, a stand-in for `mp-orchestrator`.
- A live drive of a ticket owner's brief needs the `mp-ticket-opus` / `mp-ticket-sonnet` agent definitions, which the Spec puts out of scope, so the harness tests carry that acceptance (register D8).
- Registries live in the run profile's `<profile>/agent/coordination/implementations/`; cleanup removes them with the profile, so the registry check runs before cleanup.
