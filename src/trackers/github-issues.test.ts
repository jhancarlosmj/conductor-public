// GitHubIssues on issues as `gh` prints them: the one mapping of an issue to a ticket,
// which the ticks and the Orca panel both read through.
import { describe, expect, it } from 'vitest';
import {
  CLOSED_IN_REVIEW,
  manyIssues,
  READY_BLOCKED,
  RECORDED_ISSUES,
  recordedGh,
  UNLABELLED_CONFLICT,
  type RecordedIssue,
} from '../../test/gh-issues-recorded.ts';
import { CONDUCTOR_FOOTER, CONDUCTOR_MARK, GitHubIssues, unmarked } from './github-issues.ts';

const issuesOn = (issues = RECORDED_ISSUES) => {
  const gh = recordedGh(issues);
  return { calls: gh.calls, issues: new GitHubIssues('owner/demo', gh.run) };
};

describe('GitHubIssues blockers', () => {
  it('gives each blocker open unless GitHub has it closed', async () => {
    const issue = await issuesOn().issues.view(23);

    expect(issue.blockers).toStrictEqual([
      { number: 21, open: true },
      { number: 18, open: false },
    ]);
    expect(issue.blockersComplete).toBe(true);
  });

  it('marks a blocker list GitHub cut as incomplete, keeping the blockers it gave', async () => {
    const issue = await issuesOn().issues.view(33);

    expect(issue.blockers).toStrictEqual([{ number: 30, open: false }]);
    expect(issue.blockersComplete).toBe(false);
  });

  it('takes an issue with no blocker list as one with no blockers', async () => {
    const bare = { ...UNLABELLED_CONFLICT };
    delete bare['blockedBy'];
    const issue = await issuesOn([bare]).issues.view(40);

    expect(issue.blockers).toStrictEqual([]);
    expect(issue.blockersComplete).toBe(true);
  });
});

describe('GitHubIssues.view', () => {
  it('gives an open issue as a ticket with its link and no closing', async () => {
    expect(await issuesOn().issues.view(20)).toStrictEqual({
      number: 20,
      title: 'Un issue de GitHub se convierte en ticket en un solo sitio',
      labels: ['ready-for-agent'],
      state: null,
      blockers: [{ number: 19, open: false }],
      blockersComplete: true,
      url: 'https://github.com/owner/demo/issues/20',
      open: true,
      closedAt: null,
      updatedAt: null,
    });
  });

  it('gives a closed issue as closed, with when it closed and the state its labels say', async () => {
    expect(await issuesOn().issues.view(573)).toStrictEqual({
      number: 573,
      title: 'Seatbelt run 2026-12-18T16:32:15.091Z',
      labels: ['ready-for-agent', 'agent:review'],
      state: 'agent:review',
      blockers: [],
      blockersComplete: true,
      url: 'https://github.com/owner/demo/issues/573',
      open: false,
      closedAt: '2026-12-18T16:32:47Z',
      // The panel keys what it remembers of the labels on it (jhancarlosmj/conductor#35).
      updatedAt: '2026-12-18T16:32:47Z',
    });
  });

  it('reads two state labels as a conflict', async () => {
    expect((await issuesOn().issues.view(40)).state).toStrictEqual({
      conflict: ['agent:review', 'needs-decision'],
    });
  });

  it('gives the thread: the body and the comments as gh prints them', async () => {
    const thread = await issuesOn().issues.viewThread(20);

    expect(thread.body).toBe('Lo que hay que hacer.');
    expect(thread.comments.map(({ author, body }) => ({ author, body }))).toStrictEqual([
      { author: { login: 'demo' }, body: 'Una nota de una persona.' },
      { author: null, body: 'En cola.\n\n<!-- conductor -->' },
    ]);
    expect(thread.closedAt).toBeNull();
  });

  it("gives each comment's author as GitHub's REST API names them, an App's with [bot], from every page (jhancarlosmj/conductor#63)", async () => {
    const issue = {
      ...UNLABELLED_CONFLICT,
      restComments: [
        {
          user: { login: 'conductor-demo[bot]', type: 'Bot' },
          body: 'Uno.',
          created_at: '2026-12-25T11:00:00Z',
        },
        {
          user: { login: 'conductor-demo', type: 'User' },
          body: 'Dos.',
          created_at: '2026-12-25T11:10:00Z',
        },
        { user: null, body: null, created_at: '2026-12-25T11:20:00Z' },
      ],
    };
    const gh = recordedGh([issue]);
    // Two pages, as --paginate --slurp prints them.
    const run = async (args: readonly string[]) =>
      args[0] === 'api'
        ? JSON.stringify((JSON.parse(await gh.run(args)) as unknown[][]).flat().map((c) => [c]))
        : gh.run(args);

    const thread = await new GitHubIssues('owner/demo', run).viewThread(40);

    expect(thread.comments).toStrictEqual([
      { author: { login: 'conductor-demo[bot]' }, body: 'Uno.', createdAt: '2026-12-25T11:00:00Z' },
      { author: { login: 'conductor-demo' }, body: 'Dos.', createdAt: '2026-12-25T11:10:00Z' },
      { author: null, body: '', createdAt: '2026-12-25T11:20:00Z' },
    ]);
  });

  it('names an issue a bot opened as REST does, `<slug>[bot]`, never as the person with its slug', async () => {
    const byApp = { ...UNLABELLED_CONFLICT, author: { is_bot: true, login: 'app/conductor-demo' } };
    const byPerson = {
      ...UNLABELLED_CONFLICT,
      number: 41,
      author: { is_bot: false, login: 'conductor-demo' },
    };
    const reader = issuesOn([byApp, byPerson]).issues;

    expect((await reader.viewThread(40)).author).toStrictEqual({ login: 'conductor-demo[bot]' });
    expect((await reader.viewThread(41)).author).toStrictEqual({ login: 'conductor-demo' });
  });

  it('gives who opened the issue and when, for the start of its conversation (jhancarlosmj/conductor#39)', async () => {
    const thread = await issuesOn().issues.viewThread(20);

    expect(thread.author).toStrictEqual({ login: 'demo' });
    expect(thread.createdAt).toBe('2026-12-18T15:50:00Z');
  });
});

