import { describe, expect, it } from 'vitest';
import {
  agentRunName,
  journalDir,
  logsDir,
  reviewBranch,
  reviewCopiesDir,
  reviewerRunName,
  runLogFileName,
  sandboxRunsDir,
  trustedCloneDir,
} from './host-files.ts';

/** Sandcastle's log name for a run: the branch, then the run's name (`buildLogFilename` in dist/index.js, the same in 0.18.0 and 0.20.0). */
const sandcastleLogName = (branch: string, name: string) =>
  `${branch.replaceAll(/[/\\:*?"<>|]/gu, '-')}-${name.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, (c) => '-'.repeat(c.length))}.log`;

describe('host files', () => {
  it('keeps everything under the clone’s .sandcastle', () => {
    expect(journalDir('/c')).toBe('/c/.sandcastle/journal');
    expect(logsDir('/c')).toBe('/c/.sandcastle/logs');
    expect(trustedCloneDir('/c')).toBe('/c/.sandcastle/trusted');
    expect(reviewCopiesDir('/c')).toBe('/c/.sandcastle/reviews');
    expect(sandboxRunsDir('/c')).toBe('/c/.sandcastle/sandbox-runs');
  });

  it("names a run's log as Sandcastle does, so a reviewer's log written from its copy reads the same", () => {
    const sha = 'abcdef0123456789abcdef0123456789abcdef01';
    for (const [branch, name] of [
      [reviewBranch(561, sha), reviewerRunName(561, 'release-reviewer')],
      [reviewBranch(5, sha), reviewerRunName(5, 'a11y funnel/ñ')],
      ['agent/5-x', agentRunName(5)],
    ] as const) {
      expect(runLogFileName(branch, name)).toBe(sandcastleLogName(branch, name));
    }
  });
});
