// The GitHub adapter against a real test repository: `pnpm run test:github`
// with CONDUCTOR_TEST_REPO=owner/name. It opens issues and pull requests
// there and closes them at the end.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addBlocker,
  closeIssue,
  closeLeftovers,
  closePullRequest,
  createBranchWithFile,
  createIssue,
  defaultBranch,
  deleteBranch,
  ensureLabel,
  fastForward,
  gh,
  labelsOf,
  removeTestClones,
  setStatus,
  testRepo,
} from '../../test/github-repo.ts';
import { trackerContract } from '../../test/tracker-contract.ts';
import { TICKET_STATES } from '../ticket.ts';
import { GitHubTracker } from './github.ts';

const READY = 'ready-for-agent';
const repo = testRepo();
const tracker = new GitHubTracker(repo);
const opened: number[] = [];
let blocker = 0;
let ticket = 0;
let login = '';

beforeAll(async () => {
  // What runs cut short left open (test/github-repo.ts).
  await closeLeftovers(repo);
  login = (await gh('api', 'user', '--jq', '.login')).trim();
  await ensureLabel(repo, READY);
  const stamp = new Date().toISOString();
  blocker = await createIssue(repo, `Blocker ${stamp}`, 'Blocks the ticket.');
  ticket = await createIssue(repo, `Ticket ${stamp}`, 'The ticket body.', [READY]);
  opened.push(blocker, ticket);
  await addBlocker(repo, ticket, blocker);
});

afterAll(async () => {
  for (const number of opened) await closeIssue(repo, number).catch(() => undefined);
  // Its tickets have no clone, but any suite that opens tickets removes theirs (#87).
  await removeTestClones(opened);
});

describe('GitHubTracker', () => {
  it('lists a labelled ticket with its open blocker and no state', async () => {
    const found = (await tracker.listLabelled(READY)).find((t) => t.number === ticket);
    expect(found).toMatchObject({
      state: null,
      blockers: [{ number: blocker, open: true }],
      blockersComplete: true,
    });
  });

  it('sees the blocker closed once it is closed', async () => {
    await closeIssue(repo, blocker);
    const found = (await tracker.listLabelled(READY)).find((t) => t.number === ticket);
    expect(found?.blockers).toEqual([{ number: blocker, open: false }]);
  });

  it('reads the ticket back with its body and comments', async () => {
    await tracker.move(ticket, null, 'agent:queued', 'Un comentario\n\ncon `código`.');
    const read = await tracker.get(ticket);
    expect(read.body).toBe('The ticket body.');
    expect(read.comments.at(-1)).toMatchObject({
      author: login,
      body: 'Un comentario\n\ncon `código`.',
    });
  });
});

// The same state and move tests as the tracker in memory, on issues of their own.
describe('GitHubTracker states and moves', () => {
  beforeAll(async () => {
    for (const state of TICKET_STATES) await ensureLabel(repo, state);
  });

  trackerContract(() => ({
    tracker,
    ticket: async (labels) => {
      const number = await createIssue(repo, `Move ${new Date().toISOString()}`, '', [...labels]);
      opened.push(number);
      return number;
    },
    labels: (number) => labelsOf(repo, number),
    comments: async (number) => (await tracker.get(number)).comments.map((c) => c.body),
  }));
});

describe('GitHubTracker.close', () => {
  it('replaces the body and closes the ticket as completed', async () => {
    const closing = await createIssue(repo, `Closing ${new Date().toISOString()}`, '- [ ] a');
    opened.push(closing);

    await tracker.close(closing, '- [x] a');

    const view = JSON.parse(
      await gh('issue', 'view', String(closing), '-R', repo, '--json', 'body,state,stateReason'),
    );
    expect(view).toEqual({ body: '- [x] a', state: 'CLOSED', stateReason: 'COMPLETED' });
  });
});

