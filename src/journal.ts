// The local journal: per ticket, the events that happened to it,
// in order, and the ticket record replayed from them (ADR 0001). It lives on
// the host, outside every run's clone, so neither an agent nor a tracker comment
// can change it, and it stays after the ticket's cleanup for a later audit.
// Only the journal builds a record: the rest of the Conductor records events
// and reads the record that comes back. An event that breaks an invariant is a
// bug of the Conductor, and throws JournalInvariantError before anything is
// written. A merged ticket's closing ends as done, or handed over to a person
// who moved the ticket since; until then the journal lists it as unfinished,
// for a tick to take up again however the last one stopped. A question the
// agent asked stays open on the record until its answer, which resets the
// count of failures, as a person's hand-back with comments does
// (jhancarlosmj/conductor#31). A base advance stays on the record until the next
// launch, with whether an attempt followed it, so the review can tell a
// rebase that failed from a base that moved again. The pull request
// checks stay pending on the record while its GO stands, with when they
// started, so a later tick reads them without reviewing again (#2).
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClosingRequest } from './closing-report.ts';
import type { AnswerComment, OpenQuestion, Question } from './question.ts';
import type { Verdict } from './verdict.ts';

/** One run of the agent: a launch, or a resume after a failure or an answer. */
interface AttemptEvent {
  readonly type: 'attempt';
  readonly kind: 'launch' | 'resume';
  readonly branch: string;
  readonly sessionId?: string;
  /** The commit the agent ended on, when it made any. */
  readonly sha?: string;
  readonly completed: boolean;
  /** The agent's closing report as it gave it; absent when it gave none. */
  readonly report?: unknown;
  /** What the report had to cover; absent in records older than the event log. */
  readonly closingRequest?: ClosingRequest;
}

/** A verdict step that sends the ticket back to the agent, and why. */
interface FailureEvent {
  readonly type: 'failure';
  readonly summary: string;
  readonly reasons: readonly string[];
}

interface VerdictEvent {
  readonly type: 'verdict';
  readonly sha: string;
  /** GO or STOP, or INVALID when the output did not match the schema. */
  readonly verdict: Verdict['verdict'] | 'INVALID';
  readonly reasons: readonly string[];
}

/** A path reviewer's report on one commit. */
interface PathReviewEvent {
  readonly type: 'path-review';
  readonly sha: string;
  readonly reviewer: string;
  /** False when its output did not match the schema. */
  readonly valid: boolean;
  /** The defects it found; for an output outside the schema, the problem, as one defect. */
  readonly defects: readonly string[];
}

interface PullRequestEvent {
  readonly type: 'pull-request';
  readonly number: number;
  readonly sha: string;
}

/** The pull request of the GO on `sha` is open, and its checks are awaited before the merge. */
interface ChecksPendingEvent {
  readonly type: 'checks-pending';
  readonly sha: string;
}

interface MergedEvent {
  readonly type: 'merged';
  readonly sha: string;
}

interface WikiCommitEvent {
  readonly type: 'wiki-commit';
  readonly sha: string;
}

interface ClosedEvent {
  readonly type: 'closed';
}

/** The closing ended: the ticket is in agent:done. */
interface DoneEvent {
  readonly type: 'done';
}

/** A person moved the merged ticket before its closing ended: it is theirs now. */
interface HandedOverEvent {
  readonly type: 'handed-over';
}

/** The agent ended its attempt with a question to a person, recorded after that attempt. */
interface QuestionEvent extends Question {
  readonly type: 'question';
}

/**
 * The person's answer to the open question, recorded once the resume it
 * started has run, before that resume's attempt.
 */
interface AnswerEvent {
  readonly type: 'answer';
  readonly comments: readonly AnswerComment[];
}

/**
 * A person handed back a ticket that waited for a decision with the agent's
 * commit on its branch, and no question open: their comments since are an
 * answer, recorded once the resume they started has run, before that
 * resume's attempt (jhancarlosmj/conductor#31).
 */
interface HandBackEvent {
  readonly type: 'hand-back';
  readonly comments: readonly AnswerComment[];
}

/**
 * The base branch on origin moved on from `from` to `to`, so the agent's
 * commit no longer sits on top of it, and the agent is resumed to rebase.
 */
interface BaseAdvancedEvent {
  readonly type: 'base-advanced';
  /** Where the agent's commit left the base. */
  readonly from: string;
  /** The base the agent is to rebase onto. */
  readonly to: string;
}

