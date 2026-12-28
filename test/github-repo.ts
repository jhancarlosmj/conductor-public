// Helpers for the tests that write to a real GitHub test repository. They
// need `gh` logged in and CONDUCTOR_TEST_REPO set to owner/name.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { labelNamed } from '../src/labels.ts';
import { MemoryLocks } from '../src/lock.ts';
import { removeTicketFiles } from '../src/repository.ts';
import { hasTrustedClone, trustedClone } from '../src/trusted-clone.ts';

const run = promisify(execFile);

export const testRepo = (): string => {
  const repo = process.env['CONDUCTOR_TEST_REPO'];
  if (!repo) throw new Error('set CONDUCTOR_TEST_REPO to the owner/name of a test repository');
  return repo;
};

export const gh = async (...args: string[]): Promise<string> => (await run('gh', args)).stdout;

export const ensureLabel = async (repo: string, name: string): Promise<void> => {
  const labels = JSON.parse(
    await gh('label', 'list', '-R', repo, '--limit', '1000', '--json', 'name'),
  );
  if (!(labels as { name: string }[]).some((label) => label.name === name)) {
    const spec = labelNamed(name);
    await gh(
      'label',
      'create',
      name,
      '-R',
      repo,
      ...(spec ? ['--color', spec.color, '--description', spec.description] : []),
    );
  }
};

export const createIssue = async (
  repo: string,
  title: string,
  body: string,
  labels: string[] = [],
): Promise<number> => {
  const args = ['issue', 'create', '-R', repo, '--title', title, '--body', body];
  for (const label of labels) args.push('--label', label);
  const url = (await gh(...args)).trim();
  const number = Number(url.split('/').at(-1));
  await untilIssueResolves(repo, number);
  return number;
};

interface ResolveOptions {
  /** How `gh` is run; the real one unless a test replaces it. */
  readonly view?: (args: string[]) => Promise<string>;
  readonly pauseMs?: number;
  readonly timeoutMs?: number;
}

/**
 * Wait until `gh issue view` resolves the new issue `number`. `gh issue create` goes
 * through REST, and `gh issue view` through GraphQL, which can take a few seconds to see
 * the issue: a test that reads it at once would fail with "Could not resolve to an issue".
 */
