# Agent notes

omp extension for managed orchestration: a supervisor main session keeps durable control over orchestrator subagents (owners) and their workers. Start with `README.md`.

- **Checks.** `npm run check` runs the typecheck and every test. A ticket runs only its own test files while it works (`node --import tsx --test tests/omp/<file>.test.ts`); the full check runs once at the end.
- **Vocabulary.** `GLOSSARY.md` names the roles (supervisor, owner, worker) and the ways control passes between sessions. Use its terms and avoid its `_Avoid_` words.
- **Decisions.** `docs/adr/` records the design decisions; read `docs/adr/0001-token-fenced-supervisor-succession.md` before touching supervisor identity or succession.
- **Layout.** `src/core/` is the host-free registry and rules (pure, file I/O through `CoordinationIo`); `src/omp/` adapts it to the omp extension API (actions, hooks, tools). `tests/core/` tests the core directly; `tests/omp/` drives the extension through the fake host in `tests/omp/harness.ts`. Behaviour against real omp is verified by live rehearsals, recorded in `docs/verification/`.
- **Tests.** Test behaviour through the highest seam that reaches it: the harness for anything a session sees, core for registry rules. Tool lists, registration counts and source text are not behaviour.

<!-- OPENWIKI:START -->

## OpenWiki

This repository has a generated `openwiki/` evidence index. It is optional just-in-time context, not required startup reading.

- Do not enumerate, preload, or search wikis at task start. Use retrieval when the user asks for it, when unfamiliar architecture or dependency behavior materially affects the task, or when source inspection leaves an important uncertainty. Stop once the question is grounded.
- When those conditions apply and OpenWiki retrieval tools are available, use `openwiki_search` for just-in-time context and `openwiki_read` for the relevant complete sections. If search returns `workspace_required`, ask which listed workspace to use and retry with its ID.
- Use `openwiki_list_workspaces` or `openwiki_list_wikis` when workspace membership itself needs to be discovered.
- If the retrieval tools are unavailable, read `openwiki/quickstart.md` and follow its links to the relevant pages.
- Treat source code and tests as authoritative. A brief's unknowns and review items are verification gaps, not automatic requirements.
- Prefer the narrowest quiet validation that proves the changed behavior. Preserve complete failure output.

Use the repository's documented maintenance process to refresh generated pages after source changes. Check its configuration and completed runs before relying on automatic updates. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