/** What a caller records; the journal stamps the time. */
export type NewJournalEvent =
  | AttemptEvent
  | FailureEvent
  | VerdictEvent
  | PathReviewEvent
  | PullRequestEvent
  | ChecksPendingEvent
  | MergedEvent
  | WikiCommitEvent
  | ClosedEvent
  | DoneEvent
  | HandedOverEvent
  | QuestionEvent
  | AnswerEvent
  | HandBackEvent
  | BaseAdvancedEvent;

/** An event as the journal keeps it. `at` is null when a record older than the event log did not say. */
export type JournalEvent = NewJournalEvent & { readonly at: string | null };

export interface AttemptEntry {
  readonly at: string | null;
  readonly kind: AttemptEvent['kind'];
  readonly sessionId?: string;
  readonly sha?: string;
  readonly completed: boolean;
}

export interface VerdictEntry {
  readonly at: string | null;
  readonly sha: string;
  readonly verdict: VerdictEvent['verdict'];
  readonly reasons: readonly string[];
}

export interface PathReviewEntry {
  readonly at: string | null;
  readonly sha: string;
  readonly reviewer: string;
  readonly valid: boolean;
  readonly defects: readonly string[];
}

/** A base advance as the record keeps it, until the next launch. */
export interface BaseAdvanceEntry {
  readonly at: string | null;
  readonly from: string;
  readonly to: string;
  /** True once an attempt followed the advance: the agent had its chance to rebase. */
  readonly resumed: boolean;
}

/** The pull request opened, or taken over, for the GO on `sha`. */
export interface ApprovedPullRequest {
  readonly pullRequest: number;
  readonly sha: string;
}

/** The pull request checks awaited on the approved sha, while its GO stands. */
export interface ChecksPendingEntry extends ApprovedPullRequest {
  /** When the Conductor started waiting for them: the stamp of the checks-pending event. */
  readonly at: string | null;
}

/** What the journal knows about one ticket, replayed from its events. */
export interface TicketRecord {
  readonly branch: string;
  readonly sessionId?: string;
  /** The last commit the agent made, the only one the Conductor will review. */
  readonly sha?: string;
  /** Failures in a row since the ticket was last launched or its question answered. */
  readonly failures: number;
  /** Every run of the agent, oldest first. */
  readonly attempts: readonly AttemptEntry[];
  readonly verdicts: readonly VerdictEntry[];
  /** Every path reviewer's report, oldest first. */
  readonly pathReviews: readonly PathReviewEntry[];
  /** The sha the latest verdict passed with GO, while no failure or attempt came after it. */
  readonly approvedSha?: string;
  /** The closing report of the last attempt, as the agent gave it. */
  readonly report?: unknown;
  /** What the last attempt's report had to cover. */
  readonly closingRequest?: ClosingRequest;
  readonly pullRequest?: number;
  /** The sha the latest pull request event opened it, or took it over, for. */
  readonly pullRequestSha?: string;
  /** The checks of the pull request, awaited on `approvedSha`. */
  readonly checksPending?: ChecksPendingEntry;
  /** The sha merged, once the merge succeeded. */
  readonly mergedSha?: string;
  /** The wiki commit the agent's patch became. */
  readonly wikiCommit?: string;
  readonly closedAt?: string;
  /** How the closing ended; absent while it has not. */
  readonly finished?: 'done' | 'handed-over';
  /** The agent's question while no answer has closed it. */
  readonly question?: OpenQuestion;
  /** The latest base advance since the last launch. */
  readonly baseAdvance?: BaseAdvanceEntry;
}

/** An event the Conductor should never have recorded: a bug, not a failure of the ticket. */
export class JournalInvariantError extends Error {
  override name = 'JournalInvariantError';
  readonly ticket: number;
  readonly event: JournalEvent;
  readonly invariant: string;

