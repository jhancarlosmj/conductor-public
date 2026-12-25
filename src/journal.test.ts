import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyEvent,
  FileJournal,
  FileStore,
  JournalInvariantError,
  MemoryJournal,
  readJournal,
  replay,
  type JournalEvent,
  type NewJournalEvent,
  type TicketRecord,
} from './journal.ts';

const AT = '2026-12-11T10:00:00.000Z';
const stamp = (event: NewJournalEvent): JournalEvent => ({ ...event, at: AT }) as JournalEvent;

const request = { criteria: ['Saluda.'] };
const launch: NewJournalEvent = {
  type: 'attempt',
  kind: 'launch',
  branch: 'agent/5-x',
  sessionId: 's1',
  sha: 'a1',
  completed: true,
  report: { proofs: ['p'] },
  closingRequest: request,
};
const resume = (sha?: string): NewJournalEvent => ({
  type: 'attempt',
  kind: 'resume',
  branch: 'agent/5-x',
  ...(sha ? { sha } : {}),
  completed: true,
  closingRequest: request,
});
const verdict = (v: 'GO' | 'STOP' | 'INVALID', sha = 'a1'): NewJournalEvent => ({
  type: 'verdict',
  sha,
  verdict: v,
  reasons: v === 'GO' ? [] : ['r'],
});
const failure: NewJournalEvent = { type: 'failure', summary: 'STOP', reasons: ['r'] };
const pathReview = (defects: string[], sha = 'a1'): NewJournalEvent => ({
  type: 'path-review',
  sha,
  reviewer: 'database',
  valid: true,
  defects,
});
const pullRequest = (sha = 'a1'): NewJournalEvent => ({ type: 'pull-request', number: 9, sha });
const merged = (sha = 'a1'): NewJournalEvent => ({ type: 'merged', sha });
const checksPending = (sha = 'a1'): NewJournalEvent => ({ type: 'checks-pending', sha });
const question: NewJournalEvent = {
  type: 'question',
  question: '¿A o B?',
  options: ['A', 'B'],
  recommendation: 'A.',
};
const answer: NewJournalEvent = {
  type: 'answer',
  comments: [{ author: 'jhancarlosmj', body: 'A.', createdAt: '2026-12-11T10:05:00Z' }],
};
const handBack: NewJournalEvent = {
  type: 'hand-back',
  comments: [
    { author: 'jhancarlosmj', body: '¿Qué recomiendas?', createdAt: '2026-12-21T12:56:00Z' },
  ],
};
const advanced = (to = 'base2', from = 'base1'): NewJournalEvent => ({
  type: 'base-advanced',
  from,
  to,
});

/** The record after `events`, applied in order. */
const after = (...events: NewJournalEvent[]): TicketRecord | null => replay(5, events.map(stamp));

