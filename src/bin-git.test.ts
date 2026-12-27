// bin/git, first on the Conductor's PATH and so on Sandcastle's (ADR 0005,
// ADR 0006): before every command it finds the git dir as git does, without
// running git, and refuses one that holds what git never makes there. git
// worktree prune and remove go to git itself: the walk refuses a link in
// .git/worktrees before them, and no sandbox mounts a git dir the host prunes
// in, to put one back in between.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createWorktree } from '@ai-hero/sandcastle';
import { describe, expect, it } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { gitDirContract, type Walk } from '../test/git-dir-contract.ts';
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

describe("the Conductor's git and the git it hands the command to", () => {
  const BIN = dirname(GIT);

  /** A folder with a git of its own, which says it ran, and room for links beside it. */
  const standIn = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-bin-git-'));
    const real = join(dir, 'real');
    await mkdir(real);
    await writeFile(join(real, 'git'), '#!/bin/sh\necho "the real git: $*"\n');
    await chmod(join(real, 'git'), 0o755);
    return { dir, real };
  };

  /** Runs `command` with `folders` first on PATH: one that hands over to itself never ends, so it is killed. */
  const handOver = (command: string, args: string[], folders: string[], cwd = '/') =>
    run(command, args, {
      cwd,
      env: { ...ENV, PATH: [...folders, '/usr/bin', '/bin'].join(delimiter) },
      timeout: 4000,
      killSignal: 'SIGKILL',
    });

  it('never picks itself when its folder is on the PATH through a link, or twice', async () => {
    const { dir, real } = await standIn();
    const linked = join(dir, 'linked');
    await symlink(BIN, linked);
    const folders = [linked, BIN, linked, `${BIN}/`, BIN, real];

    for (const self of [GIT, join(linked, 'git')]) {
      const { stdout } = await handOver(self, ['--version'], folders);
      expect(stdout).toBe('the real git: --version\n');
    }
  });

  it('never picks itself when a link to the script is on the PATH beside it', async () => {
    const { dir, real } = await standIn();
    const links = join(dir, 'links');
    await mkdir(links);
    await symlink(GIT, join(links, 'git'));

    for (const self of [GIT, join(links, 'git')]) {
      const { stdout } = await handOver(self, ['--version'], [links, BIN, real]);
      expect(stdout).toBe('the real git: --version\n');
    }
  });

  it.each([
    ['in its own folder', BIN],
    ['found on the PATH', '/'],
  ])('never picks itself when sh is given its bare name, %s', async (_, cwd) => {
    const { real } = await standIn();
    // Traced, since one that picks itself once still ends in the real git.
    const { stdout, stderr } = await handOver(
      '/bin/sh',
      ['-x', 'git', '--version'],
      [BIN, real],
      cwd,
    );
    expect(stdout).toBe('the real git: --version\n');
    expect(stderr).toContain(`exec ${join(real, 'git')} --version`);
  });

  it('reaches the real git past a copy of itself, in any order on the PATH', async () => {
    const { dir, real } = await standIn();
    const copy = join(dir, 'copy');
    await mkdir(copy);
    await copyFile(GIT, join(copy, 'git'));

    for (const folders of [
      [BIN, copy, real],
      [copy, BIN, real],
      [BIN, copy, BIN, copy, real],
    ]) {
      const { stdout } = await handOver(GIT, ['--version'], folders);
      expect(stdout).toBe('the real git: --version\n');
    }
  });

  it('takes a git before its own folder when none comes after', async () => {
    const { real } = await standIn();
    const { stdout } = await run(GIT, ['--git-dir=/nowhere', '--version'], {
      env: { ...ENV, PATH: [real, BIN].join(delimiter) },
      timeout: 4000,
      killSignal: 'SIGKILL',
    });
    expect(stdout).toBe('the real git: --git-dir=/nowhere --version\n');
  });

  it('takes no variable for the git it hands over to, only the PATH', async () => {
    const { dir, real } = await standIn();
    const other = join(dir, 'other');
    await writeFile(other, '#!/bin/sh\necho "another program"\n');
    await chmod(other, 0o755);

    const { stdout } = await run(GIT, ['--version'], {
      cwd: '/',
      env: {
        ...ENV,
        PATH: [BIN, real, '/usr/bin', '/bin'].join(delimiter),
        CONDUCTOR_REAL_GIT: other,
      },
    });
    expect(stdout).toBe('the real git: --version\n');
  });

  it('says so when no other git is on the PATH', async () => {
    const { dir } = await standIn();
    await expect(
      run(GIT, ['--version'], {
        cwd: dir,
        env: { ...ENV, PATH: [BIN, BIN].join(delimiter) },
        timeout: 4000,
        killSignal: 'SIGKILL',
      }),
    ).rejects.toMatchObject({ code: 127, stderr: "fatal: no git found after the Conductor's\n" });
  });

  /**
   * The processes of the script's own that ran a command in one call: sh traces
   * each command after the pid of the shell that runs it. Counted, not timed: a
   * time limit would fail on a busy Mac.
   */
  const processesOf = async (clone: string, folders: string[]) => {
    const { stderr } = await run('/bin/sh', ['-x', GIT, '-C', clone, 'rev-parse', '--git-dir'], {
      env: {
        ...ENV,
        PATH: [BIN, ...folders, process.env['PATH']].join(delimiter),
        PS4: "+pid=$(exec /bin/sh -c 'echo $PPID') ",
      },
    });
    const pids = new Set([...stderr.matchAll(/^\++pid=(\d+) /gm)].map(([, pid]) => pid));
    // The shell itself, and at least the one that walks the git dir.
    expect(pids.size).toBeGreaterThan(1);
    return pids.size;
  };

  it('starts no more processes for a longer PATH, and few in all (#86)', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const { dir } = await standIn();
    const folders = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const folder = join(dir, `no-git-${i}`);
        await mkdir(folder);
        return folder;
      }),
    );

    const short = await processesOf(git.clone, []);
    expect(await processesOf(git.clone, folders)).toBe(short);
    // The script, the shell that resolves the git dir and the find that walks it.
    expect(short).toBeLessThanOrEqual(3);
  });
});

