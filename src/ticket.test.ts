import { describe, expect, it } from 'vitest';
import {
  branchName,
  canTransition,
  isReady,
  sameState,
  stateFromLabels,
  TICKET_STATES,
  type TicketState,
  type TicketSummary,
} from './ticket.ts';

const summary = (over: Partial<TicketSummary> = {}): TicketSummary => ({
  number: 7,
  title: 'Un ticket',
  labels: ['ready-for-agent'],
  state: null,
  blockers: [],
  blockersComplete: true,
  ...over,
});

describe('isReady', () => {
  it('takes an open ticket with the ready label, no state and every blocker closed', () => {
    expect(isReady(summary({ blockers: [{ number: 3, open: false }] }), 'ready-for-agent')).toBe(
      true,
    );
  });

  it('refuses a ticket with an open blocker', () => {
    expect(isReady(summary({ blockers: [{ number: 3, open: true }] }), 'ready-for-agent')).toBe(
      false,
    );
  });

  it('refuses a ticket whose blocker list the tracker did not return in full', () => {
    expect(isReady(summary({ blockersComplete: false }), 'ready-for-agent')).toBe(false);
  });

  it('refuses a ticket without the ready label', () => {
    expect(isReady(summary({ labels: [] }), 'ready-for-agent')).toBe(false);
  });

  it.each(TICKET_STATES)('refuses a ticket already in %s', (state) => {
    expect(isReady(summary({ state }), 'ready-for-agent')).toBe(false);
  });

  it('takes the ready label whatever its case, as GitHub does (jhancarlosmj/conductor#65)', () => {
    expect(isReady(summary({ labels: ['Ready-For-Agent'] }), 'ready-for-agent')).toBe(true);
    expect(isReady(summary({ labels: ['ready-for-agent'] }), 'Ready-For-Agent')).toBe(true);
  });

  it('refuses a ticket whose state labels are in conflict', () => {
    const state = { conflict: ['agent:review', 'needs-decision'] } as const;
    expect(isReady(summary({ state }), 'ready-for-agent')).toBe(false);
  });
});

describe('stateFromLabels', () => {
  it('is null for a ticket without a state label', () => {
    expect(stateFromLabels(['ready-for-agent', 'bug'])).toBeNull();
  });

  it.each(TICKET_STATES)('reads %s from its label among others', (state) => {
    expect(stateFromLabels(['ready-for-agent', state, 'bug'])).toBe(state);
  });

  it.each(TICKET_STATES)(
    'reads %s from its label in other case, as GitHub does (jhancarlosmj/conductor#65)',
    (state) => {
      expect(stateFromLabels(['ready-for-agent', state.toUpperCase()])).toBe(state);
    },
  );

  it('reads one state from two labels that differ only in case, not a conflict', () => {
    expect(stateFromLabels(['agent:review', 'Agent:Review'])).toBe('agent:review');
  });

  it('reads a conflict of labels in other case by the names of the states', () => {
    expect(stateFromLabels(['Agent:Review', 'NEEDS-DECISION'])).toEqual({
      conflict: ['agent:review', 'needs-decision'],
    });
  });

  it('reads two state labels as a conflict that names both', () => {
    expect(stateFromLabels(['agent:review', 'ready-for-agent', 'needs-decision'])).toEqual({
      conflict: ['agent:review', 'needs-decision'],
    });
  });
});

describe('sameState', () => {
  it('matches equal states and no state', () => {
    expect(sameState(null, null)).toBe(true);
    expect(sameState('agent:running', 'agent:running')).toBe(true);
    expect(sameState('agent:running', 'agent:review')).toBe(false);
    expect(sameState(null, 'agent:queued')).toBe(false);
  });

  it('matches conflicts over the same labels, in any order', () => {
    const conflict = { conflict: ['agent:review', 'needs-decision'] } as const;
    expect(sameState(conflict, { conflict: ['needs-decision', 'agent:review'] })).toBe(true);
    expect(sameState(conflict, { conflict: ['agent:review', 'agent:done'] })).toBe(false);
    expect(sameState(conflict, 'agent:review')).toBe(false);
  });
});

describe('the transition table', () => {
  // Every pair the state machine allows. `null` is a ready ticket
  // that the Conductor has not touched yet.
  const allowed: [TicketState | null, TicketState][] = [
    [null, 'agent:queued'],
    // A merged ticket handed back is closed, never launched again.
    [null, 'agent:done'],
    [null, 'needs-decision'],
    ['agent:queued', 'agent:running'],
    ['agent:queued', 'needs-decision'],
    ['agent:running', 'agent:review'],
    ['agent:running', 'needs-decision'],
    ['agent:review', 'agent:done'],
    ['agent:review', 'agent:queued'],
    ['agent:review', 'needs-decision'],
  ];
  const key = ([from, to]: [TicketState | null, TicketState]) => `${from} → ${to}`;
  const allowedKeys = new Set(allowed.map(key));
  const every = [null, ...TICKET_STATES].flatMap((from) =>
    TICKET_STATES.map((to): [TicketState | null, TicketState] => [from, to]),
  );

  it.each(allowed)('allows %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
  });

  it.each(every.filter((pair) => !allowedKeys.has(key(pair))))('refuses %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });

  // A person hands a ticket back by removing its label, never through a move.
  it('lets nothing leave needs-decision', () => {
    expect(TICKET_STATES.filter((to) => canTransition('needs-decision', to))).toEqual([]);
  });

  it('takes a conflict of state labels only to needs-decision', () => {
    const conflict = { conflict: ['agent:running', 'agent:review'] } as const;
    expect(TICKET_STATES.filter((to) => canTransition(conflict, to))).toEqual(['needs-decision']);
  });
});

describe('branchName', () => {
  const ticket = {
    number: 12,
    title: 'Añadir el diario: un ticket listo llega a review y se queda',
  };

  it.each([{}, { branchName: 'number' as const }])(
    'is the prefix and the number, with the title left out, for %j',
    (naming) => {
      expect(branchName({ branchPrefix: 'agent/', ...naming }, ticket)).toBe('agent/12');
    },
  );

  it('adds a slug of the title without accents, cut at a whole word, when the project asks', () => {
    expect(branchName({ branchPrefix: 'agent/', branchName: 'title' }, ticket)).toBe(
      'agent/12-anadir-el-diario-un-ticket-listo-llega-a',
    );
  });

  it('is the number alone when the title has no usable characters', () => {
    const named = { branchPrefix: 'agent/', branchName: 'title' } as const;
    expect(branchName(named, { number: 9, title: '¿¡!?' })).toBe('agent/9');
  });
});
