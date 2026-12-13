# Plain sessions succeed by opt-in, with a Checkpoint-form brief; arming drains the supervisor

A main session started with `OMP_SUCCESSION_PLAIN=1` that supervises no implementation arms succession at the threshold, or on `/succession`, exactly as a supervisor does: the attempt records `form: "plain"`, its scribe writes a brief with the eleven Checkpoint-note headings, and the fresh pane claims the chain and continues the Stage. The extension loads into every omp session on this machine, so a plain session arms only when the tmux launcher sets the exact value `1`; any other value, or unset, keeps today's refusal for a session that supervises nothing. A session that also supervises a registry keeps the managed path unchanged, with the five-section brief. Arming drains both forms: one steer tells the model to stop dispatching and end its turn, new dispatch is refused, and a turn still streaming 30 minutes after arming is aborted once. Running workers are never killed; succession still waits for them.

## Considered Options

- **Every main session in tmux arms.** Rejected: the extension loads into every omp session on this machine, so unrelated sessions would arm succession and write chains.
- **A per-session command arms.** Rejected: afishtant must arm without the model remembering to, and a forgotten command leaves the Stage to compaction.
- **Force owner handovers past running workers, or fail the attempt at the drain deadline.** Rejected: owners and workers are not forced, and a running worker only delays the quiet point.
- **One brief form for every attempt.** Rejected: a plain session has no implementations to snapshot or checkpoints to name, so its brief must read like a Checkpoint note.

## Consequences

- A superseded session, whose term a claim has moved, never arms again and logs nothing on its remaining ticks; `/succession` there says the session was superseded and names the chain, and the old pane is still killed once.
- A plain session with no persisted session file (`--no-session`) is refused at arming, with one warning per session: its scribe could neither read the transcript nor bind. A managed session with no session file keeps today's behaviour.
- The installed succession scribe must be the version that understands `Brief form: checkpoint`; without it every plain brief fails the Checkpoint-heading check.
- The plain form is fixed at arming from the registries the session scans, and `establish` is refused while armed, so a session cannot gain a registry between arming and the claim.
- `OMP_SUCCESSION_PLAIN=1` is forwarded to the fresh pane like every other `OMP_*` variable, so a plain successor arms again at its own threshold, on the same chain at the next term.