describe("the Conductor's git and names with spaces or newlines", () => {
  it('walks a git dir whose path has both, and leaves its hooks out', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const odd = join(git.clone, '..', 'a clone\nof two lines');
    await run('git', ['clone', '--quiet', git.origin, odd], { env: ENV });
    await symlink('/nowhere', join(odd, '.git', 'hooks', 'pre-commit'));

    const { stdout } = await run(GIT, ['-C', odd, 'rev-parse', '--git-dir'], { env: env() });
    expect(stdout.trim()).toBe('.git');

    await symlink('/nowhere', join(odd, '.git', 'FETCH_HEAD'));
    await expect(
      run(GIT, ['-C', odd, 'rev-parse', '--git-dir'], { env: env() }),
    ).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining('a clone is not a plain file or folder'),
    });
  });

  it('refuses a link whose name has a newline, with only its first line in the message', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    await symlink('/nowhere', join(git.clone, '.git', 'a link\nfatal: forged'));

    const failed = run(GIT, ['-C', git.clone, 'rev-parse', '--git-dir'], { env: env() });
    await expect(failed).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining(`${join('.git', 'a link')} is not a plain file or folder`),
    });
    await expect(failed).rejects.toMatchObject({ stderr: expect.not.stringContaining('forged') });
  });

  it('leaves a git dir that is not there to git', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const gone = join(git.clone, 'gone', '.git');

    await expect(
      // git's own words, in English whatever language the Mac is in.
      run(GIT, ['--git-dir', gone, 'rev-parse', 'HEAD'], { env: { ...env(), LC_ALL: 'C' } }),
    ).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining('not a git repository'),
    });
  });
});