describe('GitHubIssues.list', () => {
  it('lists the open issues, or every one, from the repository and never by label', async () => {
    const { calls, issues } = issuesOn();

    expect((await issues.list({ state: 'open' })).map((i) => i.number)).toEqual([20, 23, 33, 40]);
    expect((await issues.list({ state: 'all' })).map((i) => i.number)).toEqual([
      20, 23, 33, 40, 573,
    ]);
    const states = calls.map((args) => args[args.indexOf('--state') + 1]);
    expect(states).toEqual(['open', 'all']);
    for (const args of calls) {
      expect(args.slice(0, 4)).toEqual(['issue', 'list', '-R', 'owner/demo']);
      expect(args).not.toContain('--label');
    }
  });

  it('gives a closed issue of a listing with its closing time', async () => {
    const closed = (await issuesOn().issues.list({ state: 'all' })).find((i) => !i.open);

    expect(closed).toMatchObject({ number: 573, closedAt: '2026-12-18T16:32:47Z' });
  });

  it('asks for 2000 issues and refuses a listing that reaches them, as it may be cut', async () => {
    const { calls, issues } = issuesOn(manyIssues(2000));

    await expect(issues.list({ state: 'open' })).rejects.toThrow(
      'owner/demo has 2000 or more open issues; the listing may be cut',
    );
    await expect(issues.list({ state: 'all' })).rejects.toThrow(
      'owner/demo has 2000 or more issues; the listing may be cut',
    );
    expect(calls.map((args) => args[args.indexOf('--limit') + 1])).toEqual(['2000', '2000']);
  });

  it('gives a listing of 1999 issues whole', async () => {
    expect(await issuesOn(manyIssues(1999)).issues.list({ state: 'all' })).toHaveLength(1999);
  });

  it('asks every read for the same fields, the body and the comments only for a thread', async () => {
    const { calls, issues } = issuesOn();

    await issues.list({ state: 'all' });
    await issues.view(20);
    await issues.viewThread(20);

    const fields = 'number,title,url,state,closedAt,updatedAt,labels,blockedBy';
    const views = calls.filter(([noun]) => noun === 'issue');
    expect(views.map((args) => args[args.indexOf('--json') + 1])).toEqual([
      fields,
      fields,
      `${fields},author,createdAt,body`,
    ]);
  });

  it("only ever lists and views, and reads a thread's comments by REST, every page (jhancarlosmj/conductor#63)", async () => {
    const { calls, issues } = issuesOn();

    await issues.list({ state: 'all' });
    await issues.view(20);
    await issues.viewThread(20);

    expect(calls).toEqual([
      expect.arrayContaining(['issue', 'list']),
      expect.arrayContaining(['issue', 'view', '20']),
      expect.arrayContaining(['issue', 'view', '20']),
      ['api', 'repos/owner/demo/issues/20/comments?per_page=100', '--paginate', '--slurp'],
    ]);
  });
});

