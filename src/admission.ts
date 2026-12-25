// Admission (jhancarlosmj/conductor#53): which tickets a tick takes, and why
// it leaves out the others. The one place that decides it, so the tick
// (tick.ts), which then takes each lock and each slot, and the dry run
// (dry-run.ts), which only says so, never part ways again (c3c62ed, 3e56424).
// It has no effects: it takes no lock and writes nothing. It decides on the
// listing, on what the locks say (which a live tick holds, and how many of the
// project's and the host's slots are free) and on reads alone, the tracker's
// get and the journal's unfinished closings, in the order a tick makes them:
// first each ticket with two state labels, then each one a dead tick left in
// agent:queued or agent:running, read again, then the closings left
// unfinished, then the queue (tick-order.ts), each ticket while a slot of the
// project and one of the host are free, and last the tickets left out. A
// ticket a live tick holds is that tick's. A tick that finds a lock taken
// after all, by a process that got there first, treats it as one held. The
// tick reads an orphan and a closing left unfinished only once it holds the
// lock, as it did before admission, and decides on them with orphanOf and
// closingStepOf; admitStart reads them the same way for the dry run.
// What happens after a ticket is taken, from its first step on, is decided
// where the step runs (ready-step.ts, review-step.ts).
import { isBraked } from './brake.ts';
import type { Journal } from './journal.ts';
import { hostSlotLock, slotLock, ticketLock } from './lock.ts';
import { closingStepOf, conflictsOf, leftRunningOf, queueOf } from './tick-order.ts';
import type { LabelledState, Ticket, TicketSummary } from './ticket.ts';
import type { Tracker } from './tracker.ts';

/** Whether a live tick holds the lock called `name`; reading it never takes it. */
export type Held = (name: string) => Promise<boolean>;

/** The reads admission decides on, none of which writes. */
export interface AdmissionReads {
  readonly readyLabel: string;
  readonly tracker: Pick<Tracker, 'get'>;
  readonly journal: Pick<Journal, 'unfinished'>;
  /** The project's locks, as `held` reads them. */
  readonly held: Held;
}

/**
 * The project's slots and how many no live tick holds; with a host cap, the
 * host's too, which every project on the host shares (jhancarlosmj/conductor#51).
 */
export interface Slots {
  readonly cap: number;
  readonly free: number;
  readonly host?: { readonly cap: number; readonly free: number };
}

/** How many of the `cap` slots named by `name` no live tick holds. */
const freeOf = async (cap: number, held: Held, name: (slot: number) => string) => {
  let free = 0;
  for (let slot = 0; slot < cap; slot++) if (!(await held(name(slot)))) free++;
  return free;
};

/** The slots free now, the project's of `cap` and, with a host cap, the host's. */
export const readSlots = async (
  cap: number,
  held: Held,
  host?: { readonly cap: number; readonly held: Held },
): Promise<Slots> => ({
  cap,
  free: await freeOf(cap, held, slotLock),
  ...(host
    ? { host: { cap: host.cap, free: await freeOf(host.cap, host.held, hostSlotLock) } }
    : {}),
});

/**
 * What a tick does as it starts with a ticket before its queue: one with two
 * state labels goes to a person; one a dead tick left in agent:queued or
 * agent:running is an orphan if it is still where the listing saw it, and
 * gone if not; a closing left unfinished goes as closingStepOf says. A ticket
 * a live tick holds is left to it.
 */
export type StartEntry =
  | { readonly ticket: number; readonly does: 'held' }
  | {
      readonly ticket: number;
      readonly does: 'conflict' | 'orphan' | 'gone';
      readonly summary: TicketSummary;
    }
  | {
      readonly ticket: number;
      readonly does: ReturnType<typeof closingStepOf>;
      /** The ticket as it was read, off the listing. */
      readonly read: Ticket;
    };

/**
 * What a tick does with a ticket of its queue: take it, with a slot of the
 * project and one of the host; leave it to the live tick that holds it; or
 * wait for a slot of the project, or of the host.
 */
export interface QueueEntry {
  readonly ticket: number;
  readonly does: 'take' | 'held' | 'waits-for-slot' | 'waits-for-host-slot';
  readonly summary: TicketSummary;
}

/** Why a tick leaves alone a ticket of the listing it neither moves nor queues. */
export type LeftEntry =
  | { readonly ticket: number; readonly does: 'braked' }
  | { readonly ticket: number; readonly does: 'blocked'; readonly blockers: readonly number[] }
  | { readonly ticket: number; readonly does: 'waits-for-person'; readonly state: LabelledState };

export type AdmissionEntry = StartEntry | QueueEntry | LeftEntry;