  constructor(ticket: number, event: JournalEvent, invariant: string) {
    super(`#${ticket}: the journal refuses a ${event.type} event: ${invariant}`);
    this.ticket = ticket;
    this.event = event;
    this.invariant = invariant;
  }
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * The record after `event`. Pure: the same record and event always give the
 * same result, and the record passed in is never changed.
 */
export const applyEvent = (
  ticket: number,
  record: TicketRecord | null,
  event: JournalEvent,
): TicketRecord => {
  const refuse = (invariant: string): never => {
    throw new JournalInvariantError(ticket, event, invariant);
  };

  if (event.type === 'attempt') {
    if (record?.mergedSha) refuse(`no attempt after the merge of ${record.mergedSha}`);
    if (event.kind === 'resume' && record?.question) {
      refuse('a resume while the question is open needs its answer first');
    }
    const entry: AttemptEntry = {
      at: event.at,
      kind: event.kind,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(event.sha ? { sha: event.sha } : {}),
      completed: event.completed,
    };
    // A launch starts the record again; only the history of attempts and reviews stays.
    const kept = event.kind === 'resume' ? record : null;
    const sessionId = event.sessionId ?? kept?.sessionId;
    const sha = event.sha ?? kept?.sha;
    return {
      branch: event.branch,
      ...(sessionId ? { sessionId } : {}),
      ...(sha ? { sha } : {}),
      failures: kept?.failures ?? 0,
      attempts: [...(record?.attempts ?? []), entry],
      verdicts: record?.verdicts ?? [],
      pathReviews: record?.pathReviews ?? [],
      ...(event.report === undefined ? {} : { report: event.report }),
      ...(event.closingRequest ? { closingRequest: event.closingRequest } : {}),
      ...(kept?.baseAdvance ? { baseAdvance: { ...kept.baseAdvance, resumed: true } } : {}),
    };
  }

  if (!record) {
    if (event.type === 'verdict') return refuse('a verdict needs an sha, and there is no attempt');
    if (event.type === 'path-review') {
      return refuse('a path review needs an sha, and there is no attempt');
    }
    return refuse(`a ${event.type} needs an attempt before it`);
  }
  const next: Mutable<TicketRecord> = { ...record };

  switch (event.type) {
    case 'failure':
      next.failures = record.failures + 1;
      delete next.approvedSha;
      delete next.checksPending;
      return next;
    case 'verdict': {
      if (!record.sha) return refuse('a verdict needs an sha, and the agent made no commit');
      const entry: VerdictEntry = {
        at: event.at,
        sha: event.sha,
        verdict: event.verdict,
        reasons: event.reasons,
      };
      next.verdicts = [...record.verdicts, entry];
      if (event.verdict === 'GO') next.approvedSha = event.sha;
      else delete next.approvedSha;
      if (record.checksPending?.sha !== next.approvedSha) delete next.checksPending;
      return next;
    }
    case 'path-review': {
      if (!record.sha) return refuse('a path review needs an sha, and the agent made no commit');
      if (event.sha !== record.sha) {
        return refuse(`a path review reviews the agent's ${record.sha}, not ${event.sha}`);
      }
      const entry: PathReviewEntry = {
        at: event.at,
        sha: event.sha,
        reviewer: event.reviewer,
        valid: event.valid,
        defects: event.defects,
      };
      next.pathReviews = [...record.pathReviews, entry];
      return next;
    }
    case 'pull-request':
      if (record.approvedSha !== event.sha) {
        return refuse(`a pull request needs a GO on ${event.sha}, with no failure since`);
      }
      next.pullRequest = event.number;
      next.pullRequestSha = event.sha;
      return next;
    case 'checks-pending':
      if (record.mergedSha)
        return refuse(`no checks pending after the merge of ${record.mergedSha}`);
      if (record.pullRequest === undefined) return refuse('checks pending need a pull request');
      if (record.approvedSha !== event.sha) {
        return refuse(`checks pending need a GO on ${event.sha}, with no failure since`);
      }
      next.checksPending = { at: event.at, sha: event.sha, pullRequest: record.pullRequest };
      return next;
    case 'merged': {
      if (record.pullRequest === undefined) return refuse('the merge needs a pull request');
      if (record.approvedSha !== event.sha) {
        return refuse(
          `the merge merges ${record.approvedSha ?? 'the sha reviewed'}, not ${event.sha}`,
        );
      }
      next.mergedSha = event.sha;
      delete next.checksPending;
      return next;
    }
    case 'wiki-commit':
      if (!record.mergedSha) return refuse('the wiki commit needs the merge');
      next.wikiCommit = event.sha;
      return next;
    case 'closed':
      if (!record.mergedSha) return refuse('the closing needs the merge');
      if (event.at) next.closedAt = event.at;
      return next;
    case 'done':
    case 'handed-over':
      if (!record.mergedSha) return refuse(`the end of the closing needs the merge`);
      next.finished = event.type;
      return next;
    case 'question': {
      if (record.mergedSha) return refuse(`no question after the merge of ${record.mergedSha}`);
      if (record.question) return refuse('a question while another is open needs its answer');
      if (!record.sessionId) return refuse('a question needs the session that asked it');
      const { question, options, recommendation } = event;
      next.question = {
        at: event.at,
        sessionId: record.sessionId,
        question,
        options,
        recommendation,
      };
      return next;
    }
    case 'base-advanced':
      if (record.mergedSha) return refuse(`no base advance after the merge of ${record.mergedSha}`);
      if (!record.sha) return refuse('a base advance needs an sha, and the agent made no commit');
      next.baseAdvance = { at: event.at, from: event.from, to: event.to, resumed: false };
      // The sha approved is no longer the one to merge.
      delete next.approvedSha;
      delete next.checksPending;
      return next;
    case 'answer':
      if (!record.question) return refuse('an answer needs an open question');
      delete next.question;
      next.failures = 0;
      return next;
    case 'hand-back':
      if (record.mergedSha) return refuse(`no hand-back after the merge of ${record.mergedSha}`);
      if (record.question) return refuse('a hand-back while the question is open is its answer');
      if (!record.sessionId || !record.sha) {
        return refuse("a hand-back resumes the agent's session on its commit, and there is none");
      }
      next.failures = 0;
      return next;
  }
};

/** The record the events lead to, or null when there are none. */
export const replay = (ticket: number, events: readonly JournalEvent[]): TicketRecord | null =>
  events.reduce<TicketRecord | null>((record, event) => applyEvent(ticket, record, event), null);

/** Where a journal keeps each ticket's events. */
export interface JournalStore {
  read(ticket: number): Promise<readonly JournalEvent[] | null>;
  write(ticket: number, events: readonly JournalEvent[]): Promise<void>;
  /** Every ticket with events, in any order. */
  tickets(): Promise<number[]>;
}

export class Journal {
  private readonly store: JournalStore;
  private readonly now: () => string;

