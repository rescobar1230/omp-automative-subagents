# Features

Driving conventions: on omp surfaces, the run comes from SKILL.md Launch; on CLI surfaces, every `cli run` step creates its own run. `<run-id>` is always the most recent run created in this journey. `<repo>` is the absolute repo root. A missing precondition fails the journey and goes into Gotchas, never a weaker journey.

Feature-file grammar: `omp-verify map check --help`.

The five orchestration paths are seeded from the L1 live rehearsal (`docs/verification/L1-live-rehearsal.md`): establish, mandate and reconcile, stop fence, handover, accept. Registry, refusal and `omp-await` assertions run `probe.mjs` in this directory through `omp-verify cli run`, because `omp-verify omp launch` starts omp under an isolated `--profile` and the extension keeps its registry in that profile's agent dir (`PI_CODING_AGENT_DIR`), `<profile>/agent/coordination/`, outside the run scratch dir. The probe takes the omp run id and reads the profile from that run's state. A `cli run` step becomes the journey's newest run, so it is always the journey's last step and joins its checks with `+`.

- [Establish a managed implementation](establish.md)
- [Mandate and reconcile](mandate-reconcile.md)
- [Stop and the stop fence](stop-fence.md)
- [Owner handover: prepare, ready, commit, adopt](handover.md)
- [Record evidence and accept a candidate](accept.md)
- [await](await.md)
- [subagent_claim_succession](subagent-claim-succession.md)
