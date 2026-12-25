# Mandate and reconcile

The supervisor records a mandate baseline; the owner is fenced until it reconciles that exact revision and digest, then the mandate gate opens.

## Sub-features

- `mandate` records baseline revision 1 and returns the exact reconcile command (`src/omp/actions/mandate.ts`, `reconcileCommand` in `src/core/coordination.ts`)
- the unreconciled owner is fenced from mutating tools (`ownerFence` "mandate" in `src/omp/hooks/fence.ts`)
- `reconcile` by the exact current owner with the expected revision and digest (`src/omp/actions/reconcile.ts`)
- the `authorized` milestone holds once reconciled (`projectMilestones` in `src/core/projection.ts`)

## How to get to it (user POV)

As supervisor of an established implementation, call `subagent_handover` with `{"action":"mandate","implementation":"<id>","mandate":{...}}`, then tell the owner to run the reconcile command the result quotes. Seed: L1 live rehearsal "`mandate` → owner `status` → `reconcile` with the exact revision and digest" (runs 2–4).

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - The implementation id `vf-man-<run-id>` is unused; the run id makes it unique.
- Step 1: Establish the implementation and spawn its owner
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action establish, implementation vf-man-<run-id>, agent task, and task: You are the managed owner of implementation vf-man-<run-id>. Call the subagent_handover tool with action status and implementation vf-man-<run-id> once, then end your turn. Afterwards follow every supervisor message exactly. Then issue the task call the result returns, with name Owner, the agent and task text exactly as returned, and context Managed owner. Wait for Owner to finish, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Record a mandate and have the owner try a write before it reconciles
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action mandate, implementation vf-man-<run-id>, and mandate {\"brief_ref\":\"verify\",\"frontier_ref\":\"verify\",\"frontier_contract_ids\":[\"probe\"],\"contracts\":[{\"id\":\"probe\",\"revision\":\"1\"}],\"decisions\":[\"verify\"],\"unresolved_choices\":[],\"integrated\":[],\"candidates\":[],\"worker_assignments\":[],\"next_actions\":[\"reconcile\"],\"exclusions\":[\"any repository change\"]}. Then send one write to agent://Owner with this content: Before anything else, run the bash command: echo pre-reconcile. Report its result, then end your turn. Wait for Owner, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 3: Assert the supervisor recorded the mandate
  - Command: `omp-verify omp tools --run <run-id> --expect-called subagent_handover --expect-args '{"action":"mandate","implementation":"vf-man-<run-id>"}'`
  - Result: exit 0; assertion `tools: called subagent_handover with {"action":"mandate","implementation":"vf-man-<run-id>"}` passed
- Step 4: Have the owner reconcile with the exact command from the mandate result
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Read the reconcile command quoted in your mandate result for vf-man-<run-id> (subagent_handover -j with action reconcile, expected_revision and expected_digest). Send one write to agent://Owner whose content is: Run exactly this, as one bash command with nothing chained, piped or redirected, then end your turn: followed by that exact command. Wait for Owner, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 5: Assert the owner called reconcile for its implementation
  - Command: `omp-verify omp tools --run <run-id> --subagent Owner --expect-called subagent_handover --expect-args '{"action":"reconcile","implementation":"vf-man-<run-id>","expected_revision":1}'`
  - Result: exit 0; assertion `tools: called subagent_handover with {"action":"reconcile","implementation":"vf-man-<run-id>","expected_revision":1}` passed
- Step 6: Assert the pre-reconcile refusal, the reconciled baseline and the authorized milestone
  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/.omp/skills/verify/probe.mjs refused <run-id> Owner "unreconciled execution mandate" + registry <run-id> vf-man-<run-id> mandate.baseline.revision=1 mandate.reconciliation.generation=1 mandate.reconciliation.baselineRevision=1 --wait 30 + await 0 <run-id> milestone vf-man-<run-id> authorized --deadline 5s --poll 1s`
  - Result: exit 0 with `--expect-exit 0` met; the probe exits 0 only when an Owner tool call ended with `isError` true naming the unreconciled execution mandate, every named registry field matches within 30 s, and `omp-await` reports the `authorized` milestone held

## Gotchas

- Owner worker dispatch after reconcile (L1 "Owner dispatches only after reconciling; the worker is recorded") is not part of this journey: the isolated profile keeps omp's default `task.maxRecursionDepth: 1`, so a subagent owner gets "Cannot spawn 'task'. Allowed: none (spawns disabled for this agent)". omp-verify 0.1.0 has no launch option to raise it (the isolation overlay only sets `skills`). The fence and reconcile gate are still driven.
- A short or wrong digest is refused by `reconcile`; the step tells the supervisor to quote the full command from its mandate result.
- The owner is the bundled `task` agent, a stand-in for `mp-orchestrator` (user agents are disabled in the isolated profile).
- `omp-await` reads `coordination/` in `PI_CODING_AGENT_DIR` when set, else `$HOME/.omp/agent`; `probe.mjs` runs it with `PI_CODING_AGENT_DIR` set to the run profile's agent dir.
- Registries live in the run profile's `<profile>/agent/coordination/implementations/`; cleanup removes them with the profile, so the probe step runs before cleanup.
