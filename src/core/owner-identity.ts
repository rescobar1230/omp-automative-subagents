/**
 * omp owner identity (port plan §6.3). Replaces pi's pane `SurfaceIdentity`:
 * an omp owner is identified by its agent id, its session file and the
 * per-runtime UUID minted at `session_start`, not by a pane.
 */
export interface OwnerIdentity {
  agentId: string;
  sessionFile: string;
  runtimeId: string;
}
