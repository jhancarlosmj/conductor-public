// The GitHub adapter with `gh` replaced, for what the test repository cannot
// stage on demand.
import { describe, expect, it } from 'vitest';
import {
  manyIssues,
  RECORDED_ISSUES,
  recordedGh,
  type RecordedIssue,
} from '../../test/gh-issues-recorded.ts';
import { attributionIn } from '../attribution.ts';
import { ClosedTicketError } from '../tracker.ts';
import { TriagedMeanwhileError } from '../triage-tracker.ts';
import { CONDUCTOR_FOOTER, CONDUCTOR_MARK } from './github-issues.ts';
import { GitHubTracker } from './github.ts';
import { CONDUCTOR_LABELS } from '../labels.ts';
import { TICKET_STATES } from '../ticket.ts';

describe('GitHubTracker labels', () => {
  it('moves on when a state label was created after it listed the labels', async () => {
    const calls: string[][] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args) => {
        calls.push(args);
        const [noun, verb] = args;
        if (noun === 'label' && verb === 'list') return '[]';
        if (noun === 'label' && verb === 'create') {
          throw new Error('gh label create failed: label with name "agent:queued" already exists');
        }
        if (noun === 'issue' && verb === 'view') return '{"labels":[],"state":"OPEN"}';
        return '';
      },
    });

    await tracker.move(7, null, 'agent:queued', 'En cola.');
    await tracker.move(7, null, 'agent:queued', 'En cola.');

    const verbs = calls.map(([noun, verb]) => `${noun} ${verb}`);
    expect(verbs.filter((v) => v === 'label create')).toHaveLength(1);
    expect(verbs.filter((v) => v === 'issue edit')).toHaveLength(2);
    expect(verbs.filter((v) => v === 'issue comment')).toHaveLength(2);
  });

  it('drops a label with the state in the same edit, only where the ticket carries it', async () => {
    const edits: string[][] = [];
    const run = (labels: string[]) =>
      new GitHubTracker('owner/demo', {
        gh: async (args) => {
          const [noun, verb] = args;
          if (noun === 'label' && verb === 'list') return '[{"name":"agent:done"}]';
          if (noun === 'issue' && verb === 'view') {
            return JSON.stringify({ labels: labels.map((name) => ({ name })), state: 'OPEN' });
          }
          if (noun === 'issue' && verb === 'edit') edits.push(args);
          return '';
        },
      });

    await run(['ready-for-agent', 'agent:review']).move(
      7,
      'agent:review',
      'agent:done',
      'Cerrado.',
      {
        drop: ['ready-for-agent'],
      },
    );
    await run(['agent:review']).move(7, 'agent:review', 'agent:done', 'Cerrado.', {
      drop: ['ready-for-agent'],
    });

    expect(edits).toEqual([
      [
        'issue',
        'edit',
        '7',
        '-R',
        'owner/demo',
        '--add-label',
        'agent:done',
        '--remove-label',
        'ready-for-agent,agent:review',
      ],
      [
        'issue',
        'edit',
        '7',
        '-R',
        'owner/demo',
        '--add-label',
        'agent:done',
        '--remove-label',
        'agent:review',
      ],
    ]);
  });

  it('takes labels in other case for the ones it moves past, drops and finds (jhancarlosmj/conductor#65)', async () => {
    const calls: string[][] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args) => {
        calls.push(args);
        const [noun, verb] = args;
        if (noun === 'label' && verb === 'list') return '[{"name":"Agent:Done"}]';
        if (noun === 'issue' && verb === 'view') {
          return JSON.stringify({
            labels: [{ name: 'Ready-For-Agent' }, { name: 'Agent:Review' }, { name: 'bug' }],
            state: 'OPEN',
          });
        }
        return '';
      },
    });

    await tracker.move(7, 'agent:review', 'agent:done', 'Cerrado.', {
      drop: ['ready-for-agent'],
    });

    // `Agent:Done` is the state label agent:done: it is there, so none is created.
    expect(calls.filter(([noun, verb]) => noun === 'label' && verb === 'create')).toEqual([]);
    expect(calls.find(([noun, verb]) => noun === 'issue' && verb === 'edit')).toEqual([
      'issue',
      'edit',
      '7',
      '-R',
      'owner/demo',
      '--add-label',
      'agent:done',
      '--remove-label',
      'Ready-For-Agent,Agent:Review',
    ]);
  });

  it('creates each state label with the color and the description of the one list (#50)', async () => {
    const created: string[][] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args) => {
        const [noun, verb] = args;
        if (noun === 'label' && verb === 'list') return '[]';
        if (noun === 'label' && verb === 'create') created.push(args);
        if (noun === 'issue' && verb === 'view') return '{"labels":[],"state":"OPEN"}';
        return '';
      },
    });

    for (const state of TICKET_STATES) await tracker.move(7, null, state, 'Movido.');

    expect(created).toEqual(
      TICKET_STATES.map((state) => {
        const label = CONDUCTOR_LABELS.find((l) => l.name === state);
        if (!label) throw new Error(`${state} is not in CONDUCTOR_LABELS`);
        return [
          'label',
          'create',
          state,
          '-R',
          'owner/demo',
          '--color',
          label.color,
          '--description',
          label.description,
        ];
      }),
    );
  });

  it('still fails on any other refusal to create the label', async () => {
    const tracker = new GitHubTracker('owner/demo', {
      gh: async ([noun, verb]) => {
        if (noun === 'label' && verb === 'list') return '[]';
        if (noun === 'label' && verb === 'create')
          throw new Error('gh label create failed: HTTP 403');
        if (noun === 'issue' && verb === 'view') return '{"labels":[],"state":"OPEN"}';
        return '';
      },
    });

    await expect(tracker.move(7, null, 'agent:queued', 'En cola.')).rejects.toThrow('HTTP 403');
  });
});

