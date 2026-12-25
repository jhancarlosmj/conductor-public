// bin/git, first on the Conductor's PATH and so on Sandcastle's (ADR 0005,
// ADR 0006): before every command it finds the git dir as git does, without
// running git, and refuses one that holds what git never makes there. git
// worktree prune and remove go to git itself: the walk refuses a link in
// .git/worktrees before them, and no sandbox mounts a git dir the host prunes
// in, to put one back in between.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createWorktree } from '@ai-hero/sandcastle';
import { describe, expect, it } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { PLANT_SUBMODULE } from '../test/plant-submodule.ts';
import { guardedGitEnv } from './host-git.ts';

const run = promisify(execFile);
const GIT = join(import.meta.dirname, '..', 'bin', 'git');
const env = () => ({ ...ENV, ...guardedGitEnv(ENV) });

/** A folder of the host's beside the clone, with files in it, which an agent points a link at. */
const victimBeside = async (git: GitFixture) => {
  const victim = join(git.clone, '..', 'victim');
  await mkdir(join(victim, 'inner'), { recursive: true });
  await writeFile(join(victim, 'a'), 'keep\n');
  await writeFile(join(victim, 'inner', 'b'), 'keep\n');
  return victim;
};

/** The entry of .git/worktrees an agent makes from its sandbox: a link to `target`. */
const plantLink = async (git: GitFixture, target: string, name = 'evil') => {
  await mkdir(join(git.clone, '.git', 'worktrees'), { recursive: true });
  const link = join(git.clone, '.git', 'worktrees', name);
  await symlink(target, link);
  return link;
};

const expectWhole = async (victim: string) => {
  expect(await readFile(join(victim, 'a'), 'utf8')).toBe('keep\n');
  expect(await readFile(join(victim, 'inner', 'b'), 'utf8')).toBe('keep\n');
};

describe("the Conductor's git, before any command", () => {
  it('runs every other command as git does', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const { stdout } = await run(GIT, ['-C', git.clone, 'rev-parse', '--is-inside-work-tree'], {
      env: env(),
    });
    expect(stdout.trim()).toBe('true');
  });

  it('refuses at once a clone with a FIFO in its git dir, for Sandcastle as for the Conductor', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const fifo = join(git.clone, '.git', 'packed-refs');
    await rm(fifo, { force: true });
    await run('mkfifo', [fifo]);
    const started = Date.now();

    await expect(run(GIT, ['-C', git.clone, 'for-each-ref'], { env: env() })).rejects.toMatchObject(
      { code: 128, stderr: expect.stringContaining(await realpath(fifo)) },
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses a worktree of a clone with a link in its git dir', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const worktree = join(git.clone, '.sandcastle', 'worktrees', 'agent-6');
    await git.git('worktree', 'add', '--quiet', '--detach', worktree, `origin/${git.base}`);
    const link = await plantLink(git, join(git.clone, '..'));

    await expect(run(GIT, ['status'], { cwd: worktree, env: env() })).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining(join(await realpath(join(link, '..')), 'evil')),
    });
  });

  it('reads --git-dir given as a word of its own', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await victimBeside(git);
    const link = await plantLink(git, victim);

    await expect(
      run(GIT, ['--git-dir', join(git.clone, '.git'), 'worktree', 'prune'], { env: env() }),
    ).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining(join(await realpath(join(link, '..')), 'evil')),
    });
    await expectWhole(victim);
  });

  it.each(['gc', 'maintenance'])(
    "refuses git %s, whose worktree prune of git's own would follow a link",
    async (command) => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });

      await expect(
        run(GIT, ['-C', git.clone, command, 'run'], { env: env() }),
      ).rejects.toMatchObject({
        code: 128,
        stderr: expect.stringContaining(`git ${command} never runs on the host`),
      });
    },
  );
});

