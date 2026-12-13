# Managed Orchestration

An omp main session keeps durable control over one long-running orchestrator subagent and its workers. This context names the roles in that control and the ways control passes between sessions.

## Roles

**Supervisor**:
The main session that established an implementation and holds authority over its registry.
_Avoid_: main, parent, controller

**Owner**:
The orchestrator subagent that works one implementation under the supervisor's mandate.
_Avoid_: orchestrator (when meaning the role), lead

## Owner continuity

**Handover**:
The transfer of one implementation from a tired owner to a fresh owner.
_Avoid_: handoff, relay, succession

**Generation**:
One owner's tenure on an implementation, numbered from 1 and advanced by each handover.
_Avoid_: term, epoch

## Supervisor continuity

**Succession**:
The transfer of supervisor authority from a tired main session to a fresh main session.
_Avoid_: supervisor handover, handoff, relay

**Term**:
One main session's tenure as supervisor, numbered from 1 within its supervisor chain and advanced by each succession.
_Avoid_: generation, epoch

**Supervisor chain**:
The line of terms that hold supervisor authority over a set of implementations, possibly empty (a plain session), recorded in one succession record.
_Avoid_: lineage, epoch

**Plain session**:
A main session that supervises no implementation and arms succession only when started with `OMP_SUCCESSION_PLAIN=1`; its attempts carry the plain brief form.
_Avoid_: solo session, standalone supervisor

**Succession brief**:
The document a fresh supervisor reads to take up the work of the supervisor it replaces.
_Avoid_: handoff doc, checkpoint

**Succession token**:
The single-use credential a fresh main session claims to become supervisor.
_Avoid_: launch token (owner-only)

**Succession scribe**:
The single-purpose agent that writes the succession brief for a supervisor whose term is ending.
_Avoid_: watcher, handoff agent, briefer

**Quiet point**:
A moment when the supervisor's turn has ended, no owner handover is prepared or committed, no establishment awaits its launch, no stop is still `stop_requested` or has a delivery still `sending`, and no running owner has workers. A `stopped` execution whose worker accounting is final does not block it, even without stop delivery evidence.
_Avoid_: idle, safe point