describe('GitHubTracker.move on a closed issue (jhancarlosmj/conductor#30)', () => {
  /** The recorded reads, with every write noted instead of refused. */
  const recordedWithWrites = () => {
    const gh = recordedGh(RECORDED_ISSUES);
    const writes: string[][] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args) => {
        const [noun, verb] = args;
        if (noun === 'label' && verb === 'list') return '[{"name":"agent:done"}]';
        if (noun === 'issue' && verb === 'view') return gh.run(args);
        writes.push(args.slice(0, 3));
        return '';
      },
    });
    return { tracker, writes };
  };

  it('refuses to move a closed issue still in the state read, and writes nothing', async () => {
    const { tracker, writes } = recordedWithWrites();

    const move = tracker.move(573, 'agent:review', 'agent:queued', 'Reanudo.');

    await expect(move).rejects.toBeInstanceOf(ClosedTicketError);
    await expect(move).rejects.toMatchObject({ ticket: 573 });
    expect(writes).toEqual([]);
  });

  it("moves a closed issue when the move is the Conductor's own closing", async () => {
    const { tracker, writes } = recordedWithWrites();

    await tracker.move(573, 'agent:review', 'agent:done', 'Hecho.', {
      drop: ['ready-for-agent'],
      closing: true,
    });

    expect(writes).toEqual([
      ['issue', 'edit', '573'],
      ['issue', 'comment', '573'],
    ]);
  });

  it('moves an open issue as before', async () => {
    const { tracker, writes } = recordedWithWrites();

    await tracker.move(20, null, 'agent:done', 'Hecho.');

    expect(writes).toEqual([
      ['issue', 'edit', '20'],
      ['issue', 'comment', '20'],
    ]);
  });
});

