// Admission (jhancarlosmj/conductor#53), through its interface: on a listing,
// what the locks say and the reads of the tracker and the journal, which
// tickets a tick takes and why it leaves out the others. The tracker and the
// journal are in memory, and the locks are a set of names held.
import { describe, expect, it } from 'vitest';
import {
  admit,
  admitConflicts,
  admitQueue,
  admitStart,
  leftOut,
  readSlots,
  type AdmissionReads,
  type Slots,
} from './admission.ts';
import { PAUSE_LABEL } from './brake.ts';
import { MemoryJournal, type NewJournalEvent } from './journal.ts';
import { hostSlotLock, slotLock, ticketLock } from './lock.ts';
import { MemoryTracker } from './trackers/memory.ts';

const READY = 'ready-for-agent';

const merged: readonly NewJournalEvent[] = [
  {
    type: 'attempt',
    kind: 'launch',
    branch: 'agent/20-x',
    sessionId: 'session-1',
    sha: 'd4',
    completed: true,
  },
  { type: 'verdict', sha: 'd4', verdict: 'GO', reasons: [] },
  { type: 'pull-request', number: 41, sha: 'd4' },
  { type: 'merged', sha: 'd4' },
];

const setup = (held: readonly string[] = []) => {
  const tracker = new MemoryTracker('conductor');
  const journal = new MemoryJournal();
  /** Each read admission made, in order. */
  const reads: string[] = [];
  const admission: AdmissionReads = {
    readyLabel: READY,
    tracker: {
      get: async (number) => {
        reads.push(`get #${number}`);
        return tracker.get(number);
      },
    },
    journal: {
      unfinished: async () => {
        reads.push('unfinished');
        return journal.unfinished();
      },
    },
    held: async (name) => {
      reads.push(`held ${name}`);
      return held.includes(name);
    },
  };
  return {
    tracker,
    journal,
    reads,
    admission,
    listed: () => tracker.listLabelled(READY),
    closed: async (number: number, labels: string[]) => {
      tracker.add({ number, labels, open: false });
      for (const event of merged) await journal.record(number, event);
    },
  };
};

const slots = (free: number, host?: number): Slots => ({
  cap: 3,
  free,
  ...(host === undefined ? {} : { host: { cap: 2, free: host } }),
});

describe('readSlots', () => {
  it('counts the project slots no live tick holds', async () => {
    const held = [slotLock(0), slotLock(2)];
    expect(await readSlots(3, async (name) => held.includes(name))).toEqual({ cap: 3, free: 1 });
  });

  it("counts the host's slots too, one held by another project's tick", async () => {
    const host = { cap: 2, held: async (name: string) => name === hostSlotLock(1) };

    expect(await readSlots(3, async () => false, host)).toEqual({
      cap: 3,
      free: 3,
      host: { cap: 2, free: 1 },
    });
  });
});

describe('admitQueue', () => {
  it('takes as many tickets as the project has free slots; the rest wait for one', async () => {
    const at = setup();
    for (const number of [7, 8, 9]) at.tracker.add({ number, labels: [READY] });

    const entries = await admitQueue(await at.listed(), at.admission.held, slots(2));

    expect(entries.map(({ ticket, does }) => ({ ticket, does }))).toEqual([
      { ticket: 7, does: 'take' },
      { ticket: 8, does: 'take' },
      { ticket: 9, does: 'waits-for-slot' },
    ]);
  });

  it("keeps a ticket waiting for the host when another project holds the host's other slot", async () => {
    const at = setup();
    for (const number of [7, 8, 9]) at.tracker.add({ number, labels: [READY] });

    const entries = await admitQueue(await at.listed(), at.admission.held, slots(3, 1));

    expect(entries.map(({ ticket, does }) => ({ ticket, does }))).toEqual([
      { ticket: 7, does: 'take' },
      { ticket: 8, does: 'waits-for-host-slot' },
      { ticket: 9, does: 'waits-for-host-slot' },
    ]);
  });

  it('a ticket the project has no slot for waits for the project, whatever the host has free', async () => {
    const at = setup();
    at.tracker.add({ number: 7, labels: [READY] });

    const entries = await admitQueue(await at.listed(), at.admission.held, slots(0, 2));

    expect(entries.map(({ does }) => does)).toEqual(['waits-for-slot']);
  });

  it('leaves a ticket whose lock a live tick holds to it, and spends no slot on it', async () => {
    const at = setup([ticketLock(7)]);
    for (const number of [7, 8]) at.tracker.add({ number, labels: [READY] });

    const entries = await admitQueue(await at.listed(), at.admission.held, slots(1));

    expect(entries.map(({ ticket, does }) => ({ ticket, does }))).toEqual([
      { ticket: 7, does: 'held' },
      { ticket: 8, does: 'take' },
    ]);
  });

  it('gives each entry the ticket as listed, for the tick to work', async () => {
    const at = setup();
    at.tracker.add({ number: 7, labels: [READY] });
    const listed = await at.listed();

    const [entry] = await admitQueue(listed, at.admission.held, slots(1));

    expect(entry?.summary).toBe(listed[0]);
  });
});

