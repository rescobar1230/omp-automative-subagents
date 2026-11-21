# omp-automative-subagents

omp port of the orchestration extension from [`rescobar1230/pi-automative-subagents`](https://github.com/rescobar1230/pi-automative-subagents) (`pi-extension/subagents`).

No port code has landed yet. The port plan is in [`docs/port-plan.md`](docs/port-plan.md). Work is split into parallel slices, one GitHub issue each (#11–#32, by wave, in plan §6.5). Project agent overrides in `.omp/agents/` run the port's `mp-*` subagents on `claude-code/claude-opus-5-5` with medium thinking.

## Development

Requires Node 22. Tests load TypeScript through the project-local `tsx` loader, so Node builds without built-in type stripping work too.

```sh
npm ci
npm run check   # tsc typecheck + node --test
```

CI (`.github/workflows/ci.yml`) runs the same typecheck and tests on every push to `main` and every pull request.