export const untilIssueResolves = async (
  repo: string,
  number: number,
  { view = (args) => gh(...args), pauseMs = 500, timeoutMs = 15_000 }: ResolveOptions = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await view(['issue', 'view', String(number), '-R', repo, '--json', 'number']);
      return;
    } catch (error) {
      if (Date.now() + pauseMs > deadline) {
        throw new Error(
          `#${number} of ${repo} did not resolve through GraphQL within ${timeoutMs} ms: ${(error as Error).message}`,
          { cause: error },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
};

/** Record on GitHub that `blocked` is blocked by `blocker`. */
export const addBlocker = async (repo: string, blocked: number, blocker: number): Promise<void> => {
  const id = (await gh('api', `repos/${repo}/issues/${blocker}`, '--jq', '.id')).trim();
  await gh(
    'api',
    '--method',
    'POST',
    `repos/${repo}/issues/${blocked}/dependencies/blocked_by`,
    '-F',
    `issue_id=${id}`,
  );
};

/**
 * Remove what `tickets` left in the clone CONDUCTOR_TEST_CLONE names, when it
 * names one: each ticket's own clone, its walks and the commit the trusted
 * clone kept for it, as the closing does, and nothing on origin (#87). The
 * suites close their tickets directly, so no tick's cleanup ever does it for
 * them. Every suite that opens tickets in CONDUCTOR_TEST_REPO calls it in an
 * afterAll, which runs when its tests fail too (test/test-clones.test.ts
 * checks that each does). A ticket that fails does not stop the others; the
 * first failure is thrown once all have been tried.
 */
export const removeTestClones = async (
  tickets: readonly number[],
  clonePath = process.env['CONDUCTOR_TEST_CLONE'],
): Promise<void> => {
  if (!clonePath) return;
  // With no trusted clone there is no ref to forget, and none is made for it.
  const trusted = hasTrustedClone({ clonePath })
    ? trustedClone({ clonePath, baseBranch: 'unused' }, new MemoryLocks())
    : { forget: async () => undefined };
  const errors: unknown[] = [];
  for (const ticket of tickets) {
    try {
      await removeTicketFiles(clonePath, trusted, ticket);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
};

export const closeIssue = (repo: string, number: number) =>
  gh('issue', 'close', String(number), '-R', repo);

/** An hour: far longer than any suite runs, so a suite running now keeps its issues. */
const LEFTOVER_AFTER_MS = 60 * 60_000;

interface LeftoverOptions {
  /** How `gh` is run; the real one unless a test replaces it. */
  readonly gh?: (args: string[]) => Promise<string>;
  readonly now?: Date;
}

/**
 * Close the issues earlier runs left open in the test repository, and return their
 * numbers. A suite closes what it makes once it ends, but not a run cut short, nor an
 * issue whose create failed before the suite kept its number. Only an issue made more
 * than an hour ago is closed: the repository is the tests' alone, and no suite runs that
 * long. One that does not close is left for the next sweep.
 */
export const closeLeftovers = async (
  repo: string,
  { gh: run = (args) => gh(...args), now = new Date() }: LeftoverOptions = {},
): Promise<number[]> => {
  const listed = JSON.parse(
    await run([
      'issue',
      'list',
      '-R',
      repo,
      '--state',
      'open',
      '--limit',
      '1000',
      '--json',
      'number,createdAt',
    ]),
  ) as { number: number; createdAt: string }[];
  const closed: number[] = [];
  for (const { number, createdAt } of listed) {
    if (now.getTime() - Date.parse(createdAt) <= LEFTOVER_AFTER_MS) continue;
    try {
      await run(['issue', 'close', String(number), '-R', repo, '--reason', 'not planned']);
      closed.push(number);
    } catch {
      // Left for the next sweep.
    }
  }
  return closed;
};

export const labelsOf = async (repo: string, number: number): Promise<string[]> =>
  JSON.parse(
    await gh(
      'issue',
      'view',
      String(number),
      '-R',
      repo,
      '--json',
      'labels',
      '--jq',
      '[.labels[].name]',
    ),
  );

export const defaultBranch = async (repo: string): Promise<string> =>
  (
    await gh('repo', 'view', repo, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name')
  ).trim();

/** A new branch off the default branch with one commit adding `path`; returns its sha. */
export const createBranchWithFile = async (
  repo: string,
  branch: string,
  path: string,
): Promise<string> => {
  const base = await defaultBranch(repo);
  const baseSha = (
    await gh('api', `repos/${repo}/git/ref/heads/${base}`, '--jq', '.object.sha')
  ).trim();
  await gh(
    'api',
    '--method',
    'POST',
    `repos/${repo}/git/refs`,
    '-f',
    `ref=refs/heads/${branch}`,
    '-f',
    `sha=${baseSha}`,
  );
  return (
    await gh(
      'api',
      '--method',
      'PUT',
      `repos/${repo}/contents/${path}`,
      '-f',
      `message=Add ${path}`,
      '-f',
      `content=${Buffer.from(`${branch}\n`).toString('base64')}`,
      '-f',
      `branch=${branch}`,
      '--jq',
      '.commit.sha',
    )
  ).trim();
};

export const deleteBranch = (repo: string, branch: string) =>
  gh('api', '--method', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`);

/** Move `branch` to `sha` as a fast-forward, which GitHub refuses for anything else. */
export const fastForward = (repo: string, branch: string, sha: string) =>
  gh(
    'api',
    '--method',
    'PATCH',
    `repos/${repo}/git/refs/heads/${branch}`,
    '-f',
    `sha=${sha}`,
    '-F',
    'force=false',
  );

/** Set the commit status `context` on `sha`, as a check service outside GitHub Actions would. */
export const setStatus = (
  repo: string,
  sha: string,
  context: string,
  state: 'pending' | 'success' | 'failure' | 'error',
  description?: string,
) =>
  gh(
    'api',
    '--method',
    'POST',
    `repos/${repo}/statuses/${sha}`,
    '-f',
    `state=${state}`,
    '-f',
    `context=${context}`,
    ...(description ? ['-f', `description=${description}`] : []),
  );

export const closePullRequest = (repo: string, number: number) =>
  gh('pr', 'close', String(number), '-R', repo);