describe('GitHubTracker comments of the Conductor', () => {
  /** A `gh` over issue #7 with `comments`, those read by REST as GitHubIssues reads them. */
  const issue =
    (comments: { body: string }[]) =>
    async ([noun, verb]: readonly string[]): Promise<string> =>
      noun === 'api' && verb === 'repos/owner/demo/issues/7/comments?per_page=100'
        ? JSON.stringify([
            comments.map(({ body }) => ({
              user: { login: 'jhancarlosmj', type: 'User' },
              body,
              created_at: '2026-12-12T10:00:00Z',
            })),
          ])
        : JSON.stringify({
            number: 7,
            title: 'Ticket',
            body: '',
            labels: [],
            blockedBy: { nodes: [], totalCount: 0 },
          });

  it('marks the comment of every move', async () => {
    const bodies: string[] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async ([noun, verb], stdin) => {
        if (noun === 'label' && verb === 'list') return '[{"name":"agent:queued"}]';
        if (noun === 'issue' && verb === 'view') return '{"labels":[],"state":"OPEN"}';
        if (noun === 'issue' && verb === 'comment') bodies.push(stdin ?? '');
        return '';
      },
    });

    await tracker.move(7, null, 'agent:queued', 'En cola.');

    expect(bodies).toEqual([`En cola.\n\n*Comentario del Conductor*\n\n${CONDUCTOR_MARK}`]);
  });

  it('marks a comment with no move, and edits no label for it (jhancarlosmj/conductor#47)', async () => {
    const writes: string[][] = [];
    const bodies: string[] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args, stdin) => {
        const [noun, verb] = args;
        if (noun === 'issue' && verb === 'view') {
          return '{"labels":[{"name":"agent:review"}],"state":"OPEN"}';
        }
        writes.push(args.slice(0, 3));
        if (noun === 'issue' && verb === 'comment') bodies.push(stdin ?? '');
        return '';
      },
    });

    await tracker.comment(7, 'agent:review', 'Sin PR por ahora.');

    expect(writes).toEqual([['issue', 'comment', '7']]);
    expect(bodies).toEqual([
      `Sin PR por ahora.\n\n*Comentario del Conductor*\n\n${CONDUCTOR_MARK}`,
    ]);
  });

  it("tells the Conductor's comments from a person's on the same login, without footer or mark", async () => {
    const tracker = new GitHubTracker('owner/demo', {
      gh: issue([
        { body: `En cola.\n\n*Comentario del Conductor*\n\n${CONDUCTOR_MARK}` },
        // Written before the footer (#33): the mark alone still tells.
        { body: `Lanzo el agente.\n\n${CONDUCTOR_MARK}` },
        { body: 'Elige la opción A.' },
      ]),
    });

    const { comments } = await tracker.get(7);

    expect(comments.map(({ body, fromConductor }) => ({ body, fromConductor }))).toEqual([
      { body: 'En cola.', fromConductor: true },
      { body: 'Lanzo el agente.', fromConductor: true },
      { body: 'Elige la opción A.', fromConductor: false },
    ]);
  });

  it('signs with a footer that credits no tool', () => {
    const commit = { sha: 'abc', author: 'A <a@b.c>', committer: 'A <a@b.c>' };

    expect(attributionIn({ ...commit, message: `Cerrado.\n\n${CONDUCTOR_FOOTER}` })).toBeNull();
    expect(CONDUCTOR_FOOTER).not.toMatch(/claude|anthropic|\bia\b|\bai\b|agente|bot/i);
  });

  it("keeps the footer in a person's comment that quotes it without the mark", async () => {
    const body = 'Como dice el pie:\n\n*Comentario del Conductor*';
    const tracker = new GitHubTracker('owner/demo', { gh: issue([{ body }]) });

    const { comments } = await tracker.get(7);

    expect(comments.map(({ body, fromConductor }) => ({ body, fromConductor }))).toEqual([
      { body, fromConductor: false },
    ]);
  });
});

