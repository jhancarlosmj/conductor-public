// Two real tickets from the test repository at once, each with a real
// agent in seatbelt() and a PostgreSQL of its own, through one tick with a cap
// of two. Neither run may break the other's worktree or services: while the
// first agent still runs, a sweep from another process removes neither's
// services and the first worktree is still there; both reach agent:review
// with only their own commit, and nothing is left once they end. The tickets
// carry a ready label of this run alone, so tickets older runs left ready play
// no part. Opens issues in CONDUCTOR_TEST_REPO; CONDUCTOR_TEST_CLONE is a
// clone of it whose .sandcastle/.env holds CLAUDE_CODE_OAUTH_TOKEN. Needs
// Docker up.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type {
  AgentOutcome,
  AgentRun,
  SandboxRunner,
  WithServiceVariables,
} from '../src/agent-runner.ts';
import { parseConfig } from '../src/config.ts';
import { MemoryJournal } from '../src/journal.ts';
import { FileLocks } from '../src/lock.ts';
import { runCloneDir, runExposedDir } from '../src/host-files.ts';
import { GitRepository } from '../src/repository.ts';
import { SandcastleRunner } from '../src/sandcastle-runner.ts';
import { ServicedRunner } from '../src/serviced-runner.ts';
import { DockerServices, type RunningServices, type Services } from '../src/services.ts';
import { tick } from '../src/tick.ts';
import { GitHubTracker } from '../src/trackers/github.ts';
import { containersOf, sweepDeadTestContainers, testProject } from './containers.ts';
import {
  closeIssue,
  closeLeftovers,
  createIssue,
  ensureLabel,
  gh,
  labelsOf,
  removeTestClones,
  testRepo,
} from './github-repo.ts';
import { ping, POSTGRES } from './postgres-service.ts';
import { holdTestRepoForSuite } from './test-repo-lock.ts';
import { testApp } from './project-config.ts';

const run = promisify(execFile);
const repo = testRepo();
const clonePath = process.env['CONDUCTOR_TEST_CLONE'];
if (!clonePath) throw new Error('set CONDUCTOR_TEST_CLONE to a clone of the test repository');
// No other suite that runs a tick on the test repository runs alongside this one (#16).
holdTestRepoForSuite(repo);
// What runs cut short left open, once the repository is this suite's.
beforeAll(() => closeLeftovers(repo), 120_000);

// What an earlier run of a suite with services left as it was cut short (#85).
beforeAll(async () => {
  await sweepDeadTestContainers();
});

const project = testProject('parallel');
const readyLabel = `parallel-run-${process.pid}`;
const docker = new DockerServices({ name: project, services: [POSTGRES] });
/** How long each agent is told to wait before it commits, so the two agents overlap. */
const AGENT_SLEEP_SECONDS = 45;
/** How long the second run waits at most for the first agent's clone to be exposed. */
const FIRST_EXPOSED_TIMEOUT_MS = 120_000;

/**
 * Whether `ticket`'s clone is where its agent's sandbox runs, which it is only
 * while that sandbox runs (ADR 0006).
 */
const exposed = (ticket: number) => existsSync(runExposedDir(clonePath, ticket));

