// A ticket as the Conductor sees it, whatever tracker holds it.
import type { ProjectConfig } from './config.ts';
import { hasLabel, sameLabel } from './label-names.ts';

/** The states the Conductor writes on a ticket, one label each. */
export const TICKET_STATES = [
  'agent:queued',
  'agent:running',
  'agent:review',
  'needs-decision',
  'agent:done',
] as const;

export type TicketState = (typeof TICKET_STATES)[number];

/**
 * Failures in a row, since the last launch, answer or hand-back, after which the ticket
 * goes to `needs-decision` and waits for a person.
 */
export const MAX_FAILURES = 3;

export const isState = (label: string): label is TicketState =>
  (TICKET_STATES as readonly string[]).includes(label);

/**
 * The state whose label `label` is, whatever its case: GitHub takes
 * `Agent:Review` for the label agent:review (jhancarlosmj/conductor#65).
 */
export const stateNamed = (label: string): TicketState | undefined =>
  TICKET_STATES.find((state) => sameLabel(state, label));

/** A ticket carrying more than one state label: it waits for a person. */
export interface StateConflict {
  readonly conflict: readonly TicketState[];
}

/** Where a ticket stands as its labels say: one state, none yet, or a conflict. */
export type LabelledState = TicketState | null | StateConflict;

/** The one reading of a ticket's state from its labels, for every tracker. */
export const stateFromLabels = (labels: readonly string[]): LabelledState => {
  const states = [...new Set(labels.flatMap((label) => stateNamed(label) ?? []))];
  if (states.length > 1) return { conflict: states };
  return states[0] ?? null;
};

export const isConflict = (state: LabelledState): state is StateConflict =>
  state !== null && typeof state === 'object';

const conflictKey = (state: StateConflict) => [...state.conflict].sort().join(',');

export const sameState = (a: LabelledState, b: LabelledState): boolean =>
  isConflict(a) ? isConflict(b) && conflictKey(a) === conflictKey(b) : a === b;

export const describeState = (state: LabelledState): string =>
  isConflict(state) ? state.conflict.join(' + ') : (state ?? 'no state');

export interface Blocker {
  readonly number: number;
  readonly open: boolean;
}

/** What a tracker's listing returns: enough to decide whether to launch. */
export interface TicketSummary {
  readonly number: number;
  readonly title: string;
  readonly labels: readonly string[];
  /** The Conductor's state label, null when the Conductor has not touched it. */
  readonly state: LabelledState;
  readonly blockers: readonly Blocker[];
  /** False when the tracker returned only part of the blocker list. */
  readonly blockersComplete: boolean;
}

export interface TicketComment {
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
  /**
   * True when the Conductor wrote it. The adapter tells: GitHub's by the
   * author, the Conductor's App, and by the mark on a comment of a person's
   * from before the App (ADR 0019).
   */
  readonly fromConductor: boolean;
}

export interface Ticket extends TicketSummary {
  /** False once the ticket is closed, by the Conductor's closing or by a person. */
  readonly open: boolean;
  readonly body: string;
  readonly comments: readonly TicketComment[];
}

/**
 * A ticket the Conductor may launch: it carries the ready label, has no state
 * yet, and every blocker is closed. A blocker list the tracker cut short
 * counts as blocked.
 */
export const isReady = (ticket: TicketSummary, readyLabel: string): boolean =>
  hasLabel(ticket.labels, readyLabel) &&
  ticket.state === null &&
  ticket.blockersComplete &&
  ticket.blockers.every((blocker) => !blocker.open);

// The state machine. A ticket the Conductor has not touched is `null`,
// drawn as ready.
//
//   ready → queued → running → review → (merge) → done
//
//   queued, running, review → needs-decision   (a question, 3 failures, a
//                                               protected path, an orphan)
//   review → queued                            (a resume, told the reasons)
//   ready → done, needs-decision               (the closing of a ticket merged
//                                               before a person handed it back,
//                                               which is never launched again)
//   two or more state labels → needs-decision  (a conflict)
//
// No move leaves needs-decision: a person hands the ticket back by removing
// its label, which makes it ready again.
const TRANSITIONS: Record<TicketState | 'ready', readonly TicketState[]> = {
  ready: ['agent:queued', 'agent:done', 'needs-decision'],
  'agent:queued': ['agent:running', 'needs-decision'],
  'agent:running': ['agent:review', 'needs-decision'],
  'agent:review': ['agent:done', 'agent:queued', 'needs-decision'],
  'needs-decision': [],
  'agent:done': [],
};

export const canTransition = (from: LabelledState, to: TicketState): boolean =>
  isConflict(from) ? to === 'needs-decision' : TRANSITIONS[from ?? 'ready'].includes(to);

const MAX_SLUG = 45;

/** The words of `title` without accents, joined by dashes and cut at a whole word. */
const slugOf = (title: string): string => {
  const words = title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  let slug = '';
  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > MAX_SLUG) break;
    slug = next;
  }
  return slug;
};

/**
 * The branch of a ticket's first launch: the project's prefix and the
 * ticket's number, and a short slug of its title only when the project asks
 * for it (`branchName: "title"`), since a title may be in any language. The
 * logs of the ticket's runs take their names from the branch.
 */
export const branchName = (
  config: Pick<ProjectConfig, 'branchPrefix' | 'branchName'>,
  { number, title }: { readonly number: number; readonly title: string },
): string => {
  const slug = config.branchName === 'title' ? slugOf(title) : '';
  return `${config.branchPrefix}${number}${slug && `-${slug}`}`;
};