describe("the Conductor's git and a git dir it cannot walk whole", () => {
  const unwalked = { code: 128, stderr: expect.stringContaining('did not reach all of it') };
  const user = userInfo().username;

  /** Closes `folder` with chmod's own words for it, while `check` runs. */
  const whileClosed = async (folder: string, close: string[], check: () => Promise<void>) => {
    await run('/bin/chmod', [...close, folder]);
    try {
      await check();
    } finally {
      await run('/bin/chmod', ['-N', folder]);
      await chmod(folder, 0o755);
    }
  };

  it('refuses the update of a ref whose reflog is a link in a folder it cannot list', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await victimBeside(git);
    const closed = join(git.clone, '.git', 'logs', 'refs', 'heads', 'x');
    await mkdir(closed, { recursive: true });
    await symlink(join(victim, 'a'), join(closed, 'y'));

    await whileClosed(closed, ['0311'], async () => {
      await expect(
        run(GIT, ['-C', git.clone, 'update-ref', 'refs/heads/x/y', `origin/${git.base}`], {
          env: env(),
        }),
      ).rejects.toMatchObject(unwalked);
    });
    await expectWhole(victim);
    expect(await git.tip('x/y')).toBeNull();
  });

  it('runs with an ACL that closes nothing, and with hooks closed', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const dir = join(git.clone, '.git');
    await mkdir(join(dir, 'hooks'), { recursive: true });
    await run('/bin/chmod', ['+a', `${user} allow list,search`, join(dir, 'objects')]);

    await whileClosed(join(dir, 'hooks'), ['0000'], async () => {
      const { stdout } = await run(GIT, ['-C', git.clone, 'rev-parse', '--git-dir'], {
        env: env(),
      });
      expect(stdout.trim()).toBe('.git');
    });
  });

  it('refuses a folder whose name reads as the failure of one that is gone', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const closed = join(git.clone, '.git', 'x: No such file or directory\nfind: y');
    await mkdir(closed);

    await whileClosed(closed, ['0311'], async () => {
      await expect(
        run(GIT, ['-C', git.clone, 'rev-parse', '--git-dir'], { env: env() }),
      ).rejects.toMatchObject(unwalked);
    });
  });

  /** The script with `find` in place of the system's, which it names by its path. */
  const withFind = async (find: string) => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-bin-git-'));
    const script = await readFile(GIT, 'utf8');
    expect(script.split('/usr/bin/find ')).toHaveLength(2);
    await writeFile(join(dir, 'git'), script.replace('/usr/bin/find ', `'${find}' `));
    await chmod(join(dir, 'git'), 0o755);
    return join(dir, 'git');
  };

  const standInFind = async (script: string) => {
    const find = join(await mkdtemp(join(tmpdir(), 'conductor-find-')), 'find');
    await writeFile(find, script);
    await chmod(find, 0o755);
    return find;
  };

  it.each([
    ['is not there', async () => '/nowhere/find'],
    ['cannot start', () => standInFind('#!/nowhere/sh\n')],
    ['is killed', () => standInFind('#!/bin/sh\nkill -9 $$\n')],
    ['fails and says nothing', () => standInFind('#!/bin/sh\nexit 1\n')],
  ])('refuses every command when find %s', async (_, find) => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const guard = await withFind(await find());
    await expect(
      run(guard, ['-C', git.clone, 'rev-parse', '--git-dir'], { env: env() }),
    ).rejects.toMatchObject(unwalked);
  });

  it('runs when something goes while find walks, and still refuses a link beside it', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const said = join(git.clone, '..', 'said');
    // The system's find, which removes one of two folders as it comes to the
    // other: it has read both names by then, and cannot open the one gone.
    const find = await standInFind(
      [
        '#!/bin/sh',
        'dir=$1',
        'shift',
        'mkdir "$dir/one" "$dir/two"',
        '/usr/bin/find "$dir" \\( -path "$dir/one" -exec rmdir "$dir/two" \\; \\',
        '  -o -path "$dir/two" -exec rmdir "$dir/one" \\; -o ! -name "" \\) \\( "$@" \\) 2>"$SAID"',
        'status=$?',
        'cat "$SAID" >&2',
        'rmdir "$dir/one" "$dir/two" 2>/dev/null',
        'exit $status',
        '',
      ].join('\n'),
    );
    const guard = await withFind(find);
    const call = () =>
      run(guard, ['-C', git.clone, 'rev-parse', '--git-dir'], { env: { ...env(), SAID: said } });

    expect((await call()).stdout.trim()).toBe('.git');
    expect(await readFile(said, 'utf8')).toMatch(
      /^find: .*\/(one|two): No such file or directory\n$/,
    );

    await symlink('/nowhere', join(git.clone, '.git', 'zz-link'));
    await expect(call()).rejects.toMatchObject({
      code: 128,
      stderr: expect.stringContaining('zz-link is not a plain file or folder'),
    });
  });

  it("runs while another git's locks and folders come and go", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const heads = join(git.clone, '.git', 'refs', 'heads');
    let done = false;
    const churn = (async () => {
      while (!done) {
        await mkdir(join(heads, 'x'));
        await writeFile(join(heads, 'x', 'y.lock'), '');
        await rm(join(heads, 'x'), { recursive: true });
      }
    })();
    try {
      for (let i = 0; i < 20; i++) {
        await run(GIT, ['-C', git.clone, 'rev-parse', '--git-dir'], { env: env() });
      }
    } finally {
      done = true;
      await churn;
    }
  });
});

/** bin/git's walk, before a command that names the git dir with `args`. */
const walkOf =
  (args: (gitDir: string) => string[]): Walk =>
  (gitDir) =>
    run(GIT, [...args(gitDir), 'rev-parse', '--git-dir'], { env: env() }).then(
      () => null,
      (error: { code: number; stderr: string }) => {
        // git's own no is no refusal of the walk.
        expect(error).toMatchObject({ code: 128, stderr: expect.stringContaining('(ADR 0005)') });
        return error.stderr;
      },
    );

const FULL_WIDTH = {
  "\uff4dodules in a run's clone":
    'bin/git asks the file system for modules, which opens no such name; path-fold.ts goes further on purpose',
};
gitDirContract(
  "bin/git, given --git-dir as the Conductor's own commands",
  walkOf((gitDir) => [`--git-dir=${gitDir}`]),
  FULL_WIDTH,
);
gitDirContract(
  "bin/git, finding the git dir as for Sandcastle's commands",
  walkOf((gitDir) => ['-C', dirname(gitDir)]),
  {
    ...FULL_WIDTH,
    'a git dir that is a file naming another':
      "a worktree's .git is such a file, so the git dir it names is walked in its place",
  },
);
