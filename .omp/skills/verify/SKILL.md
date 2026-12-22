---
name: verify
description: Use to verify a change to omp-automative-subagents live before review (omp-extension surface)
---

# Verify omp-automative-subagents

Status: Draft until `proven` in config.json is set by `omp-verify proof run`.

Run every `omp-verify` command from the repo root under Node 22 (`.node-version`). `launch.model` is `deepseek/deepseek-flash` because the isolated profile lists no Claude Haiku model; owners are the bundled `task` agent because the isolated profile disables user agents such as `mp-orchestrator`.

## Launch

```sh
omp-verify omp launch
```

## Doctor

```sh
omp-verify doctor --run <run-id>
```

## Drive

Feature map index: [features/README.md](features/README.md).

A missing precondition makes the journey fail and goes into Gotchas; a journey is never weakened to pass.

## Evidence

```sh
omp-verify evidence --run <run-id>
```

## Cleanup

```sh
omp-verify omp stop --run <run-id>
```

```sh
omp-verify cleanup --run <run-id>
```
