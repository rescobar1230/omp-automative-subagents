import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  parseAwaitArgv,
  runAwait,
  selfReferenceRefusal,
  type AwaitProbe,
  type AwaitRequest,
} from "../core/await.ts";
import { CoordinationError, defaultCoordinationDir } from "../core/coordination.ts";
import { nodeAwaitProbe } from "../omp/await-probe.ts";

export interface AwaitCliDeps {
  cwd: string;
  env: Record<string, string | undefined>;
  coordinationDir: string;
  probe: AwaitProbe;
  now(): number;
  sleep(ms: number): Promise<void>;
  write(line: string): void;
}

export async function runAwaitCli(
  argv: readonly string[],
  deps?: Partial<AwaitCliDeps>,
): Promise<0 | 1 | 2> {
  const env = deps?.env ?? process.env;
  const cwd = deps?.cwd ?? process.cwd();
  const coordinationDir =
    deps?.coordinationDir ?? defaultCoordinationDir(env.HOME && env.HOME.length > 0 ? env.HOME : undefined, env);
  const probe = deps?.probe ?? nodeAwaitProbe(coordinationDir);
  const now = deps?.now ?? Date.now;
  const sleep = deps?.sleep ?? (async (ms: number) => {
    await delay(ms);
  });
  const write = deps?.write ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });
  const sessionFile =
    typeof env.PI_SESSION_FILE === "string" && env.PI_SESSION_FILE.length > 0 ? env.PI_SESSION_FILE : null;

  let request: AwaitRequest;
  try {
    request = parseAwaitArgv(argv, cwd);
    const refusal = selfReferenceRefusal(request, { sessionFile }, probe);
    if (refusal) {
      write(JSON.stringify({ error: refusal }));
      return 2;
    }
  } catch (error) {
    if (error instanceof CoordinationError) {
      write(JSON.stringify({ error: error.message }));
      return 2;
    }
    throw error;
  }

  const result = await runAwait(request, { probe, now, sleep });
  write(JSON.stringify(result));
  return result.held ? 0 : 1;
}

const entry = process.argv[1];
if (entry && resolve(entry) === fileURLToPath(import.meta.url)) {
  void runAwaitCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
