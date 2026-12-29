/**
 * The extension tools omp also runs as bash tool commands, read the way omp
 * reads them: argument binding as in omp's `exec/tool-cli.ts` (`parseToolArgs`),
 * then the schema check omp runs before dispatch. The fence exempts calls on
 * this reading, so every doubt answers "not a tool command": a form omp binds
 * may be refused here, a command omp would not dispatch is never recognised.
 *
 * Refused although omp accepts them: `@FILE` and `-` sources (their content is
 * not in the command), any expansion, escape or `!` inside double quotes, an
 * unquoted newline or carriage return, a quoted command name, arguments omp
 * would rewrite by key (see `rewrittenByKey`), and values it would have to
 * repair to fit the schema, other than the two repairs in `settle`. Enum values
 * are matched exactly, although omp trims whitespace around them.
 */
import type { JsonSchema } from "../host.ts";
import { SUBAGENT_ADOPT_PARAMETERS, SUBAGENT_HANDOVER_PARAMETERS, SUBAGENT_READY_PARAMETERS } from "../schema.ts";

const TOOL_COMMANDS: Record<string, JsonSchema> = {
  subagent_handover: SUBAGENT_HANDOVER_PARAMETERS,
  subagent_ready: SUBAGENT_READY_PARAMETERS,
  subagent_adopt: SUBAGENT_ADOPT_PARAMETERS,
};

type JsonObject = Record<string, unknown>;

/**
 * One segment of a shell word that bash passes on literally: single-quoted,
 * double-quoted with nothing bash could act on, or bare characters it never
 * expands.
 */
const WORD_SEGMENT = /'([^']*)'|"([^"$`\\!]*)"|([A-Za-z0-9._:/@%+=,-]+)/y;
const BLANKS = /[ \t]*/y;

/**
 * The words bash would pass for `command`, or null when it could do anything
 * more than run one command with them. Unquoted newlines, operators, globs and
 * expansions match no segment.
 */
function bashWords(command: string): string[] | null {
  const words: string[] = [];
  let at = 0;
  const skipBlanks = () => {
    BLANKS.lastIndex = at;
    BLANKS.exec(command);
    const skipped = BLANKS.lastIndex > at;
    at = BLANKS.lastIndex;
    return skipped;
  };
  skipBlanks();
  while (at < command.length) {
    let word = "";
    do {
      WORD_SEGMENT.lastIndex = at;
      const match = WORD_SEGMENT.exec(command);
      if (!match) return null;
      word += match[1] ?? match[2] ?? match[3];
      at = WORD_SEGMENT.lastIndex;
    } while (at < command.length && command[at] !== " " && command[at] !== "\t");
    words.push(word);
    skipBlanks();
  }
  return words;
}

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Null-prototype records keep a `__proto__` key an ordinary key, as omp's binder does. */
function record(): JsonObject {
  return Object.create(null) as JsonObject;
}

