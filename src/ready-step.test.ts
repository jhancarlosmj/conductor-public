// What a tick does with a ready ticket it read again in full
// (jhancarlosmj/conductor#54): the rule the tick and the dry run share.
import { describe, expect, it } from 'vitest';
import { MemoryJournal, type TicketRecord } from './journal.ts';
import { rereadStepOf } from './ready-step.ts';
import type { Ticket } from './ticket.ts';

const READY = 'ready-for-agent';
const TRUSTED = ['jhancarlosmj'];

const ticket = (over: Partial<Ticket> = {}): Ticket => ({
  number: 7,
  title: 'Un ticket',
  labels: [READY],
  state: null,
  blockers: [],
  blockersComplete: true,
  open: true,
  body: '',
  comments: [],
  ...over,
});

/** The record of a ticket whose pull request merged. */
const merged = async (): Promise<TicketRecord | null> => {
  const journal = new MemoryJournal();
  await journal.record(7, {
    type: 'attempt',
    kind: 'launch',
    branch: 'agent/7-x',
    sessionId: 'session-1',
    sha: 'c3',
    completed: true,
  });
  await journal.record(7, { type: 'verdict', sha: 'c3', verdict: 'GO', reasons: [] });
  await journal.record(7, { type: 'pull-request', number: 40, sha: 'c3' });
  await journal.record(7, { type: 'merged', sha: 'c3' });
  return journal.read(7);
};

describe('rereadStepOf (jhancarlosmj/conductor#54)', () => {
  it('launches a ticket still ready and open', () => {
    expect(rereadStepOf(ticket(), null, READY, TRUSTED)).toEqual({ kind: 'launch' });
  });

  it('starts nothing on an open ticket no longer ready', () => {
    expect(rereadStepOf(ticket({ state: 'needs-decision' }), null, READY, TRUSTED)).toEqual({
      kind: 'not-ready',
    });
  });

  it('starts nothing on a ready ticket a person closed since the listing', () => {
    expect(rereadStepOf(ticket({ open: false }), null, READY, TRUSTED)).toEqual({
      kind: 'closed',
    });
  });

  it('still closes a merged ticket, whoever closed the issue (ADR 0012)', async () => {
    const record = await merged();

    expect(rereadStepOf(ticket({ open: false }), record, READY, TRUSTED)).toEqual({
      kind: 'closing',
      record,
    });
  });
});