const breaks = (events: NewJournalEvent[], event: NewJournalEvent, invariant: string) => {
  const record = after(...events);
  let thrown: unknown;
  try {
    applyEvent(5, record, stamp(event));
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(JournalInvariantError);
  expect(thrown).toMatchObject({ ticket: 5, event: stamp(event) });
  expect((thrown as JournalInvariantError).invariant).toContain(invariant);
};

describe('applyEvent', () => {
  it('builds the record from a launch, its verdict, the merge and the closing', () => {
    expect(
      after(
        launch,
        verdict('GO'),
        pullRequest(),
        merged(),
        { type: 'wiki-commit', sha: 'w1' },
        { type: 'closed' },
      ),
    ).toEqual({
      branch: 'agent/5-x',
      sessionId: 's1',
      sha: 'a1',
      failures: 0,
      attempts: [{ at: AT, kind: 'launch', sessionId: 's1', sha: 'a1', completed: true }],
      verdicts: [{ at: AT, sha: 'a1', verdict: 'GO', reasons: [] }],
      pathReviews: [],
      approvedSha: 'a1',
      report: { proofs: ['p'] },
      closingRequest: request,
      pullRequest: 9,
      pullRequestSha: 'a1',
      mergedSha: 'a1',
      wikiCommit: 'w1',
      closedAt: AT,
    });
  });

  it('keeps the session and the sha through a resume that changes nothing, and drops the report', () => {
    const record = after(launch, verdict('STOP'), failure, resume());
    expect(record).toMatchObject({ sessionId: 's1', sha: 'a1', failures: 1 });
    expect(record).not.toHaveProperty('report');
  });

  it('ends the closing as done, or as handed over to a person, who may still hand it back', () => {
    const closed = [launch, verdict('GO'), pullRequest(), merged(), { type: 'closed' } as const];
    expect(after(...closed)?.finished).toBeUndefined();
    expect(after(...closed, { type: 'done' })?.finished).toBe('done');
    expect(after(...closed, { type: 'handed-over' })?.finished).toBe('handed-over');
    expect(after(...closed, { type: 'handed-over' }, { type: 'done' })?.finished).toBe('done');
  });

  it('counts the failures since the last launch only', () => {
    expect(after(launch, failure, resume('a2'), failure)?.failures).toBe(2);
    expect(after(launch, failure, failure, launch)?.failures).toBe(0);
    expect(after(launch, failure, failure, launch, failure)?.failures).toBe(1);
  });

  it("keeps each path reviewer's report, through a launch too, and leaves the approval to the verdict", () => {
    const invalid: NewJournalEvent = {
      type: 'path-review',
      sha: 'a1',
      reviewer: 'ui',
      valid: false,
      defects: ['`defects` is not a list of strings'],
    };
    const record = after(launch, pathReview(['Falta el índice.']), invalid, failure);
    expect(record?.pathReviews).toEqual([
      { at: AT, sha: 'a1', reviewer: 'database', valid: true, defects: ['Falta el índice.'] },
      { at: AT, sha: 'a1', reviewer: 'ui', valid: false, defects: invalid.defects },
    ]);
    expect(after(launch, pathReview([]), verdict('GO'))?.approvedSha).toBe('a1');
    expect(after(launch, verdict('GO'), pathReview([]))?.approvedSha).toBe('a1');
    expect(after(launch, pathReview([]), launch)?.pathReviews).toHaveLength(1);
  });

  it('starts the record again on a launch, keeping the attempts and the verdicts', () => {
    const record = after(launch, verdict('GO'), pullRequest(), { ...launch, sha: 'b1' });
    expect(record).not.toHaveProperty('pullRequest');
    expect(record).toMatchObject({ sha: 'b1', failures: 0 });
    expect(record?.attempts).toHaveLength(2);
    expect(record?.verdicts).toHaveLength(1);
  });

  it('resets the failures on a hand-back, keeping the session and the sha (jhancarlosmj/conductor#31)', () => {
    const handed = after(launch, failure, failure, failure, handBack, resume());
    expect(handed).toMatchObject({ sha: 'a1', sessionId: 's1', failures: 0 });
  });

  it('keeps the question open, with the sha, until its answer, which resets the failures', () => {
    const asked = after(launch, failure, failure, resume('b1'), question);
    expect(asked).toMatchObject({
      sha: 'b1',
      failures: 2,
      question: { at: AT, question: '¿A o B?', options: ['A', 'B'], recommendation: 'A.' },
    });

    const answered = after(launch, failure, failure, resume('b1'), question, answer, resume());
    expect(answered).not.toHaveProperty('question');
    expect(answered).toMatchObject({ sha: 'b1', sessionId: 's1', failures: 0 });
  });

  it('drops an open question on a launch', () => {
    expect(after(launch, question, launch)).not.toHaveProperty('question');
  });

  it('keeps the latest base advance, and whether an attempt followed it, until a launch', () => {
    expect(after(launch, advanced())?.baseAdvance).toEqual({
      at: AT,
      from: 'base1',
      to: 'base2',
      resumed: false,
    });
    expect(after(launch, advanced(), resume('b1'))?.baseAdvance).toMatchObject({ resumed: true });
    expect(
      after(launch, advanced(), resume('b1'), advanced('base3', 'base2'))?.baseAdvance,
    ).toEqual({ at: AT, from: 'base2', to: 'base3', resumed: false });
    expect(after(launch, advanced(), resume('b1'), failure)?.baseAdvance).toMatchObject({
      to: 'base2',
      resumed: true,
    });
    expect(after(launch, advanced(), launch)).not.toHaveProperty('baseAdvance');
  });

  it('counts no failure for a base advance', () => {
    expect(after(launch, advanced(), resume('b1'), advanced('base3'))?.failures).toBe(0);
  });

  it('merges nothing after a base advance without a GO on the new sha', () => {
    expect(after(launch, verdict('GO'), advanced())).not.toHaveProperty('approvedSha');
    breaks([launch, verdict('GO'), pullRequest(), advanced()], merged(), 'merges the sha reviewed');
    breaks(
      [launch, verdict('GO'), advanced(), resume('b1')],
      pullRequest('b1'),
      'needs a GO on b1',
    );
    breaks([launch, verdict('GO'), advanced(), resume('b1')], pullRequest(), 'needs a GO on a1');
    expect(
      after(launch, verdict('GO'), advanced(), resume('b1'), verdict('GO', 'b1'), pullRequest('b1'))
        ?.pullRequest,
    ).toBe(9);
  });

  it('keeps the checks pending on the approved sha, with when they started, until the merge', () => {
    expect(after(launch, verdict('GO'), pullRequest(), checksPending())?.checksPending).toEqual({
      at: AT,
      sha: 'a1',
      pullRequest: 9,
    });
    const merge = after(launch, verdict('GO'), pullRequest(), checksPending(), merged());
    expect(merge?.mergedSha).toBe('a1');
    expect(merge).not.toHaveProperty('checksPending');
  });

  it('keeps the sha of the latest pull request, which a failure does not drop', () => {
    expect(after(launch, verdict('GO'), pullRequest(), failure)).toMatchObject({
      pullRequest: 9,
      pullRequestSha: 'a1',
    });
    expect(after(launch, verdict('GO'), pullRequest(), failure)).not.toHaveProperty('approvedSha');
  });

  it('measures the time since an event on the clock it stamps events with', async () => {
    let now = Date.parse(AT);
    const journal = new MemoryJournal(() => new Date(now).toISOString());
    now += 90_000;
    expect(journal.elapsedSince(AT)).toBe(90_000);
    expect(journal.elapsedSince(null)).toBe(Infinity);
  });

  it.each([
    ['a failure', [failure]],
    ['a base advance', [advanced()]],
    ['a resume', [resume('b1')]],
    ['a launch', [launch]],
    ['a STOP', [verdict('STOP')]],
    ['a GO on another sha', [verdict('GO', 'b1')]],
  ])('drops the checks pending on %s', (_, events) => {
    expect(
      after(launch, verdict('GO'), pullRequest(), checksPending(), ...events),
    ).not.toHaveProperty('checksPending');
  });

  describe('throws its own error when an event breaks an invariant', () => {
    it('checks pending need the pull request of a GO on their sha, and not the merge', () => {
      breaks([launch, verdict('GO')], checksPending(), 'checks pending need a pull request');
      breaks([], checksPending(), 'a checks-pending needs an attempt');
      breaks(
        [launch, verdict('GO'), pullRequest()],
        checksPending('b1'),
        'checks pending need a GO on b1',
      );
      breaks(
        [launch, verdict('GO'), pullRequest(), failure],
        checksPending(),
        'checks pending need a GO on a1',
      );
      breaks([launch, verdict('GO'), pullRequest(), merged()], checksPending(), 'after the merge');
    });

    it("a base advance needs the agent's sha, and not the merge", () => {
      breaks([], advanced(), 'a base-advanced needs an attempt');
      breaks([{ ...launch, sha: undefined } as NewJournalEvent], advanced(), 'needs an sha');
      breaks([launch, verdict('GO'), pullRequest(), merged()], advanced(), 'after the merge');
    });

    it('a verdict needs an sha', () => {
      breaks([], verdict('GO'), 'a verdict needs an sha');
      breaks([{ ...launch, sha: undefined } as NewJournalEvent], verdict('GO'), 'needs an sha');
    });

    it('a path review needs an sha', () => {
      breaks([], pathReview([]), 'a path review needs an sha');
      breaks([{ ...launch, sha: undefined } as NewJournalEvent], pathReview([]), 'needs an sha');
      breaks([launch], pathReview([], 'b1'), "reviews the agent's a1, not b1");
    });

    it('a pull request needs a GO on its sha', () => {
      breaks([launch], pullRequest(), 'a pull request needs a GO on a1');
      breaks([launch, verdict('STOP')], pullRequest(), 'needs a GO');
      breaks([launch, verdict('GO')], pullRequest('b1'), 'needs a GO on b1');
      breaks([launch, verdict('GO'), failure], pullRequest(), 'needs a GO');
    });

    it('the merge needs the pull request, and merges the sha reviewed', () => {
      breaks([launch, verdict('GO')], merged(), 'the merge needs a pull request');
      breaks([launch, verdict('GO'), pullRequest()], merged('b1'), 'merges a1, not b1');
    });

    it('the wiki commit, the closing and its end need the merge', () => {
      breaks([launch, verdict('GO'), pullRequest()], { type: 'wiki-commit', sha: 'w' }, 'merge');
      breaks([launch, verdict('GO'), pullRequest()], { type: 'closed' }, 'needs the merge');
      breaks([launch, verdict('GO'), pullRequest()], { type: 'done' }, 'needs the merge');
      breaks([launch, verdict('GO'), pullRequest()], { type: 'handed-over' }, 'needs the merge');
    });

    it('no attempt follows the merge', () => {
      breaks([launch, verdict('GO'), pullRequest(), merged()], launch, 'no attempt after');
      breaks([launch, verdict('GO'), pullRequest(), merged()], resume('b1'), 'no attempt after');
    });

    it('a failure needs an attempt', () => {
      breaks([], failure, 'a failure needs an attempt');
    });

    it('a question needs an attempt and no other open question, and not the merge', () => {
      breaks([], question, 'a question needs an attempt');
      breaks([launch, question], question, 'another is open');
      breaks([{ ...launch, sessionId: undefined } as NewJournalEvent], question, 'the session');
      breaks([launch, verdict('GO'), pullRequest(), merged()], question, 'no question after');
    });

    it("a hand-back needs the agent's session and commit, no open question and no merge (jhancarlosmj/conductor#31)", () => {
      breaks([{ ...launch, sha: undefined } as NewJournalEvent], handBack, 'there is none');
      breaks([{ ...launch, sessionId: undefined } as NewJournalEvent], handBack, 'there is none');
      breaks([launch, question], handBack, 'is its answer');
      breaks([launch, verdict('GO'), pullRequest(), merged()], handBack, 'no hand-back after');
    });

    it('an answer needs an open question, and a resume needs the answer first', () => {
      breaks([launch], answer, 'an answer needs an open question');
      breaks([launch, question, answer], answer, 'an answer needs an open question');
      breaks([launch, question], resume(), 'needs its answer first');
    });
  });
});

describe('a journal', () => {
  it('records events, stamps them and returns the new record', async () => {
    const journal = new MemoryJournal(() => AT);

    expect(await journal.read(5)).toBeNull();
    await journal.record(5, launch);
    const record = await journal.record(5, verdict('STOP'));

    expect(record.verdicts).toEqual([{ at: AT, sha: 'a1', verdict: 'STOP', reasons: ['r'] }]);
    expect(await journal.read(5)).toEqual(record);
  });

  it('writes nothing when an event breaks an invariant', async () => {
    const journal = new MemoryJournal(() => AT);
    await journal.record(5, launch);

    await expect(journal.record(5, merged())).rejects.toBeInstanceOf(JournalInvariantError);
    expect(await journal.read(5)).toEqual(after(launch));
  });
});

describe('the unfinished closings', () => {
  const finishing = [launch, verdict('GO'), pullRequest(), merged()];

  it.each([
    ['MemoryJournal', async () => new MemoryJournal(() => AT)],
    [
      'FileJournal',
      async () =>
        new FileJournal(join(await mkdtemp(join(tmpdir(), 'conductor-journal-')), 'journal')),
    ],
  ])('lists in %s the merged tickets whose closing has not ended', async (_, make) => {
    const journal = await make();
    expect(await journal.unfinished()).toEqual([]);
    for (const event of finishing) await journal.record(12, event);
    for (const event of finishing) await journal.record(3, event);
    await journal.record(3, { type: 'closed' });
    for (const event of finishing) await journal.record(4, event);
    await journal.record(4, { type: 'done' });
    for (const event of finishing) await journal.record(6, event);
    await journal.record(6, { type: 'handed-over' });
    await journal.record(7, launch);

    expect(await journal.unfinished()).toEqual([3, 12]);
  });
});

/** A journal folder that does not exist yet, in a fresh temporary folder. */
const journalFolder = async () =>
  join(await mkdtemp(join(tmpdir(), 'conductor-journal-')), 'journal');

describe('the journal files', () => {
  it('reads the events a FileJournal wrote, a snapshot as its events, and null for no file', async () => {
    const dir = await journalFolder();
    expect(await readJournal(dir, 5)).toBeNull();
    // Reading creates nothing, not even the journal's folder.
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });

    await new FileJournal(dir, () => AT).record(5, launch);
    await new FileJournal(dir, () => AT).record(5, verdict('STOP'));
    expect(await readJournal(dir, 5)).toEqual([stamp(launch), stamp(verdict('STOP'))]);

    const old = { branch: 'agent/6-x', sessionId: 's', sha: 'abc', failures: 1, verdicts: [] };
    await writeFile(join(dir, '6.json'), JSON.stringify(old));
    const events = await readJournal(dir, 6);
    expect(events?.map((event) => event.type)).toEqual(['attempt', 'failure']);
    expect(replay(6, events ?? [])).toMatchObject({ sessionId: 's', sha: 'abc', failures: 1 });
  });

  it('throws on a file that is not JSON, as a tick reading it would', async () => {
    const dir = await journalFolder();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '8.json'), '{"events": [');
    await expect(readJournal(dir, 8)).rejects.toThrow(SyntaxError);
  });

  it('refuses a ticket that is not a whole number, so no read leaves the journal', async () => {
    const dir = await journalFolder();
    for (const ticket of ['../../etc/passwd' as unknown as number, -1, 1.5, NaN]) {
      await expect(readJournal(dir, ticket)).rejects.toThrow(RangeError);
      await expect(new FileJournal(dir, () => AT).record(ticket, launch)).rejects.toThrow(
        RangeError,
      );
      await expect(new FileStore(dir).write(ticket, [])).rejects.toThrow(RangeError);
    }
    // Nor does a write it refuses create the journal's folder.
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads every ticket its folder lists, ticket 0 included', async () => {
    const dir = await journalFolder();
    await new FileJournal(dir, () => AT).record(0, launch);
    expect(await readJournal(dir, 0)).toEqual([stamp(launch)]);
    expect(await new FileJournal(dir).unfinished()).toEqual([]);
  });

  it('lists no file whose name the path of a ticket would not give back', async () => {
    const dir = await journalFolder();
    await new FileJournal(dir, () => AT).record(7, launch);
    for (const name of ['007.json', '99999999999999999999.json', '7.json.tmp', 'x.json']) {
      await writeFile(join(dir, name), '{}');
    }
    expect(await new FileStore(dir).tickets()).toEqual([7]);
    expect(await new FileJournal(dir).unfinished()).toEqual([]);
  });
});