describe('GitHubTracker.merge', () => {
  const SHA = 'a'.repeat(40);
  const OLD = 'b'.repeat(40);
  /** A `gh` that answers each `pr view` with the next of `views`, then the last again. */
  const viewing = (...views: { state: string; headRefOid: string }[]) => {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      return JSON.stringify(views.length > 1 ? views.shift() : views[0]);
    };
    return { calls, run };
  };
  const noWait = async () => undefined;
  const merge = (run: (args: string[]) => Promise<string>) =>
    new GitHubTracker('owner/demo', { gh: run, wait: noWait }).merge(12, SHA);

  it('only reads the pull request: the push to the base merged it', async () => {
    const { calls, run } = viewing({ state: 'MERGED', headRefOid: SHA });

    await merge(run);

    expect(calls.every(([noun, verb]) => noun === 'pr' && verb === 'view')).toBe(true);
    expect(calls[0]).toEqual([
      'pr',
      'view',
      '12',
      '-R',
      'owner/demo',
      '--json',
      'state,headRefOid',
    ]);
  });

  it('waits for GitHub to see the push to the base', async () => {
    const { run } = viewing(
      { state: 'OPEN', headRefOid: SHA },
      { state: 'OPEN', headRefOid: SHA },
      { state: 'MERGED', headRefOid: SHA },
    );

    await expect(merge(run)).resolves.toBeUndefined();
  });

  it('waits for GitHub to see the head the rebase pushed, still showing the old one', async () => {
    const { run } = viewing(
      { state: 'OPEN', headRefOid: OLD },
      { state: 'OPEN', headRefOid: SHA },
      { state: 'MERGED', headRefOid: SHA },
    );

    await expect(merge(run)).resolves.toBeUndefined();
  });

  it('throws when the pull request never shows as merged', async () => {
    const { run } = viewing({ state: 'OPEN', headRefOid: SHA });

    await expect(merge(run)).rejects.toThrow(
      'pull request #12 does not show as merged: it is OPEN',
    );
  });

  it('throws when the head of the pull request stays another commit', async () => {
    const { run } = viewing({ state: 'MERGED', headRefOid: OLD });

    await expect(merge(run)).rejects.toThrow(`pull request #12 has its head at ${OLD}, not ${SHA}`);
  });
});