describe('admitStart', () => {
  it('sends each ticket with two state labels to a person, in the order of the listing, unless a live tick holds it', async () => {
    const at = setup([ticketLock(5)]);
    at.tracker.add({ number: 4, labels: [READY, 'agent:queued', 'agent:review'] });
    at.tracker.add({ number: 3, labels: [READY, 'agent:running', 'agent:review'] });
    at.tracker.add({ number: 5, labels: [READY, 'agent:review', 'needs-decision'] });

    const entries = await admitConflicts(await at.listed(), at.admission.held);

    expect(entries.map(({ ticket, does }) => ({ ticket, does }))).toEqual([
      { ticket: 4, does: 'conflict' },
      { ticket: 3, does: 'conflict' },
      { ticket: 5, does: 'held' },
    ]);
  });

  it('reads again each ticket a dead tick left running: an orphan only while it is where the listing saw it', async () => {
    const at = setup([ticketLock(6)]);
    for (const number of [4, 5, 6]) at.tracker.add({ number, labels: [READY, 'agent:running'] });
    const listed = await at.listed();
    // The tick that ran ticket 5 moved it on after the listing.
    at.tracker.issue(5).labels = [READY, 'agent:review'];

    const entries = await admitStart(listed, at.admission);

    expect(entries.map(({ ticket, does }) => ({ ticket, does }))).toEqual([
      { ticket: 4, does: 'orphan' },
      { ticket: 5, does: 'gone' },
      { ticket: 6, does: 'held' },
    ]);
  });

  it('takes up each closing the journal holds unfinished on a ticket off the listing', async () => {
    const at = setup([ticketLock(23)]);
    await at.closed(20, ['agent:review']);
    await at.closed(21, ['needs-decision']);
    await at.closed(22, ['agent:review', PAUSE_LABEL]);
    await at.closed(23, ['agent:review']);
    // Still listed, and so not a closing left off the listing.
    at.tracker.add({ number: 24, labels: [READY, 'agent:review'] });
    for (const event of merged) await at.journal.record(24, event);

    const entries = await admitStart(await at.listed(), at.admission);

    expect(entries.map(({ ticket, does }) => ({ ticket, does }))).toEqual([
      { ticket: 20, does: 'finish-closing' },
      { ticket: 21, does: 'handed-over' },
      { ticket: 22, does: 'braked' },
      { ticket: 23, does: 'held' },
    ]);
    const [first] = entries;
    expect(first?.does === 'finish-closing' && first.read.state).toBe('agent:review');
  });

  it("leaves alone the conflicts and orphans under their own brake: they are a person's", async () => {
    const at = setup();
    at.tracker.add({ number: 3, labels: [READY, 'agent:queued', 'agent:review', PAUSE_LABEL] });
    at.tracker.add({ number: 4, labels: [READY, 'agent:running', PAUSE_LABEL] });

    expect(await admitStart(await at.listed(), at.admission)).toEqual([]);
  });
});

describe('leftOut', () => {
  it('says why each ticket it neither moves nor queues is left alone: its brake, a blocker, a person', async () => {
    const at = setup();
    at.tracker.add({ number: 7, labels: [READY] });
    at.tracker.add({ number: 10, labels: [READY, 'needs-decision'] });
    at.tracker.add({ number: 9, labels: [READY, PAUSE_LABEL] });
    at.tracker.add({ number: 8, labels: [READY], blockedBy: [7] });

    expect(leftOut(await at.listed(), new Set([7]))).toEqual([
      { ticket: 8, does: 'blocked', blockers: [7] },
      { ticket: 9, does: 'braked' },
      { ticket: 10, does: 'waits-for-person', state: 'needs-decision' },
    ]);
  });
});

describe('admit', () => {
  it('decides the whole first read, in the order a tick takes the tickets, and reads in that order', async () => {
    const at = setup([ticketLock(5)]);
    at.tracker.add({ number: 3, labels: [READY, 'agent:queued', 'agent:review'] });
    at.tracker.add({ number: 4, labels: [READY, 'agent:running'] });
    at.tracker.add({ number: 5, labels: [READY, 'agent:running'] });
    at.tracker.add({ number: 6, labels: [READY, 'agent:review'] });
    at.tracker.add({ number: 7, labels: [READY] });
    at.tracker.add({ number: 8, labels: [READY] });
    at.tracker.add({ number: 9, labels: [READY, PAUSE_LABEL] });
    at.tracker.add({ number: 10, labels: [READY, 'needs-decision'] });
    await at.closed(20, ['agent:review']);

    const entries = await admit(await at.listed(), at.admission, slots(2));

    expect(entries.map(({ ticket, does }) => ({ ticket, does }))).toEqual([
      { ticket: 3, does: 'conflict' },
      { ticket: 4, does: 'orphan' },
      { ticket: 5, does: 'held' },
      { ticket: 20, does: 'finish-closing' },
      { ticket: 6, does: 'take' },
      { ticket: 7, does: 'take' },
      { ticket: 8, does: 'waits-for-slot' },
      { ticket: 9, does: 'braked' },
      { ticket: 10, does: 'waits-for-person' },
    ]);
    expect(at.reads).toEqual([
      `held ${ticketLock(3)}`,
      `held ${ticketLock(4)}`,
      'get #4',
      `held ${ticketLock(5)}`,
      'unfinished',
      `held ${ticketLock(20)}`,
      'get #20',
      `held ${ticketLock(6)}`,
      `held ${ticketLock(7)}`,
      `held ${ticketLock(8)}`,
    ]);
  });

  it('writes nothing on the tracker nor in the journal', async () => {
    const at = setup();
    at.tracker.add({ number: 3, labels: [READY, 'agent:queued', 'agent:review'] });
    at.tracker.add({ number: 4, labels: [READY, 'agent:running'] });
    at.tracker.add({ number: 7, labels: [READY] });
    await at.closed(20, ['agent:review']);
    const issues = JSON.stringify([...at.tracker.issues.values()]);
    const record = await at.journal.read(20);

    await admit(await at.listed(), at.admission, slots(1));

    expect(at.tracker.moves).toEqual([]);
    expect(JSON.stringify([...at.tracker.issues.values()])).toBe(issues);
    expect(await at.journal.read(20)).toEqual(record);
    expect(await at.journal.unfinished()).toEqual([20]);
  });
});
