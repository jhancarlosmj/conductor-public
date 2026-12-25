// What the Orca panel reads of the Conductor, and nothing more (ADR 0011). The panel's
// worker loads this module alone from the checkout, so it replays the journal, reads the
// labels, maps each issue to a ticket, decides what is ready and validates the
// configuration and names each run's log exactly as the ticks do, without bringing in the review, the tracker's
// writes or a run site.
// `panel-reads.test.ts` fails if what this module loads reaches any of them.
export { isBraked } from './brake.ts';
export { loadConfig, slotsOf, type ProjectConfig } from './config.ts';
export {
  agentRunName,
  hostConfigFile,
  hostFolder,
  hostLocksDir,
  isOldJob,
  journalDir,
  launchAgentsDir,
  launchdLabel,
  locksDir,
  logsDir,
  projectsFolder,
  reviewBranch,
  reviewerRunName,
  RUN_NOTES_STOPPED,
  RUN_STARTED,
  runLogFileName,
  runNotesFileName,
  runNotesPath,
  sandboxRunsDir,
  summaryPrefix,
  TICK_ENDED,
  tickLogPath,
  triageJournalDir,
} from './host-files.ts';
export {
  applyEvent,
  JournalInvariantError,
  readJournal,
  replay,
  type JournalEvent,
  type TicketRecord,
} from './journal.ts';
// The triage labels and the proposal the tick kept for an issue, read from the triage
// journal, never from the Conductor's comment (ADR 0017, jhancarlosmj/conductor#59).
export {
  NEEDS_TRIAGE,
  TRIAGE_LABELS,
  triageLabelName,
  triageLabelNames,
  type TriageLabel,
} from './labels.ts';
export { readTriageProposal, type ProposalEntry } from './triage-journal.ts';
// How two label names compare, as GitHub does, regardless of case (jhancarlosmj/conductor#65):
// the board, the timelines, the triage writer and the demo's stand-in gh compare as the tick does.
export { hasLabel, inNamespace, labelKey, sameLabel } from './label-names.ts';
// The release reviewer's name, for naming its log: the policy refuses it to a path reviewer.
export { RELEASE_REVIEWER } from './policy.ts';
export { readDeclaredLogs, readSandboxRuns, type SandboxRunDeclaration } from './sandbox-runs.ts';
// The reader of the moves a tick's summary records, beside the line's one writer
// (jhancarlosmj/conductor#43).
export { summaryMoveOf } from './tick-summary.ts';
// And of the Actions minutes the tick read, and the tickets it held for them
// (jhancarlosmj/conductor#47): the panel asks GitHub nothing of them.
export { summaryActionsMinutesOf, summaryHeldForMinutesOf } from './tick-summary.ts';
export { isShort, type ActionsMinutesRead, type ActionsMinutesReading } from './actions-minutes.ts';
export {
  branchName,
  isConflict,
  isReady,
  MAX_FAILURES,
  TICKET_STATES,
  type TicketState,
} from './ticket.ts';
// Which comments are the Conductor's, as the tick tells them: by the App, or by the mark
// before the project's first tick as the App, which the host keeps (jhancarlosmj/conductor#63).
export { appRecordPath, readConductorAuthors } from './app-record.ts';
export {
  CONDUCTOR_FOOTER,
  CONDUCTOR_MARK,
  commentsPath,
  conductorComment,
  GitHubIssues,
  unmarked,
  type ConductorAuthors,
  type Issue,
  type IssueThread,
} from './trackers/github-issues.ts';
