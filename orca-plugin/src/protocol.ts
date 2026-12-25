// The panel <-> worker contract of the Conductor panel (jhancarlosmj/conductor#3),
// declared once: src/panel.tsx and src/worker.ts both read it. Every answer is plain
// JSON. The worker reads the tracker through `gh`, the clone's files, the tick log and,
// when Settings names the Conductor's launchd job, that job through `launchctl print` and
// its plist (src/launchd.ts), which it never loads or unloads; it writes three things: a person's comment on a ticket, ticket.comment (ADR 0013),
// the removal of needs-decision that hands a ticket back, ticket.handBack (ADR 0014), and
// the triage label a person picks for an issue that waits for triage, ticket.triage (ADR 0017).
// The requests themselves are declared to Orca in src/plugin-requests.ts.
import type {
  ActionsMinutesReading,
  SandboxRunDeclaration,
  TicketState,
  TriageLabel,
} from '#conductor/panel-reads.ts';

/**
 * A board column: the tickets the Conductor would launch (its isReady()), those with
 * the ready label it would not launch yet, and one column per state it writes.
 */
export type ColumnId = 'ready' | 'blocked' | TicketState;

export interface Link {
  readonly number: number;
  readonly url: string;
}

/** One ticket on the board. */
export interface Card {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  /** The ticket's branch: the journal's, or the one a launch would make. */
  readonly branch: string;
  /** When the ticket entered this column, in ms since the epoch; null when the tracker does not say. */
  readonly since: number | null;
  /** The state labels of a ticket in conflict; null when it carries at most one. */
  readonly conflict: readonly string[] | null;
  /** The ticket carries the pause label itself. */
  readonly braked: boolean;
  /** Open blockers of a ticket with the ready label. */
  readonly blockedBy: readonly number[];
  /** False when the tracker listed only part of its blockers. */
  readonly blockersComplete: boolean;
  /** Why the Conductor would refuse this ticket's record; null while it reads. */
  readonly recordProblem: string | null;
  /** The agent's question is open on the journal. */
  readonly openQuestion: boolean;
  /** Failures in a row, as the journal counts them. */
  readonly failures: number;
  readonly pullRequest: Link | null;
}

export interface Column {
  readonly id: ColumnId;
  readonly cards: readonly Card[];
}

/** The proposal the tick kept in the triage journal for an issue (ADR 0017). */
export interface TriageProposal {
  readonly label: TriageLabel;
  readonly reason: string;
  /** When the tick made it. */
  readonly at: string;
}

/**
 * An open issue that waits for a person's triage: it carries needs-triage and neither a
 * triage label nor a state label (jhancarlosmj/conductor#59).
 */
export interface AwaitingTriage {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  /** The journal's latest proposal; null when it holds none, or could not be read. */
  readonly proposal: TriageProposal | null;
  /** Why the journal could not be read; null when it could. */
  readonly proposalProblem: string | null;
}

/** The journal's reading of one issue's proposal, as the board gives it. */
export type ProposalReading = Pick<AwaitingTriage, 'proposal' | 'proposalProblem'>;

/** What the panel offers for triage. */
export interface TriageBoard {
  /** The four triage labels, in the core's order, each with its name on the tracker. */
  readonly labels: readonly { readonly label: TriageLabel; readonly name: string }[];
  /** By number. */
  readonly issues: readonly AwaitingTriage[];
}

export interface Board {
  readonly project: string;
  readonly repo: string;
  /** The pinned issue whose pause label stops the whole Conductor, and whether it carries it. */
  readonly brake: { readonly global: boolean; readonly pinnedIssue: Link };
  readonly columns: readonly Column[];
  /** The issues that wait for triage, beside the board's tickets (jhancarlosmj/conductor#59). */
  readonly triage: TriageBoard;
  /** When the worker read the tracker, in ms since the epoch. */
  readonly readAt: number;
}

/** One event of a ticket's journal, as the detail shows it. */
export interface TimelineEntry {
  /** The journal's stamp; null for an event of a record older than the event log. */
  readonly at: string | null;
  readonly type: string;
  readonly title: string;
  readonly tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  readonly sha: string | null;
  readonly details: readonly string[];
  /** The count of failures in a row once this event is applied. */
  readonly failures: number;
}

export interface TicketDetail {
  readonly number: number;
  readonly url: string;
  readonly branch: string | null;
  readonly sessionId: string | null;
  readonly pullRequest: Link | null;
  readonly failures: number;
  /** How many failures in a row send the ticket to needs-decision. */
  readonly maxFailures: number;
  readonly entries: readonly TimelineEntry[];
  /** Why the journal stopped being read: an event that breaks one of its invariants. */
  readonly problem: string | null;
  /** The logs of the ticket's runs that are there, named from its journal (jhancarlosmj/conductor#37). */
  readonly logs: readonly RunLog[];
  /** The ticket as the tracker holds it now, or why it could not be read (jhancarlosmj/conductor#36). */
  readonly issue: Answer<TicketIssue>;
}