function parseObject(text: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function merge(target: JsonObject, source: JsonObject): void {
  for (const [name, value] of Object.entries(source)) {
    const existing = target[name];
    if (Object.hasOwn(target, name) && isObject(existing) && isObject(value)) merge(existing, value);
    else Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
  }
}

/** One flag omp derives from the schema: `--a-b`, or `--a.b` for a field of an object parameter. */
interface Leaf {
  flag: string;
  path: string[];
  schema: JsonSchema;
}

function leavesOf(schema: JsonSchema, parent: string[] = []): Leaf[] {
  return Object.entries(schema.properties as Record<string, JsonSchema>).flatMap(([name, child]) => {
    if (parent.length === 0 && (name === "help" || name === "json")) return [];
    const path = [...parent, name];
    if (child.properties) return leavesOf(child, path);
    return [{ flag: path.join(".").replaceAll("_", "-"), path, schema: child }];
  });
}

/** omp's coercion of one command-line word; undefined when omp refuses it. */
function coerce(schema: JsonSchema, raw: string): unknown {
  if (Array.isArray(schema.enum)) return schema.enum.includes(raw) ? raw : undefined;
  switch (schema.type) {
    case "string":
      return raw;
    case "number": {
      const value = Number(raw);
      return Number.isFinite(value) && raw.trim() !== "" ? value : undefined;
    }
    case "boolean":
      return raw === "true" ? true : raw === "false" ? false : undefined;
    case "object":
      return parseObject(raw) ?? undefined;
    default:
      return undefined;
  }
}

/** The object that holds the last name of `path`, created as needed. */
function parentOf(root: JsonObject, path: string[]): JsonObject {
  let target = root;
  for (const name of path.slice(0, -1)) {
    if (!isObject(target[name])) target[name] = record();
    target = target[name] as JsonObject;
  }
  return target;
}

function insert(root: JsonObject, { path, schema }: Leaf, value: unknown): void {
  const target = parentOf(root, path);
  const last = path[path.length - 1];
  if (schema.type !== "array") target[last] = value;
  else if (Array.isArray(target[last])) (target[last] as unknown[]).push(value);
  else target[last] = [value];
}

/** A source omp would read from a file or stdin instead of taking the word itself. */
function isSource(word: string): boolean {
  return word === "-" || (word.length > 1 && word.startsWith("@"));
}

/**
 * omp's `parseToolArgs`: `-j` objects and positionals apply in order, flags
 * override both, and a positional takes the first required parameter still
 * unset. Undefined where omp prints help or a usage error.
 */
function bindArguments(parameters: JsonSchema, argv: string[]): JsonObject | undefined {
  const end = argv.indexOf("--");
  if (argv.slice(0, end < 0 ? argv.length : end).some((word) => word === "-h" || word === "--help")) return undefined;
  const leaves = leavesOf(parameters);
  const positionals = (parameters.required as string[]).map((name) => leaves.find((leaf) => leaf.flag === name.replaceAll("_", "-"))!);
  const output = record();
  const overrides = record();
  let optionsEnded = false;
  /** Array flag still taking bare words. */
  let filling: Leaf | undefined;

  const add = (target: JsonObject, leaf: Leaf, raw: string): boolean => {
    const value = coerce(leaf.schema.type === "array" ? (leaf.schema.items as JsonSchema) : leaf.schema, raw);
    if (value === undefined) return false;
    insert(target, leaf, value);
    return true;
  };
  const positional = (raw: string): boolean => {
    const leaf = positionals.find(({ path: [name] }) => !Object.hasOwn(output, name) && !Object.hasOwn(overrides, name));
    return !!leaf && add(output, leaf, raw);
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (optionsEnded) {
      if (!positional(argument)) return undefined;
      continue;
    }
    if (argument === "--") {
      optionsEnded = true;
      filling = undefined;
      continue;
    }
    if (isSource(argument)) return undefined;
    if (argument === "-j" || argument === "--json" || argument.startsWith("--json=")) {
      filling = undefined;
      const raw = argument.startsWith("--json=") ? argument.slice("--json=".length) : argv[++index];
      const parsed = raw === undefined || isSource(raw) ? null : parseObject(raw);
      if (!parsed) return undefined;
      merge(output, parsed);
      continue;
    }
    if (!argument.startsWith("--")) {
      if (argument.startsWith("-")) return undefined;
      if (filling ? !add(overrides, filling, argument) : !positional(argument)) return undefined;
      continue;
    }
    const equals = argument.indexOf("=");
    const name = argument.slice(2, equals < 0 ? undefined : equals);
    const inline = equals < 0 ? undefined : argument.slice(equals + 1);
    let leaf = leaves.find((candidate) => candidate.flag === name);
    const negative = !leaf && name.startsWith("no-");
    if (negative) leaf = leaves.find((candidate) => candidate.flag === name.slice(3));
    if (!leaf) return undefined;
    filling = undefined;
    if (leaf.schema.type === "boolean") {
      if (negative && inline !== undefined) return undefined;
      let raw = inline;
      if (raw === undefined && !negative && (argv[index + 1] === "true" || argv[index + 1] === "false")) {
        raw = argv[++index];
      }
      if (!add(overrides, leaf, raw ?? String(!negative))) return undefined;
      continue;
    }
    if (negative) return undefined;
    const raw = inline ?? argv[++index];
    if (raw === undefined || isSource(raw) || !add(overrides, leaf, raw)) return undefined;
    if (leaf.schema.type === "array") filling = leaf;
  }

  for (const { path } of leaves) {
    let value: unknown = overrides;
    for (const name of path) value = isObject(value) ? value[name] : undefined;
    if (value !== undefined) parentOf(output, path)[path[path.length - 1]] = value;
  }
  return output;
}

/**
 * Keys omp's validator renames or rebuilds (`"\\"action\\""`, `candidates[0].ref`),
 * and the trailing newlines it trims from values under path-like keys.
 */
const PATH_LIKE_KEYS = /^(?:path|paths|file|file_path|filePath|filepath|url|uri|title|label)$/;

function rewrittenByKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(rewrittenByKey);
  if (!isObject(value)) return false;
  return Object.entries(value).some(
    ([key, entry]) =>
      /^".*"$|\[\d+\]/s.test(key) ||
      (PATH_LIKE_KEYS.test(key) && [entry].flat().some((item) => typeof item === "string" && /[\r\n]$/.test(item))) ||
      rewrittenByKey(entry),
  );
}

