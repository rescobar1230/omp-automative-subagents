# subagent_claim_succession

A fresh main session started by a supervisor succession presents the single-use token from its first prompt and becomes the supervisor of the chain.

## Sub-features

- `subagent_claim_succession` tool, main sessions only (`src/omp/tools/claim-succession.ts`)
- core `claimSuccession` verifies the token under the chain record (`src/core/succession.ts`)
- the claim result names the new term and any owed commits

## How to get to it (user POV)

An armed supervisor reaches its quiet point, the succession scribe writes the brief, and the extension launches a fresh omp in a new tmux pane (`tmux split-window`, `src/omp/succession-run.ts` `launchSuccessor`). That session's first prompt carries the token; it calls `subagent_claim_succession` with it. Seed: `docs/verification/succession-live-rehearsal.md`.

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - The launched omp is the successor session of an armed supervisor chain, and its first prompt carries that chain's single-use succession token.
- Step 1: Claim succession with the token from the first prompt
  - Command: `omp-verify omp prompt --run <run-id> --timeout 300 -- "Your first prompt carried a single-use succession token. Call the subagent_claim_succession tool once with that token, then reply with the first line of its result."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Assert the claim was made without error
  - Command: `omp-verify omp tools --run <run-id> --expect-called subagent_claim_succession --expect-no-error`
  - Result: exit 0; assertions `tools: called subagent_claim_succession` and `tools: no error` passed

## Gotchas

- Missing prerequisite in the isolated driver: a successor session carrying a live succession token. `omp-verify omp launch` starts a plain main session and cannot inject a first prompt from a succession launch. Producing one needs an armed supervisor chain that runs the `succession-scribe` user agent (disabled in the isolated profile, `skills.enableAgentsUser: false`) and then `tmux split-window` from the supervisor's own pane (`$TMUX` and `$TMUX_PANE`; the rpc lane has no pane). Without it, step 1 has no token, so step 2 fails: the journey is verified-unreachable here, never weakened to a refusal check.
- Do not try to reach it by arming `/succession` inside a driven run: on a host inside tmux, the launch would split the operator's real tmux pane.
- The full path is covered by the succession live rehearsal records and the unit tests.
- Successor model: after a refusal fallback, the successor launches on the 5.6 model the supervisor fell back from to its 5.5 model; in every other case it launches on the supervisor's current model. The isolated driver cannot observe this, because it reaches no successor launch. Check it by hand at rollout: read the model shown in the successor's pane.