/** Wait until `ticket`'s clone is exposed: its agent's run has begun. */
const firstExposed = async (ticket: number): Promise<void> => {
  const deadline = Date.now() + FIRST_EXPOSED_TIMEOUT_MS;
  while (!exposed(ticket)) {
    if (Date.now() > deadline)
      throw new Error(`clone of ${ticket} not exposed after ${FIRST_EXPOSED_TIMEOUT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
};

/** The project's sweep, run in a process of its own, as another tick's would be. */
const sweepFromAnotherProcess = () =>
  run('node', [
    '--input-type=module',
    '--eval',
    `import { DockerServices } from ${JSON.stringify(join(import.meta.dirname, '..', 'src', 'services.ts'))};
    await new DockerServices({ name: process.argv[1] }).sweep();`,
    project,
  ]);

/** When something began and ended, for one ticket. */
interface Span {
  readonly ticket: number;
  readonly from: number;
  to?: number;
}

const overlap = (a: Span, b: Span) => a.from < (b.to ?? Infinity) && b.from < (a.to ?? Infinity);

/** The real services, recording when each ticket's started and stopped, and their URLs. */
class TimedServices implements Services {
  readonly spans: (Span & { url: string })[] = [];

  async start(ticket: number): Promise<RunningServices> {
    const running = await docker.start(ticket);
    const span: Span & { url: string } = {
      ticket,
      from: Date.now(),
      url: running.variables['TEST_POSTGRES_URL'] ?? '',
    };
    this.spans.push(span);
    return {
      variables: running.variables,
      stop: async () => {
        span.to = Date.now();
        await running.stop();
      },
    };
  }

  sweep() {
    return docker.sweep();
  }
}

/** What the second run saw before its agent started, with the first agent at work. */
interface Midway {
  /** Whether the first agent was still running. */
  readonly firstRunning: boolean;
  /** What each run's PostgreSQL answered after the other process's sweep, by URL. */
  readonly answers: readonly string[];
  /** Whether the first run's clone was still where its sandbox runs. */
  readonly firstExposed: boolean;
}

/**
 * The real sandbox, recording when each agent ran. The second run waits for
 * the first agent to be well under way, then sweeps from another process and
 * checks that the first run's services and clone are still there.
 */
class TimedSandbox implements SandboxRunner {
  readonly spans: (Span & { branch: string; url: string })[] = [];
  midway: Midway | null = null;
  private readonly inner: SandcastleRunner;

  constructor(inner: SandcastleRunner) {
    this.inner = inner;
  }

  async run(agentRun: WithServiceVariables<AgentRun>): Promise<AgentOutcome> {
    const url = agentRun.variables?.['TEST_POSTGRES_URL'] ?? '';
    const span: { -readonly [K in keyof Span]: Span[K] } & { branch: string; url: string } = {
      ticket: agentRun.ticket,
      from: Date.now(),
      branch: agentRun.branch,
      url,
    };
    const first = this.spans[0];
    this.spans.push(span);
    if (first) {
      // The first agent is at work once its clone is exposed; it then waits
      // for AGENT_SLEEP_SECONDS before it commits. The wait is a node timer, not
      // `sleep`: Claude Code refuses a long `sleep` in the foreground, and an agent
      // that cannot wait ends without its completion signal.
      await firstExposed(first.ticket);
      const firstRunning = first.to === undefined;
      await sweepFromAnotherProcess();
      const answers = await Promise.all([first.url, url].map((u) => ping(u).catch(() => 'gone')));
      this.midway = { firstRunning, answers, firstExposed: exposed(first.ticket) };
    }
    // The span is the agent's own, from here: the wait above is not the run.
    span.from = Date.now();
    try {
      return await this.inner.run(agentRun);
    } finally {
      span.to = Date.now();
    }
  }

  resume: SandboxRunner['resume'] = (resume) => this.inner.resume(resume);
  review: SandboxRunner['review'] = (review) => this.inner.review(review);
  screenWalk: SandboxRunner['screenWalk'] = (walk) => this.inner.screenWalk(walk);
}

const opened: number[] = [];
afterAll(async () => {
  for (const number of opened) await closeIssue(repo, number).catch(() => undefined);
  await gh('label', 'delete', readyLabel, '-R', repo, '--yes').catch(() => undefined);
  const left = await containersOf(project).catch(() => []);
  if (left.length) await run('docker', ['rm', '--force', '--volumes', ...left]);
  // Its clones too, the run failed or not: no tick cleans them, as none closes its tickets (#87).
  await removeTestClones(opened, clonePath);
});

it('takes two real tickets to agent:review at once, without either breaking the other', async () => {
  const login = (await gh('api', 'user', '--jq', '.login')).trim();
  const base = (
    await gh('repo', 'view', repo, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name')
  ).trim();
  const pinnedIssue = await createIssue(repo, `Parallel brake ${new Date().toISOString()}`, '');
  opened.push(pinnedIssue);
  const config = parseConfig({
    name: project,
    tracker: { kind: 'github', repo },
    pinnedIssue,
    clonePath,
    baseBranch: base,
    branchPrefix: 'agent/',
    trustedAuthors: [login],
    ...testApp(),
    readyLabel,
    maxParallelTickets: 2,
    agent: { model: 'claude-haiku-5-5', maxTurns: 20 },
    services: [POSTGRES],
  });
  await ensureLabel(repo, config.readyLabel);
  const tickets: number[] = [];
  for (const name of ['one', 'two']) {
    const number = await createIssue(
      repo,
      `Parallel run ${name} ${new Date().toISOString()}`,
      `First run the shell command \`node -e "setTimeout(() => {}, ${AGENT_SLEEP_SECONDS * 1000})"\` and wait for it to end. Then create a file named \`parallel-${name}.md\` at the repository root containing the single line \`hello from ${name}\`, and commit it. Change no other file.`,
      [config.readyLabel],
    );
    opened.push(number);
    tickets.push(number);
  }

  const tracker = new GitHubTracker(repo);

  const locks = new FileLocks(join(clonePath, '.sandcastle', 'locks'));
  const services = new TimedServices();
  const sandbox = new TimedSandbox(new SandcastleRunner(config, { locks }));
  const result = await tick({
    config,
    tracker,
    runner: await ServicedRunner.swept(sandbox, services),
    repository: new GitRepository({ ...config, locks }),
    journal: new MemoryJournal(),
    locks,
  });

  const [first, second] = tickets as [number, number];
  expect(result).toEqual({
    moved: [
      { ticket: first, state: 'agent:review' },
      { ticket: second, state: 'agent:review' },
    ],
  });
  for (const number of tickets) expect(await labelsOf(repo, number)).toContain('agent:review');

  // The two agents ran at the same time, each with a PostgreSQL of its own.
  const [runOne, runTwo] = tickets.map((n) => sandbox.spans.find((s) => s.ticket === n));
  expect(runOne && runTwo && overlap(runOne, runTwo)).toBe(true);
  const [dbOne, dbTwo] = tickets.map((n) => services.spans.find((s) => s.ticket === n));
  expect(dbOne && dbTwo && overlap(dbOne, dbTwo)).toBe(true);
  expect(dbOne?.url).not.toBe(dbTwo?.url);
  // With the first agent still at work, another process's sweep left both
  // runs' services alone, and the first clone was still where its sandbox runs.
  expect(sandbox.midway?.firstRunning).toBe(true);
  for (const answer of sandbox.midway?.answers ?? []) expect(['S', 'N']).toContain(answer);
  expect(sandbox.midway?.answers).toHaveLength(2);
  expect(sandbox.midway?.firstExposed).toBe(true);
  expect(await containersOf(project)).toEqual([]);

  // Each branch holds its own file and only that one, and each clone is back
  // out of its sandbox's reach.
  const branches = await Promise.all(
    tickets.map(
      async (n) => (await tracker.get(n)).comments.at(-1)?.body.match(/`(agent\/[^`]+)`/)?.[1],
    ),
  );
  for (const [index, name] of ['one', 'two'].entries()) {
    const branch = branches[index];
    expect(branch).toBeDefined();
    // Each branch is in its ticket's own clone, where its agent ran (ADR 0006).
    const ticketClone = runCloneDir(clonePath, tickets[index] as number);
    const inClone = async (...args: string[]) =>
      (await run('git', ['-C', ticketClone, ...args])).stdout;
    const changed = await inClone('diff', '--name-only', `origin/${base}...${branch}`);
    expect(changed.trim().split('\n')).toEqual([`parallel-${name}.md`]);
    expect((await inClone('show', `${branch}:parallel-${name}.md`)).trim()).toBe(
      `hello from ${name}`,
    );
    const log = await inClone('log', '--format=%an%n%B', `origin/${base}..${branch}`);
    expect(log).not.toMatch(/co-authored-by|claude|anthropic/i);
    expect(exposed(tickets[index] as number)).toBe(false);
  }
});
