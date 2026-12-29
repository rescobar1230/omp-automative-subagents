// Copied from the Claude Code provider extension's src/refusal-state.ts @ 874e241; keep in sync.
/**
 * Refusal state of a session, read from the entries of its branch
 * (`ctx.sessionManager.getBranch()`), never from free-text reason fields.
 * Host-free: no omp or Node I/O imports.
 */

/** 5.6 model id → its 5.5 model id. */
export const REFUSAL_PAIRS: Readonly<Record<string, string>> = {
	"claude-opus-5-6": "claude-opus-5-5",
	"claude-sonnet-5-6": "claude-sonnet-5-5",
};

/** One branch entry; only the fields the predicates read are inspected. */
export type BranchEntry = { type: string; [key: string]: unknown };

const PROVIDER_PREFIX = "claude-code/";

type Message = { role?: unknown; model?: unknown; stopReason?: unknown; stopDetails?: { type?: unknown } };

function messageOf(entry: BranchEntry): Message | undefined {
	return entry.type === "message" ? (entry.message as Message | undefined) : undefined;
}

const REFUSAL_TYPES: ReadonlySet<unknown> = new Set(["refusal", "sensitive"]);

export const isRefusalEntry = (entry: BranchEntry): boolean =>
	entry.type === "custom" &&
	entry.customType === "provider_refusal" &&
	REFUSAL_TYPES.has((entry.data as { stopType?: unknown } | undefined)?.stopType);

export function isRefusalReply(entry: BranchEntry): boolean {
	const message = messageOf(entry);
	return message?.role === "assistant" && message.stopReason === "error" && REFUSAL_TYPES.has(message.stopDetails?.type);
}

/** Model id of a `claude-code` selector, without its effort suffix. */
export function modelId(selector: unknown): string | undefined {
	if (typeof selector !== "string" || !selector.startsWith(PROVIDER_PREFIX)) return undefined;
	return selector.slice(PROVIDER_PREFIX.length).split(":", 1)[0];
}

/** Whether the branch's last run ended in a refusal. */
export function endedInRefusal(branch: readonly BranchEntry[]): boolean {
	const reply = branch.findLastIndex((entry) => messageOf(entry)?.role === "assistant");
	if (reply >= 0 && isRefusalReply(branch[reply]!)) return true;
	// A refused first turn may have no assistant message: count from the prompt instead.
	const since = reply >= 0 ? reply : branch.findLastIndex((entry) => messageOf(entry)?.role === "user");
	return branch.findLastIndex(isRefusalEntry) > since;
}

/** "On 5.5 because of a refusal": the pair the latest model_change moved along. */
export function refusalFallback(
	branch: readonly BranchEntry[],
): { from: string; to: string; madeBy: "omp" | "extension" } | undefined {
	const at = branch.findLastIndex((entry) => entry.type === "model_change");
	const change = branch[at];
	if (!change) return undefined;
	const to = modelId(change.model);
	const from = Object.keys(REFUSAL_PAIRS).find((model) => REFUSAL_PAIRS[model] === to);
	if (!to || !from) return undefined;

	// The extension's setModel looks like a user's choice; only its marker tells them apart.
	const marked = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === "refusal-fallback");
	if (marked > at) return { from, to, madeBy: "extension" };

	if (change.role !== "fallback") return undefined;
	if (modelId((change.fallback as { from?: unknown } | undefined)?.from) !== from) return undefined;
	const before = branch.slice(0, at);
	// Only the failed turn omp switched away from counts: a refusal older than the
	// last reply, prompt or model choice belongs to an earlier turn.
	const turn = before.findLastIndex(
		(entry) =>
			entry.type === "model_change" ||
			entry.type === "custom_message" ||
			messageOf(entry)?.role === "assistant" ||
			messageOf(entry)?.role === "user",
	);
	const refused = before.findLastIndex(isRefusalEntry) > turn;
	return refused ? { from, to, madeBy: "omp" } : undefined;
}

/** "Both models refused": origin is the 5.6 model that refused first. */
export function bothRefused(branch: readonly BranchEntry[]): { origin: string; model: string } | undefined {
	const fallback = refusalFallback(branch);
	if (!fallback || !endedInRefusal(branch)) return undefined;
	const at = branch.findLastIndex((entry) => entry.type === "model_change");
	const last = branch.slice(at + 1).findLast((entry) => isRefusalEntry(entry) || isRefusalReply(entry));
	if (!last) return undefined;
	// omp writes the refused 5.6 reply after the model_change, so the refusing model decides.
	const model = messageOf(last)?.model ?? (last.data as { model?: unknown } | undefined)?.model;
	return model === fallback.to ? { origin: fallback.from, model: fallback.to } : undefined;
}