describe("git worktree prune and remove, now git's own (ADR 0006)", () => {
  it('refuses a prune in a clone with a link in .git/worktrees, and empties nothing', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await victimBeside(git);
    const link = await plantLink(git, victim);

    await expect(
      run(GIT, ['-c', 'x.y=z', '-C', git.clone, 'worktree', 'prune'], { env: env() }),
    ).rejects.toMatchObject({ code: 128 });

    await expectWhole(victim);
    expect(existsSync(link)).toBe(true);
  });

  it('prunes the entry of a worktree that is gone, as git does', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const gone = join(git.clone, '.sandcastle', 'worktrees', 'gone');
    await git.git('worktree', 'add', '--quiet', '--detach', gone, `origin/${git.base}`);
    await rm(gone, { recursive: true });

    await run(GIT, ['-c', 'x.y=z', '-C', git.clone, 'worktree', 'prune'], { env: env() });

    const worktrees = join(git.clone, '.git', 'worktrees');
    expect(existsSync(worktrees) ? await readdir(worktrees) : []).toEqual([]);
  });

  it('refuses the worktree Sandcastle would make in a clone with a link, and empties nothing', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await victimBeside(git);
    const link = await plantLink(git, victim);
    const saved = process.env['PATH'];
    Object.assign(process.env, guardedGitEnv());
    try {
      await expect(
        createWorktree({
          cwd: git.clone,
          branchStrategy: {
            type: 'branch',
            branch: 'agent/6-prune',
            baseBranch: `origin/${git.base}`,
          },
        }),
      ).rejects.toThrow('not a plain file or folder');
    } finally {
      process.env['PATH'] = saved;
    }

    await expectWhole(victim);
    expect(existsSync(link)).toBe(true);
  });
});

describe("the Conductor's git and a commondir file", () => {
  it("refuses a clone whose own git dir names another repository's, and runs nothing there", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await GitFixture.create({ 'README.md': '# Victim' });
    const commondir = join(git.clone, '.git', 'commondir');
    await writeFile(commondir, `${join(victim.clone, '.git')}\n`);

    await expect(
      run(GIT, ['-C', git.clone, 'rev-parse', 'HEAD'], { env: env() }),
    ).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining(join('clone', '.git', 'commondir')),
    });
  });

  it("runs in a clone whose commondir names its own git dir, as Sandcastle's head strategy writes it", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    await writeFile(join(git.clone, '.git', 'commondir'), './\n');

    const { stdout } = await run(GIT, ['-C', git.clone, 'rev-parse', `origin/${git.base}`], {
      env: env(),
    });
    expect(stdout.trim()).toBe(await git.git('rev-parse', `origin/${git.base}`));
  });

  it("refuses a clone whose commondir names the folder above, the project's clone of a run's own", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    await writeFile(join(git.clone, '.git', 'commondir'), '..\n');

    await expect(
      run(GIT, ['-C', git.clone, 'rev-parse', 'HEAD'], { env: env() }),
    ).rejects.toMatchObject({ code: 128 });
  });

  it('runs in a worktree git made, whose entry names the clone as its common dir', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const worktree = join(git.clone, '..', 'wt');
    await git.git('worktree', 'add', '--quiet', '--detach', worktree, `origin/${git.base}`);

    const { stdout } = await run(GIT, ['rev-parse', 'HEAD'], { cwd: worktree, env: env() });
    expect(stdout.trim()).toBe(await git.git('rev-parse', `origin/${git.base}`));
  });
});

describe("the Conductor's git and a submodule an agent plants (adversarial review of #7)", () => {
  /** A clone of origin at `path`, with the plant, and a commit on origin a clone of its own has not fetched. */
  const planted = async (git: GitFixture, path: string) => {
    await mkdir(join(path, '..'), { recursive: true });
    if (path !== git.clone) await run('git', ['clone', '--quiet', git.origin, path], { env: ENV });
    const mark = join(git.clone, '..', 'HOOK-RAN');
    await run('/bin/sh', ['-c', PLANT_SUBMODULE, 'plant', mark], { cwd: path, env: ENV });
    await git.commitOnBase({ 'b.txt': 'b\n' });
    return mark;
  };

  it('refuses every command in a clone the Conductor made under .sandcastle, which never has a submodule', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const own = join(git.clone, '.sandcastle', 'runs', '5', 'clone');
    const mark = await planted(git, own);

    await expect(
      run(GIT, ['-C', own, 'fetch', '--quiet', 'origin'], { env: env() }),
    ).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining(join('.git', 'modules')),
    });
    expect(existsSync(mark)).toBe(false);
  });

  it("runs in the project's clone, whose submodules may be a person's", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    await planted(git, git.clone);

    const { stdout } = await run(GIT, ['-C', git.clone, 'rev-parse', '--is-inside-work-tree'], {
      env: env(),
    });
    expect(stdout.trim()).toBe('true');
  });
});
