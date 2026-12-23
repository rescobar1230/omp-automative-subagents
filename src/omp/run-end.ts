/**
 * How a `task:subagent:lifecycle` frame ends a run, for every omp this
 * extension supports. 19.4.0 frames carry `started|completed|failed|aborted`;
 * 19.8.x types the same set as `SubagentRunEnd` (a turn the parent aborted or an
 * extension `close()` is reported `aborted` or `completed`, never `cancelled`).
 * `cancelled`/`canceled` are mapped to `aborted` anyway, because the extension
 * agent API and the tan fork use that word for the same event. A status outside
 * the known set is `unknown`: no handler may read it as an exit or a result.
 */
export type RunPhase = "started" | "completed" | "failed" | "aborted" | "unknown";

export function runPhase(status: string): RunPhase {
  switch (status) {
    case "started":
    case "completed":
    case "failed":
    case "aborted":
      return status;
    case "cancelled":
    case "canceled":
      return "aborted";
    default:
      return "unknown";
  }
}