describe('GitHubTracker.checks', () => {
  const SHA = 'a'.repeat(40);
  const OTHER = 'b'.repeat(40);
  const run = (fields: Record<string, unknown>) => ({
    id: 1,
    name: 'test',
    head_sha: SHA,
    status: 'completed',
    conclusion: 'success',
    app: { slug: 'github-actions' },
    output: { title: null, summary: null, text: null },
    ...fields,
  });
  const status = (context: string, state: string, description: string | null = null) => ({
    context,
    state,
    description,
  });

  /** A `gh` that answers as GitHub would for the pull request's head, its check runs, statuses and job logs. */
  const github = ({
    head = SHA,
    runs = [] as unknown[],
    statuses = [] as unknown[],
    logs = {} as Record<number, string>,
  }) => {
    const calls: string[][] = [];
    const gh = async (args: string[]) => {
      calls.push(args);
      const [noun, verb] = args;
      const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (noun === 'pr' && verb === 'view') return `${head}\n`;
      // Two pages each, as `--paginate --slurp` gives them.
      if (path.includes('/check-runs')) {
        return JSON.stringify([
          { total_count: runs.length, check_runs: runs.slice(0, 1) },
          { total_count: runs.length, check_runs: runs.slice(1) },
        ]);
      }
      if (path.endsWith(`/status?per_page=100`)) {
        return JSON.stringify([
          { state: 'pending', statuses: statuses.slice(0, 1) },
          { state: 'pending', statuses: statuses.slice(1) },
        ]);
      }
      const job = /actions\/jobs\/(\d+)\/logs$/.exec(path);
      if (job) {
        const log = logs[Number(job[1])];
        if (log === undefined) throw new Error('gh api failed: HTTP 410: Gone');
        return log;
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    };
    return { calls, tracker: new GitHubTracker('owner/demo', { gh: gh }) };
  };

  it('reads nothing on a pull request whose head GitHub does not show at the sha yet', async () => {
    const { calls, tracker } = github({ head: OTHER, runs: [run({})] });

    expect(await tracker.checks(12, SHA)).toBeNull();
    expect(calls).toEqual([
      ['pr', 'view', '12', '-R', 'owner/demo', '--json', 'headRefOid', '--jq', '.headRefOid'],
    ]);
  });

  it('gives no checks for a commit with none, as in a project that runs no checks', async () => {
    expect(await github({}).tracker.checks(12, SHA)).toEqual([]);
  });

  it('reads every check run and status on the sha, across pages, and none on another sha', async () => {
    const { calls, tracker } = github({
      runs: [
        run({ id: 1, name: 'lint' }),
        run({ id: 2, name: 'build', status: 'in_progress', conclusion: null }),
        run({ id: 3, name: 'e2e', conclusion: 'skipped' }),
        run({ id: 4, name: 'docs', conclusion: 'neutral' }),
        run({ id: 5, name: 'old', head_sha: OTHER, conclusion: 'failure' }),
        run({ id: 6, name: 'queued', status: 'queued', conclusion: null }),
      ],
      statuses: [status('ci/legacy', 'success'), status('ci/deploy', 'pending')],
    });

    expect(await tracker.checks(12, SHA)).toEqual([
      { name: 'lint', state: 'passed' },
      { name: 'build', state: 'pending' },
      { name: 'e2e', state: 'passed' },
      { name: 'docs', state: 'passed' },
      { name: 'queued', state: 'pending' },
      { name: 'ci/legacy', state: 'passed' },
      { name: 'ci/deploy', state: 'pending' },
    ]);
    expect(calls).toContainEqual([
      'api',
      '--paginate',
      '--slurp',
      `repos/owner/demo/commits/${SHA}/check-runs?per_page=100`,
    ]);
    expect(calls).toContainEqual([
      'api',
      '--paginate',
      '--slurp',
      `repos/owner/demo/commits/${SHA}/status?per_page=100`,
    ]);
  });

  it("gives a failed Actions job the end of its log, without GitHub's timestamps", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `2026-12-13T10:00:${i}.1234567Z line ${i}`);
    const { tracker } = github({
      runs: [run({ id: 77, name: 'test', conclusion: 'failure' })],
      logs: { 77: `${lines.join('\r\n')}\r\n` },
    });

    const [check] = (await tracker.checks(12, SHA)) ?? [];

    expect(check?.name).toBe('test');
    expect(check?.state).toBe('failed');
    const log = check?.log?.split('\n') ?? [];
    expect(log).toHaveLength(40);
    expect(log[0]).toBe('line 20');
    expect(log.at(-1)).toBe('line 59');
  });

  it.each(['cancelled', 'action_required', 'stale'])(
    'counts a check run that ended in %s as stopped, with nothing for the agent to fix',
    async (conclusion) => {
      const { calls, tracker } = github({ runs: [run({ conclusion })], logs: { 1: 'boom' } });

      expect(await tracker.checks(12, SHA)).toEqual([{ name: 'test', state: 'stopped' }]);
      expect(calls.some((args) => args.some((arg) => arg.endsWith('/logs')))).toBe(false);
    },
  );

  it('keeps the end of a long log within its cap, without colours', async () => {
    const long = `\x1b[31m${'x'.repeat(10_000)}\x1b[0m`;
    const { tracker } = github({
      runs: [run({ conclusion: 'failure' })],
      logs: { 1: `start\n${long}\n` },
    });

    const [check] = (await tracker.checks(12, SHA)) ?? [];

    expect(check?.log).toBe('x'.repeat(4_000));
  });

  it.each(['failure', 'timed_out', 'startup_failure'])(
    'counts a check run that ended in %s as failed',
    async (conclusion) => {
      const { tracker } = github({ runs: [run({ conclusion })], logs: { 1: 'boom' } });

      expect(await tracker.checks(12, SHA)).toEqual([
        { name: 'test', state: 'failed', log: 'boom' },
      ]);
    },
  );

  it("falls back to the check's own output when its log cannot be read, or it is not an Actions job", async () => {
    const output = { title: 'Lint failed', summary: '3 problems', text: null };
    const { tracker } = github({
      runs: [
        run({ id: 1, name: 'test', conclusion: 'failure', output }),
        run({ id: 2, name: 'sonar', conclusion: 'failure', app: { slug: 'sonar' }, output }),
        run({ id: 3, name: 'bare', conclusion: 'failure' }),
      ],
      logs: { 2: 'never read' },
    });

    expect(await tracker.checks(12, SHA)).toEqual([
      { name: 'test', state: 'failed', log: 'Lint failed\n3 problems' },
      { name: 'sonar', state: 'failed', log: 'Lint failed\n3 problems' },
      { name: 'bare', state: 'failed' },
    ]);
  });

  it('counts a status in failure or error as failed, with its description as its log', async () => {
    const { tracker } = github({
      statuses: [status('ci/a', 'failure', 'Tests failed'), status('ci/b', 'error')],
    });

    expect(await tracker.checks(12, SHA)).toEqual([
      { name: 'ci/a', state: 'failed', log: 'Tests failed' },
      { name: 'ci/b', state: 'failed' },
    ]);
  });
});

