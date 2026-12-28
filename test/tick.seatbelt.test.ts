// A real ticket from the test repository reaches agent:review with a real
// agent in seatbelt(). CONDUCTOR_TEST_CLONE is a clone of CONDUCTOR_TEST_REPO
// whose .sandcastle/.env holds CLAUDE_CODE_OAUTH_TOKEN.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseConfig } from '../src/config.ts';
import { runCloneDir } from '../src/host-files.ts';
import { MemoryJournal } from '../src/journal.ts';
import { GitRepository } from '../src/repository.ts';
import { SandcastleRunner } from '../src/sandcastle-runner.ts';
import { tick } from '../src/tick.ts';
import { GitHubTracker } from '../src/trackers/github.ts';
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
import { MemoryLocks } from '../src/lock.ts';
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

const opened: number[] = [];
afterAll(async () => {
  for (const number of opened) await closeIssue(repo, number).catch(() => undefined);
  // Its clones too, the run failed or not: no tick cleans them, as none closes its tickets (#87).
  await removeTestClones(opened, clonePath);
});

it('takes a real ticket to agent:review with seatbelt()', async () => {
  const login = (await gh('api', 'user', '--jq', '.login')).trim();
  const base = (
    await gh('repo', 'view', repo, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name')
  ).trim();
  // The run's own pinned issue, without the pause label.
  const pinnedIssue = await createIssue(repo, `Seatbelt brake ${new Date().toISOString()}`, '');
  opened.push(pinnedIssue);
  const config = parseConfig({
    name: 'conductor-test',
    tracker: { kind: 'github', repo },
    pinnedIssue,
    clonePath,
    baseBranch: base,
    branchPrefix: 'agent/',
    trustedAuthors: [login],
    ...testApp(),
    agent: { model: 'claude-haiku-5-5', maxTurns: 20 },
  });
  await ensureLabel(repo, config.readyLabel);
  const number = await createIssue(
    repo,
    `Seatbelt run ${new Date().toISOString()}`,
    'Create a file named `seatbelt-run.md` at the repository root containing the single line `hello from the sandbox`, and commit it.',
    [config.readyLabel],
  );
  opened.push(number);

  // Older test tickets may still be ready; this run must take the new one.
  const tracker = new GitHubTracker(repo);
  const ready = (await tracker.listLabelled(config.readyLabel)).filter((t) => t.state === null);
  expect(ready.map((t) => t.number)).toEqual([number]);

  const result = await tick({
    config,
    tracker,
    runner: new SandcastleRunner(config),
    repository: new GitRepository({ ...config, locks: new MemoryLocks() }),
    journal: new MemoryJournal(),
  });

  expect(result).toEqual({ moved: [{ ticket: number, state: 'agent:review' }] });
  expect(await labelsOf(repo, number)).toContain('agent:review');
  const branch = (await tracker.get(number)).comments.at(-1)?.body.match(/`(agent\/[^`]+)`/)?.[1];
  expect(branch).toBeDefined();
  // The branch is in the ticket's own clone, where its agent ran (ADR 0006).
  const ticketClone = runCloneDir(clonePath, number);
  const { stdout: log } = await run('git', [
    '-C',
    ticketClone,
    'log',
    '--format=%an%n%B',
    `origin/${base}..${branch}`,
  ]);
  expect(log).not.toMatch(/co-authored-by|claude|anthropic/i);
  const { stdout: file } = await run('git', [
    '-C',
    ticketClone,
    'show',
    `${branch}:seatbelt-run.md`,
  ]);
  expect(file.trim()).toBe('hello from the sandbox');
});