// The Orca panel lists the closed issues only when a state label gives them a column of
// its board, so it no longer reads every closed issue of the repository (jhancarlosmj/conductor#42).
describe('GitHubIssues.listClosedWith', () => {
  const STATES = ['agent:queued', 'agent:running', 'agent:review', 'needs-decision', 'agent:done'];
  const closed = (number: number, labels: string[]): RecordedIssue => ({
    ...CLOSED_IN_REVIEW,
    number,
    url: `https://github.com/owner/demo/issues/${number}`,
    labels: labels.map((name) => ({ id: `LA_${name}`, name, description: '', color: '000000' })),
  });
  const issues = [
    ...RECORDED_ISSUES,
    closed(600, ['agent:done']),
    closed(601, ['ready-for-agent']),
    closed(602, []),
    closed(603, ['needs-decision', 'agent:review']),
    { ...closed(604, ['needs-decision']), blockedBy: READY_BLOCKED['blockedBy'] },
  ];

  it('gives the closed issues with any of the labels, each as the listing of every issue gives it (jhancarlosmj/conductor#42)', async () => {
    const { issues: reader } = issuesOn(issues);

    const listed = await reader.list({ state: 'all' });
    const withState = listed.filter(
      (issue) => !issue.open && issue.labels.some((label) => STATES.includes(label)),
    );
    expect(await reader.listClosedWith(STATES)).toStrictEqual(withState);
    expect(withState.map((issue) => issue.number)).toEqual([573, 600, 603, 604]);
  });

  it('asks the repository’s own GraphQL listing in one call, never `gh issue list --label`, which asks the search API (jhancarlosmj/conductor#42)', async () => {
    const { calls, issues: reader } = issuesOn(issues);

    await reader.listClosedWith(STATES);

    expect(calls).toHaveLength(1);
    const [args = []] = calls;
    expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(args).not.toContain('--label');
    expect(args).toContain('owner=owner');
    expect(args).toContain('name=demo');
  });

  it('reads every page of a long listing (jhancarlosmj/conductor#42)', async () => {
    const many = Array.from({ length: 150 }, (_, index) => closed(700 + index, ['agent:done']));
    const { issues: reader } = issuesOn(many);

    expect(await reader.listClosedWith(STATES)).toHaveLength(150);
  });
});

// The panel reads why a ticket waits for a decision from the Conductor's last comment, and
// cannot load github.ts, which writes (jhancarlosmj/conductor#36).
describe('unmarked', () => {
  it("gives a Conductor's comment without its footer and its mark", () => {
    expect(unmarked(`Elige.\n\n${CONDUCTOR_FOOTER}\n\n${CONDUCTOR_MARK}\n`)).toStrictEqual({
      body: 'Elige.',
      fromConductor: true,
    });
  });

  it('reads a comment written before the footer by its mark alone', () => {
    expect(unmarked(`En cola.\n\n${CONDUCTOR_MARK}`)).toStrictEqual({
      body: 'En cola.',
      fromConductor: true,
    });
  });

  it("keeps a person's comment whole, the footer it quotes included", () => {
    const body = `Como dice el pie:\n\n${CONDUCTOR_FOOTER}`;
    expect(unmarked(body)).toStrictEqual({ body, fromConductor: false });
  });
});
