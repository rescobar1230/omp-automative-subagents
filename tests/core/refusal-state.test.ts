import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { type BranchEntry, bothRefused, endedInRefusal, refusalFallback } from "../../src/core/refusal-state.ts";

// Trimmed session branches written by real omp 19.8.11 against a fake upstream.
const FIXTURES = new URL("../fixtures/refusal-state/", import.meta.url);

function load(name: string): BranchEntry[] {
	return readFileSync(new URL(`${name}.jsonl`, FIXTURES), "utf8").trim().split("\n").map((line) => JSON.parse(line) as BranchEntry);
}

type Expected = { ended: boolean; fallback: "opus" | "sonnet" | null; madeBy?: "extension"; both?: true };

const QUIET: Expected = { ended: false, fallback: null };
const OPUS: Expected = { ended: false, fallback: "opus" };
const SONNET: Expected = { ended: false, fallback: "sonnet" };
const OPUS_DOUBLE: Expected = { ended: true, fallback: "opus", both: true };
const SONNET_DOUBLE: Expected = { ended: true, fallback: "sonnet", both: true };
const EXTENSION: Expected = { ended: false, fallback: "opus", madeBy: "extension" };
const UNSWITCHED: Expected = { ended: true, fallback: null };

const CASES: Record<string, Expected> = {
	"print-opus-529": QUIET,
	"print-opus-double": OPUS_DOUBLE,
	"print-opus-doubletext": OPUS_DOUBLE,
	"print-opus-pre": OPUS,
	"print-opus-re": OPUS,
	"print-opus-text": OPUS,
	"print-opus-texttool": OPUS,
	"print-opus-tool": OPUS,
	"print-opus-toolinvalid": OPUS,
	"print-opus-toolopen": OPUS,
	"print-sonnet-529": QUIET,
	"print-sonnet-double": SONNET_DOUBLE,
	"print-sonnet-doubletext": SONNET_DOUBLE,
	"print-sonnet-pre": SONNET,
	"print-sonnet-re": SONNET,
	"print-sonnet-text": SONNET,
	"print-sonnet-texttool": SONNET,
	"print-sonnet-tool": SONNET,
	"print-sonnet-toolinvalid": SONNET,
	"print-sonnet-toolopen": SONNET,
	"print-text-both": OPUS,
	prof: QUIET,
	"rpc-new-plain.1": OPUS,
	"rpc-new-plain.2": QUIET,
	"rpc-new-rec.1": OPUS,
	"rpc-new-rec.2": QUIET,
	"rpc-text-omp": UNSWITCHED,
	"sub-opus-double": QUIET,
	"sub-opus-double.Kid": SONNET_DOUBLE,
	"sub-opus-double.midrun": { ended: true, fallback: "sonnet" },
	"sub-opuskid": QUIET,
	"sub-opuskid.Kid": OPUS,
	"sub-text": QUIET,
	"sub-text.Kid": SONNET,
	"tui-pre-both": OPUS,
	"tui-pre-omp": OPUS,
	"tui-rec": EXTENSION,
	"tui-text-both": EXTENSION,
	"tui-text-omp": UNSWITCHED,
};

for (const [name, expected] of Object.entries(CASES)) {
	test(`reads the ${name} branch`, () => {
		const branch = load(name);
		const from = `claude-${expected.fallback}-5-6`;
		const to = `claude-${expected.fallback}-5-5`;

		assert.equal(endedInRefusal(branch), expected.ended);
		assert.deepEqual(refusalFallback(branch), expected.fallback ? { from, to, madeBy: expected.madeBy ?? "omp" } : undefined);
		assert.deepEqual(bothRefused(branch), expected.both ? { origin: from, model: to } : undefined);
	});
}

test("reads \"both refused\" in exactly the five double-refusal sessions", () => {
	const names = readdirSync(FIXTURES).map((file) => file.replace(/\.jsonl$/, ""));
	assert.deepEqual(names.filter((name) => bothRefused(load(name))).sort(), [
		"print-opus-double",
		"print-opus-doubletext",
		"print-sonnet-double",
		"print-sonnet-doubletext",
		"sub-opus-double.Kid",
	]);
});