/** What the detail shows of a ticket from the tracker. */
export interface TicketIssue {
  readonly title: string;
  /** Its one state label; null with none, or with two. */
  readonly state: TicketState | null;
  /** The state labels of a ticket in conflict; null when it carries at most one. */
  readonly conflict: readonly string[] | null;
  /**
   * Why it waits for a decision: the Conductor's last comment, without mark or footer.
   * Null outside needs-decision, where the thread is not read, and when the Conductor
   * wrote no comment on the ticket.
   */
  readonly decisionReason: string | null;
}

/**
 * A log of one of a ticket's runs: the agent's, which holds every run on its branch, or
 * a reviewer's of the latest sha reviewed. Its text is read with ticket.log.
 */
export type RunLog =
  | {
      /** The file's name in the clone's run logs. */
      readonly name: string;
      readonly role: 'agent';
    }
  | {
      readonly name: string;
      readonly role: 'reviewer';
      /** The path reviewer or release reviewer, as its log's name spells it. */
      readonly reviewer: string;
      /** The sha the reviewer reviewed. */
      readonly sha: string;
    };

/** A sandbox run going on now, as the host declared it (ADR 0010). */
export interface SandboxRun {
  /** The ticket it is for; null for a store fill or a check of the git hooks. */
  readonly ticket: number | null;
  readonly role: SandboxRunDeclaration['role'];
  /** The path reviewer or release reviewer; null for every other role. */
  readonly reviewer: string | null;
  /** The sha its clone held as it started. */
  readonly sha: string;
  /** The name of its log in the clone's run logs; null for a role that writes none. */
  readonly log: string | null;
  /** When its run started, as the host declared it. */
  readonly startedAt: string;
  /** When its log last changed, or else when it started, in ms since the epoch. */
  readonly updatedAt: number;
  /**
   * The session the Conductor's record knows for the ticket's agent: the one a resume
   * continues. Null for a reviewer: Sandcastle writes no session in a run's log, and the
   * Conductor keeps none for a review.
   */
  readonly sessionId: string | null;
  /** The end of its log, from the start of its run; empty with no log. */
  readonly tail: string;
  /** What its run told, without its commands; null with no notes of that run (jhancarlosmj/conductor#38). */
  readonly notes: string | null;
}

/**
 * The latest run of a log, cut as the live view cuts it, and its notes: what the agent or
 * reviewer told in that run, without its commands (jhancarlosmj/conductor#38). The notes
 * are null for a run that has none, as one from before them, so the panel shows the log.
 */
export interface RunText {
  readonly log: string;
  readonly notes: string | null;
}

/** One line of a tick's summary, as the tick printed it. */
export interface SummaryLine {
  readonly text: string;
  /**
   * The move it records, read with the core's own reader, so the panel can say where the
   * ticket is now (jhancarlosmj/conductor#43); null for every other line.
   */
  readonly move: { readonly ticket: number; readonly state: TicketState } | null;
}

/** What the tick log says of the latest tick. */
export interface LastTick {
  /**
   * When the latest tick ended, in ms since the epoch, from its `Tick ended` line; null
   * for a log with none. Not when the log last changed: a tick at work prints progress
   * that moves nothing on the tracker (jhancarlosmj/conductor#35).
   */
  readonly at: number | null;
  /** A live tick holds the lock of a ticket: it is working on one now. */
  readonly running: boolean;
  /** The summary lines of the latest finished tick: what it moved, or that nothing was ready. */
  readonly summary: readonly SummaryLine[];
  /** What a tick printed after that summary, while it runs. */
  readonly progress: readonly string[];
  /**
   * What the latest tick read of the Actions minutes, or why it could not; null when it
   * read none, as for a project with no budget of them (jhancarlosmj/conductor#47).
   */
  readonly actionsMinutes: ActionsMinutesReading | null;
  /** The tickets whose pull request the latest tick held back for the minutes. */
  readonly heldForMinutes: readonly number[];
  /**
   * The minutes read leave fewer than the reserve, as the core's isShort says: no pull
   * request opens, whether or not the latest tick had one to hold back.
   */
  readonly actionsMinutesShort: boolean;
}

/**
 * What `launchctl print` says of the Conductor's job, named in Settings
 * (jhancarlosmj/conductor#47). The panel only reads it: it never loads or unloads the job.
 */
