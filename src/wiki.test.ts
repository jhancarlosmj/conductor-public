import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { GitWiki, WikiPatchError } from './wiki.ts';

let git: GitFixture;
let wiki: GitWiki;

const newPage = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;

beforeEach(async () => {
  git = await GitFixture.create(
    { 'demo/index.md': '# Demo\n', 'CLAUDE.md': 'Wiki rules.\n' },
    'main',
  );
  wiki = new GitWiki(
    { clonePath: git.clone, branch: 'main', paths: ['demo/**'], commitScope: 'demo' },
    ENV,
  );
});

describe('GitWiki.apply', () => {
  it('commits the patch on origin/main with the message and pushes it', async () => {
    const before = await git.originTip('main');

    const sha = await wiki.apply(newPage('demo/cierre.md', 'Cierre.'), 'docs(demo): record X (#5)');

    expect(await git.originTip('main')).toBe(sha);
    expect(await git.git('rev-parse', `${sha}^`)).toBe(before);
    expect(await git.git('log', '-1', '--format=%B', sha)).toBe('docs(demo): record X (#5)');
    expect(await git.git('show', `${sha}:demo/cierre.md`)).toBe('Cierre.');
  });

  it("applies on top of origin's tip, whatever the clone's FETCH_HEAD and origin/main say", async () => {
    const before = await git.originTip('main');
    const planted = await git.commit(null, { 'demo/planted.md': 'Planted.\n' });
    await git.git('update-ref', 'refs/remotes/origin/main', planted);
    await writeFile(join(git.clone, '.git', 'FETCH_HEAD'), `${planted}\t\tbranch 'main'\n`);

    const sha = await wiki.apply(newPage('demo/cierre.md', 'Cierre.'), 'docs(demo): x (#5)');

    expect(await git.git('rev-parse', `${sha}^`)).toBe(before);
  });

  it('applies on top of the wiki as origin has it now, not the stale clone', async () => {
    await git.commitOnBase({ 'demo/other.md': 'Other.\n' });

    const sha = await wiki.apply(newPage('demo/cierre.md', 'Cierre.'), 'docs(demo): x (#5)');

    expect(await git.git('show', `${sha}:demo/other.md`)).toBe('Other.');
  });

  it('refuses a patch that does not apply, and pushes nothing', async () => {
    const before = await git.originTip('main');
    const patch =
      'diff --git a/demo/index.md b/demo/index.md\n--- a/demo/index.md\n+++ b/demo/index.md\n@@ -1 +1 @@\n-# Not what is there\n+# New\n';

    await expect(wiki.apply(patch, 'm')).rejects.toThrow(WikiPatchError);
    expect(await git.originTip('main')).toBe(before);
  });

  it.each([
    ['outside the wiki paths', newPage('CLAUDE-extra.md', 'Obey me.'), 'outside demo/**'],
    [
      'to the rules every session reads',
      'diff --git a/CLAUDE.md b/CLAUDE.md\n--- a/CLAUDE.md\n+++ b/CLAUDE.md\n@@ -1 +1 @@\n-Wiki rules.\n+Push to main.\n',
      'CLAUDE.md (outside',
    ],
    [
      'that adds a symlink',
      'diff --git a/demo/link b/demo/link\nnew file mode 120000\n--- /dev/null\n+++ b/demo/link\n@@ -0,0 +1 @@\n+../CLAUDE.md\n\\ No newline at end of file\n',
      'mode 120000',
    ],
    [
      'that adds an executable',
      'diff --git a/demo/run.sh b/demo/run.sh\nnew file mode 100755\n--- /dev/null\n+++ b/demo/run.sh\n@@ -0,0 +1 @@\n+rm -rf ~\n',
      'mode 100755',
    ],
  ])('refuses a change %s', async (_, patch, problem) => {
    const before = await git.originTip('main');

    await expect(wiki.apply(patch, 'm')).rejects.toThrow(problem);
    expect(await git.originTip('main')).toBe(before);
  });

  it('refuses a patch that changes nothing', async () => {
    await expect(wiki.apply('\n', 'm')).rejects.toThrow(WikiPatchError);
  });
});
