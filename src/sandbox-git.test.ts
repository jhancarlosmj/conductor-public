// The git dir of the clone a sandbox runs in (jhancarlosmj/conductor#6, ADR
// 0005, ADR 0006): the paths git writes by following a link are made, and
// given as read-only to seatbelt(). The project's clone needs no setting up
// for sandboxes any more: none mounts it.
import { existsSync } from 'node:fs';
import { mkdir, lstat, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitFixture } from '../test/git-fixture.ts';
import { UnsafeGitDirError } from './safe-git-dir.ts';
import { protectedGitPaths } from './sandbox-git.ts';

describe('protectedGitPaths', () => {
  it('makes what no commit needs, and gives each read-only', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const gitDir = join(git.clone, '.git');
    await rm(join(gitDir, 'logs'), { recursive: true, force: true });
    await rm(join(gitDir, 'ORIG_HEAD'), { force: true });

    const mounts = await protectedGitPaths(gitDir);

    expect(mounts).toEqual(
      [
        'FETCH_HEAD',
        'ORIG_HEAD',
        'HEAD',
        'packed-refs',
        'logs',
        join('objects', 'pack'),
        join('objects', 'info'),
        join('refs', 'remotes'),
        join('refs', 'tags'),
      ].map((name) => ({
        hostPath: join(gitDir, name),
        sandboxPath: join(gitDir, name),
        readonly: true,
      })),
    );
    expect((await lstat(join(gitDir, 'ORIG_HEAD'))).isFile()).toBe(true);
    expect((await lstat(join(gitDir, 'logs'))).isDirectory()).toBe(true);
  });

  it("leaves .git/worktrees to the sandbox: in a clone of the run's own, no other run and no command of the host reads it (ADR 0006)", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    await git.git(
      'worktree',
      'add',
      '--quiet',
      '--detach',
      join(git.clone, '..', 'wt'),
      `origin/${git.base}`,
    );

    const mounts = await protectedGitPaths(join(git.clone, '.git'));

    expect(mounts.map((mount) => mount.hostPath).filter((p) => p.includes('worktrees'))).toEqual(
      [],
    );
  });

  it("leaves HEAD and ORIG_HEAD to a sandbox that works on the clone's own checkout, so its agent can switch branches and rebase", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const gitDir = join(git.clone, '.git');

    const paths = (await protectedGitPaths(gitDir, { ownCheckout: true })).map((m) => m.hostPath);

    expect(paths).not.toContain(join(gitDir, 'HEAD'));
    expect(paths).not.toContain(join(gitDir, 'ORIG_HEAD'));
    expect(paths).toContain(join(gitDir, 'FETCH_HEAD'));
    expect(paths).toContain(join(gitDir, 'packed-refs'));
    expect(paths).toContain(join(gitDir, 'logs'));
  });

  it("keeps .git/worktrees from a sandbox that works on the clone's own checkout, which never needs it, made empty first (second review of #7)", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const gitDir = join(git.clone, '.git');
    expect(existsSync(join(gitDir, 'worktrees'))).toBe(false);

    const mounts = await protectedGitPaths(gitDir, {
      ownCheckout: true,
      mountedAt: '/elsewhere/.git',
    });

    expect(await readdir(join(gitDir, 'worktrees'))).toEqual([]);
    expect(mounts).toContainEqual({
      hostPath: '/elsewhere/.git/worktrees',
      sandboxPath: '/elsewhere/.git/worktrees',
      readonly: true,
    });
  });

  it('keeps what FETCH_HEAD holds', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const fetchHead = join(git.clone, '.git', 'FETCH_HEAD');
    const before = await readFile(fetchHead, 'utf8');

    await protectedGitPaths(join(git.clone, '.git'));

    expect(await readFile(fetchHead, 'utf8')).toBe(before);
  });

  it('refuses the git dirs of submodules, which no clone the host makes for a sandbox has', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const modules = join(git.clone, '.git', 'modules');
    await mkdir(join(modules, 'sub'), { recursive: true });

    await expect(protectedGitPaths(join(git.clone, '.git'))).rejects.toMatchObject({
      kind: 'modules',
      path: modules,
    });
  });

  it('refuses a git dir with a link, and writes nothing through it', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = join(git.clone, '..', 'victim');
    await writeFile(victim, 'precious\n');
    const origHead = join(git.clone, '.git', 'ORIG_HEAD');
    await rm(origHead, { force: true });
    await symlink(victim, origHead);

    await expect(protectedGitPaths(join(git.clone, '.git'))).rejects.toThrow(UnsafeGitDirError);
    expect(await readFile(victim, 'utf8')).toBe('precious\n');
  });
});
