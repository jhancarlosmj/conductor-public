// What the Orca panel's demonstration and tests need of the Conductor beyond what the
// panel reads (ADR 0011): the writers that set up a clone as a tick would leave it. The
// journal's writer, FileStore, is among them: the panel reads the journal through
// `readJournal` alone (jhancarlosmj/conductor#26). The names of the runs and of their
// logs are in `panel-reads.ts`, since the panel lists a ticket's logs by them
// (jhancarlosmj/conductor#37). The demo writes
// each file the core has a writer for with that writer, so a change to a format reaches
// it (jhancarlosmj/conductor#21). The worker never loads this module; only the demo and
// the tests do, next to `panel-reads.ts`.
export { lockFileName } from './host-files.ts';
export { FileStore, journalFile } from './journal.ts';
export { acquireLock, identityOf, slotLock, ticketLock } from './lock.ts';
// The notes of a run, as the runner writes them from its session (jhancarlosmj/conductor#38).
export { runNotesWriter } from './run-notes.ts';
export { FileSandboxRuns, type SandboxRunStart, type Withdraw } from './sandbox-runs.ts';
export { tickSummary } from './tick-summary.ts';
// The tick's writer of the triage journal, for the proposals of the demo's issues that
// wait for triage (jhancarlosmj/conductor#59).
export { FileTriageJournal } from './triage-journal.ts';
// The brake's label, which the panel's triage writer refuses as a ready label: its test
// checks the writer's own copy against it (jhancarlosmj/conductor#59).
export { PAUSE_LABEL } from './brake.ts';
