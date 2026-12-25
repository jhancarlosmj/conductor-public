// The Conductor's seam to an issue tracker: the operations it needs, with the
// state and its comment written as one move, and the read of a pull
// request's checks (#2).
import {
  describeState,
  sameState,
  stateFromLabels,
  type LabelledState,
  type Ticket,
  type TicketState,
  type TicketSummary,
} from './ticket.ts';

/** A ticket left as it was: a person changed its state since the Conductor read it. */
export interface Untouched {
  readonly ticket: number;
  readonly expected: LabelledState;
  readonly found: LabelledState;
}

/**
 * A move the tracker refused, or a reread before the push or the closing: the
 * ticket is no longer in the state the Conductor read.
 */
export class StaleMoveError extends Error implements Untouched {
  override name = 'StaleMoveError';
  readonly ticket: number;
  readonly expected: LabelledState;
  readonly found: LabelledState;

  constructor(ticket: number, expected: LabelledState, found: LabelledState) {
    super(`#${ticket}: expected ${describeState(expected)}, found ${describeState(found)}`);
    this.ticket = ticket;
    this.expected = expected;
    this.found = found;
  }
}

/**
 * A move refused, or a reread before the push, on a ticket the tracker shows
 * closed: a person who closes a ticket takes it, as one who moves it does.
 */
export class ClosedTicketError extends Error {
  override name = 'ClosedTicketError';
  readonly ticket: number;

  constructor(ticket: number) {
    super(`#${ticket}: closed`);
    this.ticket = ticket;
  }
}

/** Throw ClosedTicketError for a ticket that is closed, unless the move is the closing's. */
export const checkStillOpen = (number: number, open: boolean, closing = false) => {
  if (!open && !closing) throw new ClosedTicketError(number);
};

/** Throw StaleMoveError unless the ticket was `found` in the state `expected`. */
export const checkSameState = (number: number, expected: LabelledState, found: LabelledState) => {
  if (!sameState(found, expected)) throw new StaleMoveError(number, expected, found);
};

/** What every adapter checks before a move: the ticket's labels still say `from`. */
export const checkStillIn = (number: number, from: LabelledState, labels: readonly string[]) =>
  checkSameState(number, from, stateFromLabels(labels));

/** How a move writes besides the state and its comment. */
export interface MoveOptions {
  /** Labels removed in the same write, where the ticket carries them. */
  readonly drop?: readonly string[];
  /**
   * The move is the Conductor's own closing after the merge (close.ts), which
   * moves the ticket it closed: the only move a closed ticket allows.
   */
  readonly closing?: boolean;
}

export interface PullRequestRequest {
  readonly ticket: number;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
}

/**
 * Where one of a pull request's checks stands: still running, passed, failed,
 * or ended with no result (cancelled, stale, waiting for a person's approval).
 */
export type CheckState = 'pending' | 'passed' | 'failed' | 'stopped';

/** One check the tracker runs on a pull request's commit. */
export interface PullRequestCheck {
  readonly name: string;
  readonly state: CheckState;
  /** For a failed check: the end of its log, or what the tracker says of it when it has none. */
  readonly log?: string;
}

export interface Tracker {
  /** Open tickets carrying `label`, with their state and blockers. */
  listLabelled(label: string): Promise<TicketSummary[]>;
  /** One ticket with its body and every comment. */
  get(number: number): Promise<Ticket>;
  /**
   * Only while the ticket is still in `from` and open: replace its state
   * labels with `to`, removing in the same write each label of `drop` the
   * ticket carries, then comment `message`. Otherwise throw StaleMoveError, or
   * ClosedTicketError for a closed ticket unless the move is the closing's,
   * and write nothing, so whatever a person did since wins.
   */
  move(
    number: number,
    from: LabelledState,
    to: TicketState,
    message: string,
    options?: MoveOptions,
  ): Promise<void>;
  /**
   * Only while the ticket is still in `from` and open: comment `message` and change
   * nothing else, for what the Conductor says of a ticket it leaves where it is
   * (jhancarlosmj/conductor#47). Otherwise throw StaleMoveError, or ClosedTicketError,
   * and write nothing, as move() does.
   */
  comment(number: number, from: LabelledState, message: string): Promise<void>;
  /** Open the branch's pull request, or take over the one already open with this body. */
  openPullRequest(request: PullRequestRequest): Promise<PullRequest>;
  /**
   * Confirm the pull request shows as merged with its head at exactly `sha`,
   * once the Conductor pushed `sha` to the base (ADR 0002); throw otherwise.
   */
  merge(pullRequest: number, sha: string): Promise<void>;
  /**
   * The checks of the pull request on exactly `sha`: a check on any other sha
   * is not among them. Null while the tracker does not yet show `sha` as the
   * pull request's head, so that no check can be on it yet.
   */
  checks(pullRequest: number, sha: string): Promise<readonly PullRequestCheck[] | null>;
  /** Replace the ticket's body with `body` and close it as done. */
  close(number: number, body: string): Promise<void>;
}