// What the two reads return for issues as `gh` prints them: the listing the ticks
// launch from and the ticket they read again before each move.
const trackerOn = (issues: readonly RecordedIssue[] = RECORDED_ISSUES) => {
  const gh = recordedGh(issues);
  return { calls: gh.calls, tracker: new GitHubTracker('owner/demo', { gh: gh.run }) };
};

describe('GitHubTracker.listLabelled', () => {
  it('gives each open issue with the label as a summary, its blockers as GitHub has them', async () => {
    const { tracker } = trackerOn();

    expect(await tracker.listLabelled('ready-for-agent')).toStrictEqual([
      {
        number: 20,
        title: 'Un issue de GitHub se convierte en ticket en un solo sitio',
        labels: ['ready-for-agent'],
        state: null,
        blockers: [{ number: 19, open: false }],
        blockersComplete: true,
      },
      {
        number: 23,
        title: 'Un ticket bloqueado',
        labels: ['ready-for-agent'],
        state: null,
        blockers: [
          { number: 21, open: true },
          { number: 18, open: false },
        ],
        blockersComplete: true,
      },
      {
        number: 33,
        title: 'Un ticket con la lista de bloqueadores cortada',
        labels: ['ready-for-agent'],
        state: null,
        blockers: [{ number: 30, open: false }],
        blockersComplete: false,
      },
    ]);
  });

  it('reads the state from the labels, two of them as a conflict', async () => {
    const { tracker } = trackerOn();

    expect(await tracker.listLabelled('needs-decision')).toStrictEqual([
      {
        number: 40,
        title: 'Dos etiquetas de estado',
        labels: ['agent:review', 'needs-decision'],
        state: { conflict: ['agent:review', 'needs-decision'] },
        blockers: [],
        blockersComplete: true,
      },
    ]);
  });

  it('lists the open issues of the repository itself, never through a label search', async () => {
    const { calls, tracker } = trackerOn();

    // The closed issue carries the label too, and is left out.
    expect((await tracker.listLabelled('agent:review')).map((t) => t.number)).toEqual([40]);
    expect(calls).toHaveLength(1);
    const [args = []] = calls;
    expect(args.slice(0, 4)).toEqual(['issue', 'list', '-R', 'owner/demo']);
    expect(args[args.indexOf('--state') + 1]).toBe('open');
    expect(args[args.indexOf('--limit') + 1]).toBe('2000');
    expect(args).not.toContain('--label');
  });

  it('lists an issue whose label differs from the one asked only in case (jhancarlosmj/conductor#65)', async () => {
    const issues = manyIssues(2).map((issue, at) => ({
      ...issue,
      labels: [{ name: at ? 'Ready-For-Agent' : 'Agent:Review' }],
    }));
    const { tracker } = trackerOn(issues);

    const listed = await tracker.listLabelled('ready-for-agent');

    expect(listed.map((ticket) => ticket.number)).toEqual([issues[1]?.number]);
    expect((await tracker.listLabelled('agent:review')).map((ticket) => ticket.state)).toEqual([
      'agent:review',
    ]);
  });

  it('refuses a listing of 2000 issues, which may be cut, and takes one of 1999', async () => {
    await expect(trackerOn(manyIssues(2000)).tracker.listLabelled('x')).rejects.toThrow(
      'owner/demo has 2000 or more open issues; the listing may be cut',
    );
    await expect(trackerOn(manyIssues(1999)).tracker.listLabelled('x')).resolves.toEqual([]);
  });
});