export interface LaunchdJob {
  readonly label: string;
  /** launchd has the job: it starts a tick every interval. */
  readonly loaded: boolean;
  /** The job's StartInterval, as launchd prints it; null when it gives none. */
  readonly intervalSeconds: number | null;
  /**
   * The job is an old one, which runs src/main.ts of a checkout and no longer ticks, as
   * launchd loaded it or, when it has not, as its plist says: `conductor doctor` says how
   * to rewrite it (jhancarlosmj/conductor#78).
   */
  readonly oldJob: boolean;
}

/** What changes while a panel watches: read from the clone and the tick log alone. */
export interface Live {
  /** Changes whenever anything below may have changed. */
  readonly version: string;
  readonly runs: readonly SandboxRun[];
  readonly slots: { readonly used: number; readonly cap: number };
  /**
   * The host's slots, which every project on the host shares, as a live tick of any of them
   * holds them out of the cap in `~/.conductor/host.json` (jhancarlosmj/conductor#51); null
   * when the host sets no cap.
   */
  readonly hostSlots: { readonly used: number; readonly cap: number } | null;
  readonly lastTick: LastTick | null;
  /** What launchd says of the job; null with no job named in Settings, or none could be read. */
  readonly launchd: LaunchdJob | null;
  /**
   * Each ticket's journal stamp, by its number: one changes when that ticket's journal
   * does. The board is read again when any changes, the open detail only when its own
   * does (jhancarlosmj/conductor#35).
   */
  readonly journals: { readonly [ticket: number]: string };
  /** The Conductor's code changed since the worker loaded it: the plugin needs a restart. */
  readonly codeChanged: boolean;
}

/**
 * The Conductor's code the worker loaded, for checking from outside the worker which files
 * ask for a restart (jhancarlosmj/conductor#28). The panel does not read it.
 */
export interface LoadedCode {
  /** The checkout the worker loaded `src/panel-reads.ts` from. */
  readonly root: string;
  /** The files of its `src/` the worker loaded, relative to it, sorted. */
  readonly codeFiles: readonly string[];
  /** One of `codeFiles` changed since the worker loaded it. */
  readonly codeChanged: boolean;
}

/**
 * A project of the Conductor's checkout, as the panel's picker lists it
 * (jhancarlosmj/conductor#48): one `projects/<file>.json`, loaded only to say whether it is
 * valid. Nothing of it is read from GitHub.
 */
export interface ProjectChoice {
  /** The absolute path of its configuration, the value `projectConfig` takes. */
  readonly path: string;
  /** Its file name in `projects/`. */
  readonly file: string;
  /** The `name` its configuration gives; null when it does not load. */
  readonly name: string | null;
  /** Why its configuration does not load; null when it does. */
  readonly problem: string | null;
  /**
   * When its last tick ended and whether one is at work, from its tick log: the one
   * Settings name for the chosen project, else the one its launchd job writes. Null when
   * it does not load or has no tick log.
   */
  readonly lastTick: Pick<LastTick, 'at' | 'running'> | null;
  /**
   * What launchd says of its job: the one Settings name for the chosen project, else the
   * one `conductor init` names for it, asked only when that job's plist is there. Null when
   * there is no job to ask about, or launchd could not be read.
   */
  readonly launchd: LaunchdJob | null;
}

/** The projects of the host, `example.json` left out (jhancarlosmj/conductor#69). */
export interface ProjectListing {
  /** The folder listed: `~/.conductor/projects/`, outside any checkout. */
  readonly folder: string;
  /** By file name. */
  readonly projects: readonly ProjectChoice[];
}

/** A ticket's conversation on GitHub (jhancarlosmj/conductor#39). */
export interface Conversation {
  /** The issue on GitHub, where the conversation can be read and answered too. */
  readonly url: string;
  /** The issue's body first, then its comments in the order GitHub gives them. */
  readonly posts: readonly Post[];
}

/** The issue's body or one of its comments. */
export interface Post {
  readonly kind: 'issue' | 'comment';
  /** The GitHub login; null for an account that no longer exists. */
  readonly author: string | null;
  /** When it was written; null when GitHub does not say. */
  readonly at: string | null;
  /** Its Markdown, without the Conductor's mark and footer. */
  readonly body: string;
  /** The Conductor wrote it: it carried the mark. */
  readonly fromConductor: boolean;
}

/** An answer, or what kept the worker from giving it. */
export type Answer<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: string };

/**
 * What handing a ticket back gave (jhancarlosmj/conductor#40). A failure says whether the
 * person's comment was already posted: it then stays on GitHub with the label still on, and
 * sending it again would post it twice.
 */
export type HandBackAnswer =
  | { readonly ok: true; readonly value: null }
  | { readonly ok: false; readonly problem: string; readonly posted: boolean };

/**
 * What putting a triage label gave (jhancarlosmj/conductor#59). As for a hand-back, a failure
 * says whether the person's comment was already posted.
 */
export type TriageAnswer = HandBackAnswer;
