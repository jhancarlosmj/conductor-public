// What git dir a git command of the host may run in, as assertPlainGitDir tells
// it, against the cases bin/git answers to as well.
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitDirContract } from '../test/git-dir-contract.ts';
import { GitFixture } from '../test/git-fixture.ts';
import { assertPlainGitDir, refusalOf, UnsafeGitDirError } from './safe-git-dir.ts';

gitDirContract('assertPlainGitDir', (gitDir, kind) =>
  assertPlainGitDir(gitDir, kind).then(
    () => null,
    (error: unknown) => {
      // Any other error is no refusal: it would not move the ticket to needs-decision.
      if (error instanceof UnsafeGitDirError) return error.path;
      throw error;
    },
  ),
);

describe('assertPlainGitDir', () => {
  it("walks a git dir while another git's folders come and go", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const heads = join(git.clone, '.git', 'refs', 'heads');
    let done = false;
    const churn = (async () => {
      while (!done) {
        await mkdir(join(heads, 'x', 'y'), { recursive: true });
        await rm(join(heads, 'x'), { recursive: true });
      }
    })();
    try {
      for (let i = 0; i < 200; i++) await assertPlainGitDir(join(git.clone, '.git'), 'run');
    } finally {
      done = true;
      await churn;
    }
  });
});

describe('refusalOf', () => {
  it("takes no words of git's own for a refusal of bin/git", () => {
    expect(refusalOf('fatal: not a git repository: /c/.git')).toBeNull();
    expect(refusalOf('')).toBeNull();
  });
});