describe('GitHubTracker.get', () => {
  it('gives the ticket with its body and comments, the mark of the Conductor taken off', async () => {
    const { tracker } = trackerOn();

    expect(await tracker.get(20)).toStrictEqual({
      number: 20,
      title: 'Un issue de GitHub se convierte en ticket en un solo sitio',
      labels: ['ready-for-agent'],
      state: null,
      blockers: [{ number: 19, open: false }],
      blockersComplete: true,
      open: true,
      body: 'Lo que hay que hacer.',
      comments: [
        {
          author: 'demo',
          body: 'Una nota de una persona.',
          fromConductor: false,
          createdAt: '2026-12-18T15:51:10Z',
        },
        // A deleted account shows as no author.
        { author: '', body: 'En cola.', fromConductor: true, createdAt: '2026-12-18T15:52:00Z' },
      ],
    });
  });

  it('gives a closed issue as its labels say, closed, with nothing else of its closing', async () => {
    const { calls, tracker } = trackerOn();

    expect(await tracker.get(573)).toStrictEqual({
      number: 573,
      title: 'Seatbelt run 2026-12-18T16:32:15.091Z',
      labels: ['ready-for-agent', 'agent:review'],
      state: 'agent:review',
      blockers: [],
      blockersComplete: true,
      open: false,
      body: 'Cerrado.',
      comments: [],
    });
    expect(calls[0]?.slice(0, 5)).toEqual(['issue', 'view', '573', '-R', 'owner/demo']);
  });

  it('gives the blockers of a cut list as incomplete', async () => {
    const ticket = await trackerOn().tracker.get(33);

    expect(ticket.blockers).toStrictEqual([{ number: 30, open: false }]);
    expect(ticket.blockersComplete).toBe(false);
  });
});