// Sequences the spike did not produce.
const user: BranchEntry = { type: "message", message: { role: "user" } };

function reply(model: string, stopDetails?: string): BranchEntry {
	const stop = stopDetails ? { stopReason: "error", stopDetails: { type: stopDetails } } : { stopReason: "stop" };
	return { type: "message", message: { role: "assistant", model, ...stop } };
}

function refusal(model: string, stopType = "refusal"): BranchEntry {
	return { type: "custom", customType: "provider_refusal", data: { stopType, model } };
}

function change(model: string, extra: Record<string, unknown> = { role: "default" }): BranchEntry {
	return { type: "model_change", model: `claude-code/${model}`, ...extra };
}

const marker: BranchEntry = { type: "custom", customType: "refusal-fallback", data: { from: "claude-code/claude-opus-5-6" } };
const start = change("claude-opus-5-6");
const ompSwitch = change("claude-opus-5-5", { role: "fallback", fallback: { from: "claude-code/claude-opus-5-6:high" } });
const extensionSwitch = [refusal("claude-opus-5-6"), change("claude-opus-5-5"), marker];

test("counts a refusal or sensitive stop on the last assistant message only", () => {
	assert.equal(endedInRefusal([user, reply("claude-opus-5-6", "refusal")]), true);
	assert.equal(endedInRefusal([user, reply("claude-opus-5-6", "sensitive")]), true);
	assert.equal(endedInRefusal([user, reply("claude-opus-5-6"), user, refusal("claude-opus-5-6", "sensitive")]), true);
	assert.equal(endedInRefusal([user, reply("claude-opus-5-6", "other")]), false);
	assert.equal(endedInRefusal([user, refusal("claude-opus-5-6"), reply("claude-opus-5-5")]), false);
	assert.equal(endedInRefusal([refusal("claude-opus-5-6"), user]), false);
});

test("finds no refusal fallback for a model the user or an outage chose", () => {
	assert.equal(refusalFallback([start, user, reply("claude-opus-5-6"), user, change("claude-opus-5-5")]), undefined);
	// The user picks the 5.5 model by hand after an unswitched refusal.
	assert.equal(refusalFallback([start, user, refusal("claude-opus-5-6"), change("claude-opus-5-5")]), undefined);
	// A refusal answered before the outage switch does not explain it.
	assert.equal(refusalFallback([start, user, refusal("claude-opus-5-6"), reply("claude-opus-5-6"), user, ompSwitch]), undefined);
	// A switch to a model that is not the pair.
	assert.equal(refusalFallback([start, user, refusal("claude-opus-5-6"), change("claude-sonnet-5-5", { role: "fallback", fallback: { from: "claude-code/claude-opus-5-6" } })]), undefined);
	// A later model change supersedes the fallback.
	assert.equal(refusalFallback([start, user, ...extensionSwitch, change("claude-fable-5")]), undefined);
	assert.equal(refusalFallback([start, user, ...extensionSwitch, change("claude-opus-5-5")]), undefined);
});

test("reads a double refusal after an extension switch, not after an outage switch", () => {
	const refused = [refusal("claude-opus-5-5"), reply("claude-opus-5-5", "refusal")];
	assert.deepEqual(bothRefused([start, user, ...extensionSwitch, ...refused]), { origin: "claude-opus-5-6", model: "claude-opus-5-5" });
	assert.equal(bothRefused([start, user, ompSwitch, ...refused]), undefined);
});

test("does not take an earlier turn's refusal as the cause of a later outage switch", () => {
	const refused55 = [refusal("claude-opus-5-5"), reply("claude-opus-5-5", "refusal")];
	const picked = [change("claude-opus-5-5"), user, ...refused55, change("claude-opus-5-6")];
	assert.equal(refusalFallback([...picked, user, ompSwitch]), undefined);
	assert.equal(bothRefused([...picked, user, ompSwitch, ...refused55]), undefined);
	// No model choice in between: the newer prompt alone separates the refusal from the switch.
	assert.equal(refusalFallback([start, user, refusal("claude-opus-5-6"), user, ompSwitch]), undefined);
});