  constructor(store: JournalStore, now: () => string = () => new Date().toISOString()) {
    this.store = store;
    this.now = now;
  }

  async read(ticket: number): Promise<TicketRecord | null> {
    return replay(ticket, (await this.store.read(ticket)) ?? []);
  }

  /**
   * Milliseconds from `at`, an event's stamp, to now, on the clock the journal
   * stamps its events with. Infinity for an event whose time is unknown.
   */
  elapsedSince(at: string | null): number {
    return at === null ? Infinity : Date.parse(this.now()) - Date.parse(at);
  }

  /** The merged tickets whose closing has not ended, lowest number first. */
  async unfinished(): Promise<number[]> {
    const open: number[] = [];
    for (const ticket of await this.store.tickets()) {
      const record = await this.read(ticket);
      if (record?.mergedSha && !record.finished) open.push(ticket);
    }
    return open.sort((a, b) => a - b);
  }

  /** Append `event` to the ticket's events and return the new record. */
  async record(ticket: number, event: NewJournalEvent): Promise<TicketRecord> {
    const events = (await this.store.read(ticket)) ?? [];
    const stamped = { ...event, at: this.now() } as JournalEvent;
    const record = applyEvent(ticket, replay(ticket, events), stamped);
    await this.store.write(ticket, [...events, stamped]);
    return record;
  }
}

class MemoryStore implements JournalStore {
  readonly events = new Map<number, readonly JournalEvent[]>();

  async read(ticket: number): Promise<readonly JournalEvent[] | null> {
    return this.events.get(ticket) ?? null;
  }

  async write(ticket: number, events: readonly JournalEvent[]): Promise<void> {
    this.events.set(ticket, events);
  }