/** Each ticket of `listed` with two state labels, in the order of the listing. */
export const admitConflicts = async (
  listed: readonly TicketSummary[],
  held: Held,
): Promise<StartEntry[]> => {
  const entries: StartEntry[] = [];
  for (const summary of conflictsOf(listed)) {
    const ticket = summary.number;
    entries.push(
      (await held(ticketLock(ticket)))
        ? { ticket, does: 'held' }
        : { ticket, does: 'conflict', summary },
    );
  }
  return entries;
};

/**
 * Whether `summary`, listed in agent:queued or agent:running and read again
 * as `read` once no live tick holds it, is an orphan: still where the
 * listing saw it. Gone, a tick that held it moved it on since.
 */
export const orphanOf = (summary: TicketSummary, read: Ticket): 'orphan' | 'gone' =>
  read.state === summary.state ? 'orphan' : 'gone';

/** The tickets of `unfinished`, closings the journal holds unfinished, that are off `listed`. */
export const closingsOf = (
  listed: readonly TicketSummary[],
  unfinished: readonly number[],
): number[] => {
  const open = new Set(listed.map((ticket) => ticket.number));
  return unfinished.filter((ticket) => !open.has(ticket));
};

/**
 * What a tick does as it starts, before its queue: the conflicts of `listed`,
 * then the tickets a dead tick left in agent:queued or agent:running, each
 * read again, then the closings the journal holds unfinished on tickets off
 * the listing, each read.
 */
export const admitStart = async (
  listed: readonly TicketSummary[],
  reads: AdmissionReads,
): Promise<StartEntry[]> => {
  const { tracker, journal, held } = reads;
  const entries = await admitConflicts(listed, held);
  for (const summary of leftRunningOf(listed)) {
    const ticket = summary.number;
    if (await held(ticketLock(ticket))) entries.push({ ticket, does: 'held' });
    else entries.push({ ticket, does: orphanOf(summary, await tracker.get(ticket)), summary });
  }
  for (const ticket of closingsOf(listed, await journal.unfinished())) {
    if (await held(ticketLock(ticket))) entries.push({ ticket, does: 'held' });
    else {
      const read = await tracker.get(ticket);
      entries.push({ ticket, does: closingStepOf(read), read });
    }
  }
  return entries;
};

/**
 * What a tick does with each ticket of `queue`, in its order, while `slots`
 * has one of the project and one of the host free: a ticket a live tick holds
 * spends none, and once either is full the rest wait for one.
 */
export const admitQueue = async (
  queue: readonly TicketSummary[],
  held: Held,
  slots: Slots,
): Promise<QueueEntry[]> => {
  let free = slots.free;
  let hostFree = slots.host ? slots.host.free : Infinity;
  const entries: QueueEntry[] = [];
  for (const summary of queue) {
    const ticket = summary.number;
    if (await held(ticketLock(ticket))) entries.push({ ticket, does: 'held', summary });
    else if (!free) entries.push({ ticket, does: 'waits-for-slot', summary });
    else if (!hostFree) entries.push({ ticket, does: 'waits-for-host-slot', summary });
    else {
      free--;
      hostFree--;
      entries.push({ ticket, does: 'take', summary });
    }
  }
  return entries;
};

/**
 * The tickets of `listed` a tick leaves alone, lowest number first, and why:
 * its own brake, a blocker still open, or a state that waits for a person.
 * `admitted` are those it moves or queues.
 */
export const leftOut = (
  listed: readonly TicketSummary[],
  admitted: ReadonlySet<number>,
): LeftEntry[] =>
  [...listed]
    .sort((a, b) => a.number - b.number)
    .filter((ticket) => !admitted.has(ticket.number))
    .map((ticket): LeftEntry => {
      if (isBraked(ticket)) return { ticket: ticket.number, does: 'braked' };
      if (ticket.state === null) {
        const blockers = ticket.blockers.filter((b) => b.open).map((b) => b.number);
        return { ticket: ticket.number, does: 'blocked', blockers };
      }
      return { ticket: ticket.number, does: 'waits-for-person', state: ticket.state };
    });

/**
 * The whole first read of a tick on `listed`, in the order it takes the
 * tickets: as it starts, then its queue with `slots`, then those it leaves out.
 */
export const admit = async (
  listed: readonly TicketSummary[],
  reads: AdmissionReads,
  slots: Slots,
): Promise<AdmissionEntry[]> => {
  const start = await admitStart(listed, reads);
  const queue = await admitQueue(queueOf(listed, reads.readyLabel), reads.held, slots);
  const admitted = new Set([...start, ...queue].map((entry) => entry.ticket));
  return [...start, ...queue, ...leftOut(listed, admitted)];
};
