// The seatbelt suites that run a real tick share one test repository,
// CONDUCTOR_TEST_REPO, and its clone, CONDUCTOR_TEST_CLONE: the project's
// slots, the tickets ready under its default label, its trusted clone and its
// run clones. Two such suites at once, in one vitest run or in two (another
// worktree, another session), take each other's slots or tickets: a tick that
// finds both slots held by the other suite's tick moves nothing
// (jhancarlosmj/conductor#16), and a tick suite that lists the default ready
// label finds the other suite's ticket too. vitest's fileParallelism reaches
// only the files of one vitest run, so each of these suites holds the test
// repository for its whole vitest run under a file lock instead, and waits
// while another suite holds it. The lock is named after the repository, not
// the clone, because two clones of one repository still share its tickets. It
// lives in a folder of this host that no tick and no Sweep reads, and a suite
// that died leaves a lock the next one takes over (lock.ts).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { FileLocks, type Release } from '../src/lock.ts';

/** The folder of the test repositories' locks on this host. */
const LOCKS_DIR = join(homedir(), '.conductor', 'test-locks');

/** How long a suite waits at most for another suite to let the repository go. */
const HOLD_TIMEOUT_MS = 30 * 60_000;

/** The lock a suite holds on the test repository `repo` (owner/name). */
const lockOf = (repo: string) => `seatbelt-${repo.replace(/[^A-Za-z0-9._-]/g, '-')}`;

/**
 * Take the test repository `repo` for this process, waiting while another
 * process holds it. Throws once `timeoutMs` has passed without it.
 */
export const holdTestRepo = async (
  repo: string,
  {
    locksDir = LOCKS_DIR,
    pollMs = 1_000,
    timeoutMs = HOLD_TIMEOUT_MS,
  }: { readonly locksDir?: string; readonly pollMs?: number; readonly timeoutMs?: number } = {},
): Promise<Release> => {
  const locks = new FileLocks(locksDir);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const release = await locks.take(lockOf(repo));
    if (release) return release;
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`another suite held the test repository ${repo} for over ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  }
};

/**
 * Hold the test repository `repo` from before the suite's first test until
 * after its last hook. Call it before the suite registers any other hook:
 * vitest runs afterAll hooks last registered first, so the repository is let
 * go only once the suite's own teardown has ended.
 */
export const holdTestRepoForSuite = (repo: string): void => {
  let release: Release | undefined;
  beforeAll(async () => {
    release = await holdTestRepo(repo);
  }, HOLD_TIMEOUT_MS + 60_000);
  afterAll(async () => {
    await release?.();
  });
};
