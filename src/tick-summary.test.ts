import { describe, expect, it } from 'vitest';
import { TICK_ENDED } from './host-files.ts';
import {
  summaryActionsMinutesOf,
  summaryHeldForMinutesOf,
  summaryMoveOf,
  tickSummary,
} from './tick-summary.ts';

const at = new Date('2026-12-21T12:34:56.789Z');
const of = (report: Parameters<typeof tickSummary>[0]['report'], failed = false) =>
  tickSummary({ project: 'webapp', pinnedIssue: 1, report, failed, at });

describe('the summary a tick prints', () => {
  it('opens with a line that says when the tick ended, and that the panel can read back', () => {
    const [first] = of({ moved: [] });
    expect(TICK_ENDED.exec(first ?? '')?.[1]).toBe('2026-12-21T12:34:56.789Z');
    expect(first?.startsWith('webapp: ')).toBe(false);
  });

  it('says it found no ticket only when it did nothing and no step failed', () => {
    expect(of({ moved: [] }).slice(1)).toEqual(['webapp: no ready ticket']);
    expect(of({ moved: [] }, true).slice(1)).toEqual([]);
  });

  it('names each thing it did, in order', () => {
    expect(
      of({
        paused: true,
        braked: [3],
        untouched: [{ ticket: 4, expected: 'agent:queued', found: 'agent:review' }],
        closed: [6],
        moved: [{ ticket: 5, state: 'needs-decision' }],
      }).slice(1),
    ).toEqual([
      'webapp: paused: #1 carries conductor:paused',
      'webapp: #3 left as it was: the brake came on',
      'webapp: #4 left alone: a person moved it from agent:queued to agent:review',
      'webapp: #6 left alone: a person closed it',
      'webapp: #5 → needs-decision',
    ]);
  });

  it('does not say it found no ticket when it left alone one a person closed (jhancarlosmj/conductor#30)', () => {
    expect(of({ moved: [], closed: [42] }).slice(1)).toEqual([
      'webapp: #42 left alone: a person closed it',
    ]);
  });
});

describe('the stray processes the host killed (jhancarlosmj/conductor#66)', () => {
  it('says how many it killed and of which run, after what the tick did, and still says it found no ticket', () => {
    expect(
      tickSummary({
        project: 'webapp',
        pinnedIssue: 1,
        report: { moved: [] },
        failed: false,
        at,
        strays: [
          { ticket: 7, role: 'agent', reviewer: null, killed: 2, left: 0, deadTick: true },
          { ticket: 5, role: 'reviewer', reviewer: 'release', killed: 1, left: 0, deadTick: false },
        ],
      }).slice(1),
    ).toEqual([
      'webapp: no ready ticket',
      'webapp: #7 agent run of a tick that died: killed 2 stray processes it left',
      'webapp: #5 reviewer release run: killed 1 stray process it left',
    ]);
  });
});

describe("the triage's lines (jhancarlosmj/conductor#57)", () => {
  it('names the issues it triaged, those it left and why, those unchanged and those waiting', () => {
    expect(
      of({
        moved: [],
        triage: {
          proposed: [
            { issue: 12, label: 'spec' },
            { issue: 13, label: 'needs-info' },
          ],
          left: [{ issue: 14, why: 'the brake came on' }],
          unchanged: [3, 4],
          waiting: [20, 21],
        },
      }).slice(1),
    ).toEqual([
      'webapp: no ready ticket',
      'webapp: #12 triage: proposed spec',
      'webapp: #13 triage: proposed needs-info',
      'webapp: #14 triage: left as it was: the brake came on',
      'webapp: triage: #3, #4 keep their proposal: title and body unchanged',
      'webapp: triage: #20, #21 wait for the next tick, past the limit of this one',
    ]);
  });

  it('says the triage could not list the issues, and that the next tick tries again', () => {
    expect(
      of({
        moved: [],
        triage: {
          proposed: [],
          left: [],
          unchanged: [],
          waiting: [],
          unplanned: { cause: 'listing', why: 'gh timed out' },
        },
      }).slice(1),
    ).toEqual([
      'webapp: no ready ticket',
      'webapp: triage: the issues could not be listed, the next tick tries again: gh timed out',
    ]);
  });

  it('says the triage journal could not be read, and that the next tick tries again', () => {
    expect(
      of({
        moved: [],
        triage: {
          proposed: [],
          left: [],
          unchanged: [],
          waiting: [],
          unplanned: { cause: 'journal', why: 'Unexpected end of JSON input' },
        },
      }).slice(1),
    ).toEqual([
      'webapp: no ready ticket',
      'webapp: triage: the triage journal could not be read, the next tick tries again: Unexpected end of JSON input',
    ]);
  });

  it('says nothing of the triage when it found nothing', () => {
    expect(
      of({ moved: [], triage: { proposed: [], left: [], unchanged: [], waiting: [] } }).slice(1),
    ).toEqual(['webapp: no ready ticket']);
  });
});

