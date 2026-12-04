/**
 * Stable per-session key for the supervisor poll's dedup memory.
 *
 * The session file is unique per session (the main agent id is not, S6); an
 * unpersisted session falls back to its session id. Kept in a leaf module so
 * every poll check can key its memory without importing the poller.
 */
import type { ExtensionContext } from "./host.ts";

export function sessionKey(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionFile() ?? `session:${ctx.sessionManager.getSessionId()}`;
}
