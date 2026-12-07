# Supervisor succession is token-fenced

Every registry pins its supervisor to the main session id recorded at `establish` and rejects any other main session; core `assertSupervisor` repeats that check inside every supervisor mutation. To let a fresh main session take over when the supervisor's context fills, the old supervisor writes a single-use succession token into the succession record of its supervisor chain; the fresh session claims it on its first turn, and from then on only the new session id is accepted. We chose this over relaxing the identity check (any main session may supervise) because that would let a stray or concurrent omp process seize a live implementation, which the session-identity checks exist to prevent.

## Considered Options

- **Relax the supervisor identity check.** Rejected: removes the fence against foreign main sessions.
- **Old supervisor keeps authority and drives the new session.** Rejected: two live main sessions, and the old one's context keeps growing.

## Consequences

- Owners live in the process that spawned them, so succession forces an owner handover for every running owner and the fresh supervisor issues each commit's launch; afterwards no owner is a child of the old process.
- Once the fresh session has claimed the token, the old session kills its own tmux pane. Succession requires tmux and fails outright without it.
- Supervisor authority is decided by one succession record per supervisor chain, not by the registries: registries only name the chain, so the claim is one locked write and a crash mid-succession cannot split them between two supervisors. Records live at `successions/<chain>/`, so independent chains on one coordination directory never collide.
- One supervisor resolver replaces the copied session id in `classifyCaller`, core `assertSupervisor` and the `status` session-file check. Registries without a chain keep their establishment session id as the authority until succession attaches them to a chain at term 1, which changes no authority.
- Any failure before the claim fails the whole succession: token revoked, prepared handovers cancelled, old supervisor keeps authority, no automatic retry.
- The token appears in the new pane's command line, in `ps` output and in the new session's transcript. Single use and the 120-second claim deadline limit that exposure; only its digest is stored.
