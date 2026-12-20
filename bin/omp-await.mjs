#!/usr/bin/env node
if (!process.features.typescript) {
  const { register } = await import("tsx/esm/api");
  register();
}
const { runAwaitCli } = await import("../src/cli/await.ts");
process.exitCode = await runAwaitCli(process.argv.slice(2));
