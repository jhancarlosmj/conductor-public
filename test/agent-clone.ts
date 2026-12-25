// A clone for the suites that run attempts but never review: origin/<base>
// lacks exactly the commits a test names as the agent's, every commit stands
// on top of the base, and every write succeeds without doing anything.
import type { Repository } from '../src/repository.ts';

export const BASE_SHA = 'ba5e'.repeat(10);

export const agentClone = (agentCommits: readonly string[]): Repository => ({
  fetchBase: async () => BASE_SHA,
  readFile: async () => '',
  hasFile: async () => false,
  changedFiles: async () => [],
  touchedFiles: async () => [],
  commits: async () =>
    agentCommits.map((sha) => ({ sha, author: 'Agent', committer: 'Agent', message: 'Change' })),
  standing: async (_, base = BASE_SHA) => ({ place: 'on-top', base, fork: base }),
  branchTip: async () => null,
  receive: async () => undefined,
  push: async () => undefined,
  fastForwardBase: async () => true,
  removeTicket: async () => undefined,
  exportCommand: (sha) => `git archive ${sha}`,
  diffCommand: (base, sha) => `git diff ${base}...${sha}`,
  pushCommand: (branch, sha) => `git push origin ${sha}:refs/heads/${branch}`,
});