describe('the moves the panel reads back from a summary (jhancarlosmj/conductor#43)', () => {
  it('reads back each move a tick prints, and nothing else', () => {
    const lines = of({
      paused: true,
      braked: [3],
      untouched: [{ ticket: 4, expected: 'agent:queued', found: 'agent:review' }],
      closed: [6],
      moved: [
        { ticket: 653, state: 'needs-decision' },
        { ticket: 7, state: 'agent:done' },
      ],
    });
    expect(lines.map((line) => summaryMoveOf('webapp', line))).toEqual([
      null,
      null,
      null,
      null,
      null,
      { ticket: 653, state: 'needs-decision' },
      { ticket: 7, state: 'agent:done' },
    ]);
    expect(summaryMoveOf('webapp', of({ moved: [] })[1] ?? '')).toBeNull();
  });

  it('reads no move of another project, or to a label that is not a state', () => {
    expect(summaryMoveOf('webapp', 'conductor: #5 → agent:review')).toBeNull();
    expect(summaryMoveOf('webapp', 'webapp: #5 → ready')).toBeNull();
    expect(summaryMoveOf('webapp', 'webapp: #5 → agent:review ')).toBeNull();
    expect(summaryMoveOf('webapp', 'webapp: #05 → agent:review')).toBeNull();
  });
});

describe('the Actions minutes a summary says (jhancarlosmj/conductor#47)', () => {
  it('says the minutes the tick read, and each ticket it held for them, after the moves', () => {
    expect(
      of({
        moved: [{ ticket: 7, state: 'agent:done' }],
        actionsMinutes: { used: 2020, budget: 2000, reserve: 100 },
        heldForMinutes: [5, 9],
      }).slice(1),
    ).toEqual([
      'webapp: #7 → agent:done',
      'webapp: actions minutes: 2020 of 2000 used this month, reserve 100',
      'webapp: #5 held in agent:review: fewer Actions minutes left than the reserve',
      'webapp: #9 held in agent:review: fewer Actions minutes left than the reserve',
    ]);
  });

  it('says once, on one line, why the minutes could not be read', () => {
    expect(
      of({ moved: [], actionsMinutes: { problem: 'gh api failed:\nHTTP 403' } }).slice(1),
    ).toEqual([
      'webapp: actions minutes unread, pull requests open as before: gh api failed: HTTP 403',
      'webapp: no ready ticket',
    ]);
  });

  it('names each runner it counted once for want of knowing it, after the minutes', () => {
    expect(
      of({
        moved: [],
        actionsMinutes: {
          used: 110,
          budget: 2000,
          reserve: 100,
          unknownSkus: ['Actions Quantum'],
        },
      }).slice(1),
    ).toEqual([
      'webapp: actions minutes: 110 of 2000 used this month, reserve 100',
      'webapp: actions minutes: counted "Actions Quantum" once a minute, as a runner the plan does not name',
      'webapp: no ready ticket',
    ]);
  });

  it('does not say it found no ticket when it held one for the minutes', () => {
    expect(
      of({
        moved: [],
        actionsMinutes: { used: 2020, budget: 2000, reserve: 100 },
        heldForMinutes: [5],
      }).slice(1),
    ).toEqual([
      'webapp: actions minutes: 2020 of 2000 used this month, reserve 100',
      'webapp: #5 held in agent:review: fewer Actions minutes left than the reserve',
    ]);
  });

  it('says nothing of the minutes when the tick read none', () => {
    expect(of({ moved: [] }).slice(1)).toEqual(['webapp: no ready ticket']);
  });

  it('reads back the minutes and the held tickets, and nothing else', () => {
    const lines = of({
      moved: [{ ticket: 7, state: 'agent:done' }],
      actionsMinutes: { used: 2020, budget: 2000, reserve: 100 },
      heldForMinutes: [5],
    });
    expect(lines.map((line) => summaryActionsMinutesOf('webapp', line))).toEqual([
      null,
      null,
      { used: 2020, budget: 2000, reserve: 100 },
      null,
    ]);
    expect(lines.map((line) => summaryHeldForMinutesOf('webapp', line))).toEqual([
      null,
      null,
      null,
      5,
    ]);
    const [, unread] = of({ moved: [], actionsMinutes: { problem: 'HTTP 403' } });
    expect(summaryActionsMinutesOf('webapp', unread ?? '')).toEqual({ problem: 'HTTP 403' });
    expect(
      summaryActionsMinutesOf(
        'conductor',
        'webapp: actions minutes: 1 of 2 used this month, reserve 0',
      ),
    ).toBeNull();
    expect(
      summaryHeldForMinutesOf(
        'webapp',
        'webapp: #05 held in agent:review: fewer Actions minutes left than the reserve',
      ),
    ).toBeNull();
  });
});