describe('GitHubTracker pull requests', () => {
  const branch = `conductor-test/${Date.now()}`;
  let sha = '';
  let base = '';

  beforeAll(async () => {
    base = await defaultBranch(repo);
    sha = await createBranchWithFile(repo, branch, `conductor-test-${Date.now()}.md`);
  });

  afterAll(async () => {
    await deleteBranch(repo, branch).catch(() => undefined);
  });

  it('opens a pull request, takes it over when opened again, and sees it merged by a push to the base', async () => {
    const request = {
      ticket: ticket,
      branch,
      base,
      title: `Test PR ${branch}`,
      body: 'First body.',
    };
    const opened = await tracker.openPullRequest(request);
    const again = await tracker.openPullRequest({ ...request, body: 'Second body.' });
    expect(again.number).toBe(opened.number);
    const body = (
      await gh('pr', 'view', String(opened.number), '-R', repo, '--json', 'body', '--jq', '.body')
    ).trim();
    expect(body).toBe('Second body.');

    await expect(
      new GitHubTracker(repo, { wait: async () => undefined }).merge(opened.number, 'f'.repeat(40)),
    ).rejects.toThrow('not ffff');
    await fastForward(repo, base, sha);
    await tracker.merge(opened.number, sha);
    const state = (
      await gh('pr', 'view', String(opened.number), '-R', repo, '--json', 'state', '--jq', '.state')
    ).trim();
    expect(state).toBe('MERGED');
  });
});

// Only commit statuses here: a personal token cannot create check runs, which
// only a GitHub App can, so the check runs and the log of a failed Actions job
// are tested with `gh` replaced, in github.test.ts.
describe('GitHubTracker checks', () => {
  const branch = `conductor-test/checks-${Date.now()}`;
  const otherBranch = `${branch}-other`;
  // Only the statuses this run sets: the test repository may run checks of its own.
  const context = `conductor-test/${Date.now()}`;
  let sha = '';
  let other = '';
  let pullRequest = 0;

  beforeAll(async () => {
    const base = await defaultBranch(repo);
    sha = await createBranchWithFile(repo, branch, `conductor-checks-${Date.now()}.md`);
    other = await createBranchWithFile(repo, otherBranch, `conductor-other-${Date.now()}.md`);
    pullRequest = (
      await tracker.openPullRequest({
        ticket,
        branch,
        base,
        title: `Test checks ${branch}`,
        body: 'Checks.',
      })
    ).number;
  });

  afterAll(async () => {
    if (pullRequest) await closePullRequest(repo, pullRequest).catch(() => undefined);
    for (const name of [branch, otherBranch]) await deleteBranch(repo, name).catch(() => undefined);
  });

  /** The statuses of this run on `sha`, once GitHub shows `sha` as the pull request's head. */
  const ours = async () => {
    for (let read = 1; ; read++) {
      const checks = await tracker.checks(pullRequest, sha);
      if (checks) {
        return checks
          .filter((check) => check.name.startsWith(context))
          .sort((a, b) => a.name.localeCompare(b.name));
      }
      if (read >= 10) throw new Error(`pull request #${pullRequest} never showed ${sha}`);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  };

  it('reads the statuses on the head of the pull request, and none set on another sha', async () => {
    await setStatus(repo, sha, `${context}/a`, 'pending');
    await setStatus(repo, other, `${context}/other`, 'failure', 'Not this sha.');

    expect(await ours()).toEqual([{ name: `${context}/a`, state: 'pending' }]);

    await setStatus(repo, sha, `${context}/a`, 'success');
    await setStatus(repo, sha, `${context}/b`, 'failure', 'Tests failed.');

    expect(await ours()).toEqual([
      { name: `${context}/a`, state: 'passed' },
      { name: `${context}/b`, state: 'failed', log: 'Tests failed.' },
    ]);
  });

  it('reads nothing on a sha that is not the head of the pull request', async () => {
    expect(await tracker.checks(pullRequest, other)).toBeNull();
  });
});
