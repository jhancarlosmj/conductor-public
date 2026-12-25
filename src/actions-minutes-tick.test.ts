// tick() with a budget of Actions minutes (jhancarlosmj/conductor#47): a pull
// request costs minutes of CI, so a tick that reads fewer minutes left than the
// reserve opens none, and every step that runs no CI goes on. The tracker is in
// memory, the sandbox is scripted, the clone is a real git repository, and the
// minutes come from a usage the test sets.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import { GitFixture } from '../test/git-fixture.ts';
import { ScriptedRunner } from '../test/scripted-runner.ts';
import type { AgentOutcome, ReviewRun } from './agent-runner.ts';
import { ACTIONS_HOLD_OPENING, type ActionsUsage } from './actions-minutes.ts';
import type { ProjectConfig } from './config.ts';
import { MemoryJournal } from './journal.ts';
import { MemoryLocks } from './lock.ts';
import { GitRepository } from './repository.ts';
import { tick } from './tick.ts';
import { tickSummary } from './tick-summary.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { testProject } from '../test/project-config.ts';

const POLICY = {
  protectedPaths: ['.conductor/**'],
  verdictReviewer: { prompt: '.claude/agents/release-reviewer.md', model: 'claude-test' },
};
const REVIEWER = '---\nname: release-reviewer\n---\nYou are the release reviewer.';
const PINNED = 99;
const BRANCH = 'agent/5-anadir-el-saludo';

let git: GitFixture;
let tracker: MemoryTracker;
let journal: MemoryJournal;
let runner: ScriptedRunner;
let config: ProjectConfig;

/** Minutes used this month as the test sets them, and every month asked for. */
class SetUsage implements ActionsUsage {
  used: number | Error = 0;
  readonly asked: Date[] = [];

  async minutesUsed(at: Date) {
    this.asked.push(at);
    if (this.used instanceof Error) throw this.used;
    return { minutes: this.used, unknownSkus: [] };
  }
}
let usage: SetUsage;

const go = (review: ReviewRun) => ({
  ticket: review.ticket,
  commit: review.sha,
  verdict: 'GO',
  reasons: ['Cumple los criterios.'],
});

const agentCommits = async ({
  ticket,
  branch,
}: {
  ticket: number;
  branch: string;
}): Promise<AgentOutcome> => {
  const sha = await (
    await git.runClone(ticket)
  ).commitOnBranch(branch, { 'src/hello.ts': 'export const hello = 1;\n' });
  return { completed: true, commits: [sha], sessionId: 'session-1', report: { proofs: [] } };
};

const run = () =>
  tick({
    config,
    tracker,
    runner,
    repository: new GitRepository({ ...config, locks: new MemoryLocks() }),
    journal,
    actionsUsage: usage,
  });

const conductorComments = (number: number) =>
  tracker
    .issue(number)
    .comments.filter((comment) => comment.author === 'conductor')
    .map((comment) => comment.body);

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => expectMentionsOnlyWhenNeeded(tracker));

beforeEach(async () => {
  git = await GitFixture.create({
    '.conductor/policy.json': JSON.stringify(POLICY),
    '.claude/agents/release-reviewer.md': REVIEWER,
    'README.md': 'demo\n',
  });
  config = testProject({
    name: 'demo',
    tracker: { kind: 'github', repo: 'owner/demo' },
    clonePath: git.clone,
    baseBranch: git.base,
    branchPrefix: 'agent/',
    readyLabel: 'ready-for-agent',
    trustedAuthors: ['jhancarlosmj', 'conductor'],
    policyPath: '.conductor/policy.json',
    pinnedIssue: PINNED,
    agent: { model: 'claude-test' },
    actionsMinutes: { budget: 2000, reserve: 100 },
  });
  tracker = new MemoryTracker('conductor');
  tracker.add({ number: PINNED });
  journal = new MemoryJournal();
  runner = new ScriptedRunner(agentCommits, agentCommits, go);
  usage = new SetUsage();
  tracker.add({ number: 5, title: 'Añadir el saludo', labels: ['ready-for-agent'] });
});

describe('a budget of Actions minutes (jhancarlosmj/conductor#47)', () => {
  it('with fewer minutes left than the reserve, opens no pull request and says so once; with enough, opens it', async () => {
    usage.used = 2020;
    // The agent runs: no CI is spent on it.
    await run();
    expect(tracker.stateOf(5)).toBe('agent:review');

    // The reviewer runs and gives its GO, but the pull request waits.
    const held = await run();
    expect(runner.reviews).toHaveLength(1);
    expect(held).toMatchObject({
      moved: [],
      actionsMinutes: { used: 2020, budget: 2000, reserve: 100 },
      heldForMinutes: [5],
    });
    expect(await git.pushes()).toEqual([]);
    expect(tracker.pullRequests).toEqual([]);
    expect(tracker.stateOf(5)).toBe('agent:review');
    const holds = () =>
      conductorComments(5).filter((body) => body.startsWith(ACTIONS_HOLD_OPENING));
    expect(holds()).toHaveLength(1);
    expect(holds()[0]).toContain('2020');

    // Still short: held again, with no second comment and no second review.
    usage.used = 1950;
    expect(await run()).toMatchObject({ moved: [], heldForMinutes: [5] });
    expect(holds()).toHaveLength(1);
    expect(runner.reviews).toHaveLength(1);
    expect(tracker.stateOf(5)).toBe('agent:review');

    // Enough left: the pull request opens, without reviewing again.
    usage.used = 300;
    const opened = await run();
    expect(opened).not.toHaveProperty('heldForMinutes');
    expect(opened.actionsMinutes).toEqual({ used: 300, budget: 2000, reserve: 100 });
    expect(runner.reviews).toHaveLength(1);
    expect(tracker.pullRequests).toHaveLength(1);
    expect(await git.pushes()).toEqual([{ ref: `refs/heads/${BRANCH}`, sha: expect.any(String) }]);
    expect(holds()).toHaveLength(1);
  });

  it('reads the minutes once per tick, for the month the tick runs in', async () => {
    await run();
    expect(usage.asked).toHaveLength(1);
    await run();
    expect(usage.asked).toHaveLength(2);
  });

  it('with the minutes unread, opens the pull request as before and says why in the tick log', async () => {
    usage.used = new Error('gh api failed: HTTP 403');
    await run();
    const report = await run();

    expect(tracker.pullRequests).toHaveLength(1);
    expect(report.actionsMinutes).toEqual({ problem: 'gh api failed: HTTP 403' });
    expect(report).not.toHaveProperty('heldForMinutes');
    const lines = tickSummary({
      project: 'demo',
      pinnedIssue: PINNED,
      report,
      failed: false,
      at: new Date('2026-12-22T10:00:00Z'),
    });
    expect(lines.filter((line) => line.includes('actions minutes unread'))).toEqual([
      'demo: actions minutes unread, pull requests open as before: gh api failed: HTTP 403',
    ]);
  });

  it('without actionsMinutes in the configuration, reads no minutes and reports as today', async () => {
    config = { ...config };
    delete (config as { actionsMinutes?: unknown }).actionsMinutes;
    usage.used = 5000;
    await run();
    const report = await run();

    expect(usage.asked).toEqual([]);
    expect(report).toEqual({ moved: [] });
    expect(tracker.pullRequests).toHaveLength(1);
  });
});
