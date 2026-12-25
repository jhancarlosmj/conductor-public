// The wiki clone as the runs of several tickets share it: its commit
// and push wait for the wiki's lock; the trusted clone keeps its own lock
// (trusted-clone.ts, jhancarlosmj/conductor#14), and the project's clone has
// one of its own (repository.ts). The agents commit in clones of their own
// (ADR 0006), but a command that finds a ref's .lock file busy is still tried
// again (host-git.ts). Automatic gc is off for every command of the host, so
// no fetch repacks the refs another command is writing.
import { serialized, WIKI_LOCK, type Locks } from './lock.ts';
import type { Wiki } from './wiki.ts';

/** The wiki, with its commit and push under the wiki's lock. */
export const sharedWiki = (wiki: Wiki, locks: Locks): Wiki =>
  serialized(wiki, locks, WIKI_LOCK, ['apply']);

/** A full sha, of SHA-1 or SHA-256. */
export const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The fetch of the base branch from origin, with a line per ref it read, even when unchanged, and no FETCH_HEAD. */
export const baseFetchArgs = (baseBranch: string): string[] => [
  'fetch',
  '--porcelain',
  '--verbose',
  // FETCH_HEAD is a file an agent may have put a link at.
  '--no-write-fetch-head',
  'origin',
  `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
];

/**
 * The sha origin had for the base, read from the output of the fetch itself
 * (jhancarlosmj/conductor#5). An agent may move any ref of the project's
 * clone, FETCH_HEAD and origin/<base> among them, at any moment, so no ref of
 * a clone is read after the fetch.
 */
export const fetchedBase = (output: string, baseBranch: string): string => {
  const ref = `refs/remotes/origin/${baseBranch}`;
  for (const line of output.split('\n')) {
    const [, sha, name] = /^. \S+ (\S+) (\S+)$/.exec(line) ?? [];
    if (name === ref && sha && SHA.test(sha)) return sha;
  }
  throw new Error(`git fetch gave no sha for ${ref}`);
};