describe('GitHubTracker for the triage (jhancarlosmj/conductor#57)', () => {
  /** A tracker whose `gh` answers `view` with `labels` and `state`, recording every call. */
  const triageTracker = (labels: string[], state = 'OPEN', known = ['needs-triage']) => {
    const calls: { args: string[]; stdin?: string }[] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args, stdin) => {
        calls.push({ args, ...(stdin === undefined ? {} : { stdin }) });
        const [noun, verb] = args;
        if (noun === 'label' && verb === 'list') {
          return JSON.stringify(known.map((name) => ({ name })));
        }
        if (noun === 'issue' && verb === 'view') {
          return JSON.stringify({ labels: labels.map((name) => ({ name })), state });
        }
        return '';
      },
      wait: async () => undefined,
      readyLabel: 'listo',
    });
    return { tracker, calls, verbs: () => calls.map(({ args }) => `${args[0]} ${args[1]}`) };
  };

  it('lists the open issues with their body and author, a deleted account as none', async () => {
    const calls: string[][] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args) => {
        calls.push(args);
        return JSON.stringify([
          {
            number: 5,
            title: 'Pagos',
            body: 'El cuerpo.',
            author: { login: 'stranger' },
            labels: [{ name: 'bug' }],
          },
          { number: 6, title: 'Huérfana', body: '', author: null, labels: [] },
        ]);
      },
    });

    expect(await tracker.listOpenIssues()).toEqual([
      { number: 5, title: 'Pagos', body: 'El cuerpo.', author: 'stranger', labels: ['bug'] },
      { number: 6, title: 'Huérfana', body: '', author: '', labels: [] },
    ]);
    expect(calls).toEqual([
      [
        'issue',
        'list',
        '-R',
        'owner/demo',
        '--state',
        'open',
        '--limit',
        '2000',
        '--json',
        'number,title,body,author,labels',
      ],
    ]);
  });

  it('refuses a listing that may be cut', async () => {
    const tracker = new GitHubTracker('owner/demo', {
      gh: async () =>
        JSON.stringify(
          Array.from({ length: 2000 }, (_, at) => ({
            number: at + 1,
            title: '',
            body: '',
            author: null,
            labels: [],
          })),
        ),
    });

    await expect(tracker.listOpenIssues()).rejects.toThrow('may be cut');
  });

  it("reads an issue's parent and sub-issues through GraphQL", async () => {
    const calls: string[][] = [];
    const tracker = new GitHubTracker('owner/demo', {
      gh: async (args) => {
        calls.push(args);
        return JSON.stringify({
          data: {
            repository: {
              issue: {
                parent: { number: 1, title: 'La especificación' },
                subIssues: { nodes: [{ number: 7, title: 'El nieto' }] },
              },
            },
          },
        });
      },
    });

    expect(await tracker.relations(5)).toEqual({
      parent: { number: 1, title: 'La especificación' },
      subIssues: [{ number: 7, title: 'El nieto' }],
    });
    expect(calls[0]?.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(calls[0]).toContain('number=5');
    expect(calls[0]).toContain('owner=owner');
    expect(calls[0]).toContain('name=demo');
  });

  it('reads an issue with no parent and no sub-issues', async () => {
    const tracker = new GitHubTracker('owner/demo', {
      gh: async () =>
        JSON.stringify({
          data: { repository: { issue: { parent: null, subIssues: { nodes: [] } } } },
        }),
    });

    expect(await tracker.relations(5)).toEqual({ parent: null, subIssues: [] });
  });

  it('posts the proposal on an untriaged issue, and writes nothing else', async () => {
    const { tracker, calls, verbs } = triageTracker(['bug']);

    await tracker.postProposal(5, 'Propuesta de triaje: `spec`.');

    expect(verbs()).toEqual(['issue view', 'label list', 'issue comment']);
    const comment = calls.find(({ args }) => args[1] === 'comment');
    expect(comment?.stdin).toContain('Propuesta de triaje: `spec`.');
    expect(comment?.stdin?.trimEnd().endsWith(CONDUCTOR_MARK)).toBe(true);
  });

  it('adds needs-triage and no other label on an untriaged issue', async () => {
    const { tracker, calls, verbs } = triageTracker(['bug', 'ready-for-agent']);

    await tracker.addNeedsTriage(5);

    expect(verbs()).toEqual(['issue view', 'issue edit']);
    expect(calls.find(({ args }) => args[1] === 'edit')?.args).toEqual([
      'issue',
      'edit',
      '5',
      '-R',
      'owner/demo',
      '--add-label',
      'needs-triage',
    ]);
  });

  it('creates needs-triage the first time the repository lacks it', async () => {
    const { tracker, calls } = triageTracker([], 'OPEN', []);

    await tracker.postProposal(5, 'Propuesta.');

    expect(calls.find(({ args }) => args[1] === 'create')?.args.slice(0, 3)).toEqual([
      'label',
      'create',
      'needs-triage',
    ]);
  });

  it.each([
    ['a triage label', ['spec'], 'OPEN'],
    ['needs-triage', ['needs-triage'], 'OPEN'],
    ["the project's ready label", ['listo'], 'OPEN'],
    ['a state label', ['agent:review'], 'OPEN'],
    ['a closed issue', [], 'CLOSED'],
  ])('writes nothing on %s, and says a person triaged or closed it', async (_, labels, state) => {
    const { tracker, verbs } = triageTracker(labels, state);

    await expect(tracker.postProposal(5, 'Propuesta.')).rejects.toThrow(TriagedMeanwhileError);
    await expect(tracker.addNeedsTriage(5)).rejects.toThrow(TriagedMeanwhileError);
    expect(verbs()).toEqual(['issue view', 'issue view']);
  });
});
