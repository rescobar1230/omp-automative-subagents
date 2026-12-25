# Record evidence and accept a candidate

The supervisor pins one exact candidate, records a passing check, Standards and Spec reviews and an acceptance against it, and the `accepted` milestone becomes established.

## Sub-features

- `status` with `worktree` reports the exact candidate identity for pre-pinning (`src/omp/actions/status.ts` through `buildContinuation` in `src/omp/actions/continuation.ts`, `captureCandidate` in `src/core/verification.ts`)
- `record` kind `check`, `review` (standards, spec) and `acceptance`, each bound to the pinned identity (`src/omp/actions/record.ts`)
- the `accepted` milestone derives from an applicable passing check, both reviews and the acceptance record, with no blocking records and, when the owner is no longer active or retiring, an applicable completion record (`projectMilestones` in `src/core/projection.ts`)
- the `milestone accepted` await condition holds (`src/omp/await-probe.ts`, `src/cli/await.ts`, `bin/omp-await.mjs`)

## How to get to it (user POV)

As supervisor of an established implementation, read `status` with the candidate `worktree`, then call `subagent_handover` action `record` with `candidate_identity` for the check, the Standards and Spec reviews, and finally `kind: acceptance`. Seed: L1 live rehearsal "Supervisor `record` check → Standards and Spec reviews → acceptance on one pinned candidate; milestone `accepted: established`" (run 3 step 7).

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - The implementation id `vf-acc-<run-id>` is unused; the run id makes it unique.
  - `git` is on `PATH` in the launched omp; the journey creates its candidate repository inside the run scratch dir.
- Step 1: Establish the implementation and spawn its owner
  - Command: `omp-verify omp prompt --run <run-id> --timeout 400 -- "Call the subagent_handover tool with action establish, implementation vf-acc-<run-id>, agent task, and task: You are the managed owner of implementation vf-acc-<run-id>. Call the subagent_handover tool with action status and implementation vf-acc-<run-id> once, then end your turn. Then issue the task call the result returns, with name Owner, the agent and task text exactly as returned, and context Managed owner. Wait for Owner to finish, then reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Create a candidate, pin it, record check, reviews and acceptance
  - Command: `omp-verify omp prompt --run <run-id> --timeout 500 -- "Make a candidate and accept it for implementation vf-acc-<run-id>. 1) Run this one bash command: git init -q candidate && git -C candidate -c user.name=verify -c user.email=verify@example.invalid commit -q --allow-empty -m candidate && realpath candidate. Call the printed absolute path W. 2) Call the subagent_handover tool with action status, implementation vf-acc-<run-id>, worktree W; read the exact candidate identity (sha256:...) it reports and call it C. 3) Call the subagent_handover tool four times, each with implementation vf-acc-<run-id>, worktree W, candidate_identity C, contract_ref verify, behavioral_claim verify journey, evidence_ref omp-verify <run-id>: first action record, kind check, classification behavioral-pass, result passed, check_command true; second action record, kind review, review_kind standards, review_result pass; third action record, kind review, review_kind spec, review_result pass; fourth action record, kind acceptance. 4) Call status with implementation vf-acc-<run-id> and reply with its accepted milestone line."`
  - Result: exit 0; `data.status` is `completed`
- Step 3: Assert the supervisor recorded the acceptance
  - Command: `omp-verify omp tools --run <run-id> --expect-called subagent_handover --expect-args '{"action":"record","implementation":"vf-acc-<run-id>","kind":"acceptance"}'`
  - Result: exit 0; assertion `tools: called subagent_handover with {"action":"record","implementation":"vf-acc-<run-id>","kind":"acceptance"}` passed
- Step 4: Assert the accepted milestone holds through the product's await CLI
  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/.omp/skills/verify/probe.mjs await 0 <run-id> milestone vf-acc-<run-id> accepted --deadline 10s --poll 1s`
  - Result: exit 0 with `--expect-exit 0` met; `omp-await` exits 0 only when the condition held

## Gotchas

- A `check`, `review` or `acceptance` record without `candidate_identity` is refused ("candidate_identity is required for check/review/acceptance/completion records"), and one whose identity the worktree no longer reproduces is refused ("The candidate changed since it was pinned"); the journey pins it from `status` first.
- The candidate repository lives in the run scratch dir. Step 4 must run before cleanup: after cleanup the worktree is gone, the candidate is no longer exact and `accepted` reads as not established. `proof run` and `maintain run` run every drive step before cleanup.
- Recording the candidate's own run logs inside the candidate worktree makes it dirty and changes its identity (L1 run 1 step 12); the journey writes nothing there after pinning.
- The owner plays no part in acceptance; it only establishes the implementation. It is the bundled `task` agent, a stand-in for `mp-orchestrator`. It finishes normally, so it stays live and no completion record is needed; a failed or aborted owner would leave `accepted` not established until a completion record exists.
- Registries and candidate snapshots live in the run profile's `<profile>/agent/coordination/implementations/`; cleanup removes them with the profile.