describe('FileJournal', () => {
  const directory = journalFolder;
  /** Write `record` as a tick before the event log would have. */
  const writeOld = async (dir: string, record: unknown) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '5.json'), JSON.stringify(record));
  };

  it('reads back the log a previous tick wrote, and nothing for an unknown ticket', async () => {
    const dir = await directory();
    await new FileJournal(dir, () => AT).record(5, launch);
    await new FileJournal(dir, () => AT).record(5, verdict('STOP'));

    expect(await new FileJournal(dir).read(5)).toEqual(after(launch, verdict('STOP')));
    expect(await new FileJournal(dir).read(6)).toBeNull();
    const file = JSON.parse(await readFile(join(dir, '5.json'), 'utf8')) as { events: unknown[] };
    expect(file.events).toEqual([stamp(launch), stamp(verdict('STOP'))]);
  });

  it('reads a record in the format before the log, with the same failures, session and sha', async () => {
    const dir = await directory();
    const old = {
      branch: 'agent/5-x',
      sessionId: 's',
      sha: 'abc',
      failures: 2,
      verdicts: [
        { at: '2026-12-10T10:00:00Z', sha: 'old', verdict: 'STOP', reasons: ['r'] },
        { at: '2026-12-10T11:00:00Z', sha: 'abc', verdict: 'STOP', reasons: ['r'] },
      ],
      report: { proofs: [] },
    };
    await writeOld(dir, old);

    const record = await new FileJournal(dir).read(5);

    expect(record).toMatchObject({
      branch: 'agent/5-x',
      sessionId: 's',
      sha: 'abc',
      failures: 2,
      report: { proofs: [] },
      verdicts: old.verdicts,
    });
    // The next event turns the file into an event log.
    await new FileJournal(dir, () => AT).record(5, resume('def'));
    expect((await new FileJournal(dir).read(5))?.failures).toBe(2);
    expect((await new FileJournal(dir).read(5))?.sha).toBe('def');
  });

  it('reads a record whose merge was refused and whose next verdict was a STOP', async () => {
    const dir = await directory();
    const go = { at: '2026-12-10T10:00:00Z', sha: 'abc', verdict: 'GO', reasons: ['ok'] };
    const stop = { at: '2026-12-10T11:00:00Z', sha: 'abc', verdict: 'STOP', reasons: ['r'] };
    await writeOld(dir, {
      branch: 'agent/5-x',
      sessionId: 's',
      sha: 'abc',
      failures: 1,
      verdicts: [go, stop],
      pullRequest: 9,
    });

    const record = await new FileJournal(dir).read(5);

    expect(record).toMatchObject({ sha: 'abc', failures: 1, pullRequest: 9, verdicts: [go, stop] });
    expect(record).not.toHaveProperty('approvedSha');
  });

  it('reads a merged record in the format of the first closing, attempts included', async () => {
    const dir = await directory();
    const old = {
      branch: 'agent/5-x',
      sessionId: 's',
      sha: 'b2',
      failures: 1,
      verdicts: [
        { at: '2026-12-10T10:00:00Z', sha: 'a1', verdict: 'STOP', reasons: ['r'] },
        { at: '2026-12-10T11:00:00Z', sha: 'b2', verdict: 'GO', reasons: ['ok'] },
      ],
      attempts: [
        { at: '2026-12-10T09:00:00Z', kind: 'run', sessionId: 's', sha: 'a1', completed: true },
        { at: '2026-12-10T10:30:00Z', kind: 'resume', sha: 'b2', completed: true },
      ],
      report: { proofs: [] },
      pullRequest: 9,
      mergedSha: 'b2',
      wikiCommit: 'w',
      closedAt: '2026-12-10T12:00:00Z',
    };
    await writeOld(dir, old);

    expect(await new FileJournal(dir).read(5)).toMatchObject({
      branch: 'agent/5-x',
      sessionId: 's',
      sha: 'b2',
      failures: 1,
      attempts: [
        { kind: 'launch', sha: 'a1' },
        { kind: 'resume', sha: 'b2' },
      ],
      pullRequest: 9,
      mergedSha: 'b2',
      wikiCommit: 'w',
      closedAt: '2026-12-10T12:00:00Z',
    });
  });
});