/**
 * `value` as omp's pre-dispatch check hands it to the tool, or undefined when
 * omp would refuse it. Mirrors two of omp's repairs: a numeric string for a
 * number, and dropping an optional parameter given as null, "null", or an empty
 * string its schema rejects. Undeclared keys pass, as the schemas allow them.
 */
function settle(schema: JsonSchema, value: unknown): unknown {
  if (Array.isArray(schema.enum)) return schema.enum.includes(value) ? value : undefined;
  switch (schema.type) {
    case "string":
      return typeof value === "string" ? value : undefined;
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "number": {
      const numeric = typeof value === "string" && /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value.trim());
      const settled = numeric ? Number(value) : value;
      return Number.isFinite(settled) ? settled : undefined;
    }
    case "array": {
      if (!Array.isArray(value)) return undefined;
      const items = value.map((item) => settle(schema.items as JsonSchema, item));
      return items.includes(undefined) ? undefined : items;
    }
    case "object": {
      if (!isObject(value)) return undefined;
      const required = (schema.required as string[] | undefined) ?? [];
      const output = Object.assign(record(), value);
      for (const [name, child] of Object.entries((schema.properties as Record<string, JsonSchema> | undefined) ?? {})) {
        if (!Object.hasOwn(output, name)) continue;
        const given = output[name];
        const settled = settle(child, given);
        const omitted = given === null || given === "null" || (given === "" && settled === undefined);
        if (omitted && !required.includes(name)) delete output[name];
        else if (settled === undefined) return undefined;
        else output[name] = settled;
      }
      return required.every((name) => Object.hasOwn(output, name)) ? output : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The tool call `command` makes, when it is exactly one extension tool command
 * that omp would bind and dispatch; otherwise undefined.
 */
export function bashToolCommand(command: unknown): { toolName: string; input: JsonObject } | undefined {
  if (typeof command !== "string") return undefined;
  const words = bashWords(command);
  const name = words?.[0];
  // The words no longer show quoting, so the command text must begin with the
  // name: a quote opening or splitting it is refused.
  if (!words || !name || !Object.hasOwn(TOOL_COMMANDS, name) || !command.trimStart().startsWith(name)) return undefined;
  const parameters = TOOL_COMMANDS[name];
  const input = bindArguments(parameters, words.slice(1));
  // omp rejects a payload carrying its own parse-failure marker before the schema check.
  if (!input || Object.hasOwn(input, "__parseError") || rewrittenByKey(input)) return undefined;
  const settled = settle(parameters, input) as JsonObject | undefined;
  return settled && { toolName: name, input: settled };
}
