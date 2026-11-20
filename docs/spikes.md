# Spike results (issue #1)

Each entry gives the answer, its evidence, and the plan sections it affects.

## S1: extension tools in restricted children

**Answer:** yes. A restricted child may use extension tools.
**Evidence:** the supervisor reported this (2026-11-20). It has not been reproduced in this repo.
**Reading of the omp docs:** `extension-loading.md` says "Extension tools cannot widen the restricted tool set". Read alongside this answer, that means an extension tool can't add itself to a child that doesn't list it. A tool the agent's own `tools:` frontmatter names is admitted.
**Effect on the plan:** none. `subagent_ready` and `subagent_adopt` (§5) reach the managed owner by listing them in `mp-orchestrator.md`'s `tools:`; phase 8 makes that edit. #3 and #5 can proceed as planned.

## S2–S6

Open.