  async tickets(): Promise<number[]> {
    return [...this.events.keys()];
  }
}

export class MemoryJournal extends Journal {
  constructor(now?: () => string) {
    super(new MemoryStore(), now);
  }
}

/** A record as ticks wrote it before the event log: a snapshot, rewritten on every change. */
interface LegacyRecord {
  readonly branch: string;
  readonly sessionId?: string;
  readonly sha?: string;
  readonly failures: number;
  readonly verdicts: readonly (Omit<VerdictEntry, 'at'> & { readonly at: string })[];
  /** Absent in records older than the closing report. */
  readonly attempts?: readonly (Omit<AttemptEntry, 'kind' | 'at'> & {
    readonly at: string;
    readonly kind: 'run' | 'resume';
  })[];
  readonly report?: unknown;
  readonly pullRequest?: number;
  readonly mergedSha?: string;
  readonly wikiCommit?: string;
  readonly closedAt?: string;
}

/**
 * The events a snapshot stands for. The snapshot does not say how attempts,
 * verdicts and failures interleaved, so they come in that order: the record
 * replayed from them has the snapshot's session, sha and count of failures.
 */
export const legacyEvents = (old: LegacyRecord): JournalEvent[] => {
  // Without attempts, one launch stands for all of them: it ends where the record does.
  const attempts = old.attempts?.length
    ? old.attempts
    : [{ at: null, kind: 'run' as const, sessionId: old.sessionId, sha: old.sha, completed: true }];
  const attemptEvents: JournalEvent[] = attempts.map((attempt, index) => ({
    type: 'attempt',
    at: attempt.at,
    kind: attempt.kind === 'run' ? 'launch' : 'resume',
    branch: old.branch,
    ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
    ...(attempt.sha ? { sha: attempt.sha } : {}),
    completed: attempt.completed,
    ...(index === attempts.length - 1 && old.report !== undefined ? { report: old.report } : {}),
  }));
  const failures: JournalEvent[] = Array.from({ length: old.failures }, () => ({
    type: 'failure',
    at: null,
    summary: 'A failure counted before the journal kept an event log.',
    reasons: [],
  }));
  const verdicts: JournalEvent[] = old.verdicts.map((verdict) => ({ type: 'verdict', ...verdict }));
  // The pull request and the merge follow the GO that allowed them; a verdict
  // after it, such as a STOP once the merge was refused, comes after them.
  const go = old.verdicts.findLastIndex(
    (verdict) => verdict.verdict === 'GO' && (!old.mergedSha || verdict.sha === old.mergedSha),
  );
  const approved = old.verdicts[go]?.sha;
  const merge: JournalEvent[] = approved
    ? [
        ...(old.pullRequest === undefined
          ? []
          : [{ type: 'pull-request' as const, at: null, number: old.pullRequest, sha: approved }]),
        ...(old.mergedSha ? [{ type: 'merged' as const, at: null, sha: old.mergedSha }] : []),
      ]
    : [];
  return [
    ...attemptEvents,
    ...failures,
    ...verdicts.slice(0, go + 1),
    ...merge,
    ...verdicts.slice(go + 1),
    ...(old.wikiCommit ? [{ type: 'wiki-commit' as const, at: null, sha: old.wikiCommit }] : []),
    ...(old.closedAt ? [{ type: 'closed' as const, at: old.closedAt }] : []),
  ];
};

/**
 * Where the journal at `dir` keeps the events of `ticket`. A ticket is a whole number, as
 * `tickets` lists them; anything else, such as a string a panel message carried, could
 * name a file outside `dir`, so it throws instead.
 */
export const journalFile = (dir: string, ticket: number) => {
  if (!Number.isSafeInteger(ticket) || ticket < 0) {
    throw new RangeError(`the journal has no ticket ${String(ticket)}`);
  }
  return join(dir, `${ticket}.json`);
};

/**
 * The events of `ticket` in the journal at `dir`, a record older than the event log read
 * as its events; null when the ticket has no journal file. It only reads, so a reader that
 * must never write, such as the Orca panel (ADR 0011), takes this and not a FileStore.
 */
export const readJournal = async (
  dir: string,
  ticket: number,
): Promise<readonly JournalEvent[] | null> => {
  let file: { readonly events: JournalEvent[] } | LegacyRecord;
  try {
    file = JSON.parse(await readFile(journalFile(dir, ticket), 'utf8')) as typeof file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return 'events' in file ? file.events : legacyEvents(file);
};

/** One JSON file per ticket in `dir`; a record older than the event log reads as its events. */
export class FileStore implements JournalStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private path(ticket: number) {
    return journalFile(this.dir, ticket);
  }

  read(ticket: number): Promise<readonly JournalEvent[] | null> {
    return readJournal(this.dir, ticket);
  }

  async write(ticket: number, events: readonly JournalEvent[]): Promise<void> {
    // The path first, so a ticket it refuses leaves no folder behind.
    const path = this.path(ticket);
    await mkdir(this.dir, { recursive: true });
    // Write then rename, so a tick that dies mid-write leaves the previous events.
    const temporary = `${path}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ ticket, events }, null, 2)}\n`);
    await rename(temporary, path);
  }

  async tickets(): Promise<number[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    // Only the names the path of a ticket gives back: no leading zero, no number past the
    // safe integers, so each ticket listed reads the file it was listed from.
    return names.flatMap((name) => {
      const match = /^(0|[1-9]\d*)\.json$/.exec(name);
      const ticket = match ? Number(match[1]) : NaN;
      return Number.isSafeInteger(ticket) ? [ticket] : [];
    });
  }
}

/** One JSON file per ticket in `dir`, holding its events. */
export class FileJournal extends Journal {
  constructor(dir: string, now?: () => string) {
    super(new FileStore(dir), now);
  }
}
