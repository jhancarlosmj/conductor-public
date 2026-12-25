# The journal stores each ticket record as an event log

Each ticket's journal file holds the events that happened to it, in order (an attempt, a failure, a verdict, the merge, the closing; `NewJournalEvent` in `src/journal.ts` lists every type), and the ticket record is replayed from them. We chose this over a snapshot rewritten on every event because the failure count must be derived from what happened rather than kept as a number that can drift, because an audit should read exactly what happened, and because new kinds of event (a question to a person, a rebase) then add an event type instead of another optional field.

## Consequences

- Records written before the log (a `failures` number, no `attempts`) are converted to events when read; there is no migration script.
- `FileJournal` still writes the whole file and renames it into place, so a tick that dies mid-write leaves the previous log.
