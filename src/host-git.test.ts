// Every git command of the host (jhancarlosmj/conductor#6, ADR 0005): one
// that finds a ref's .lock file busy is tried again, any other failure is not;
// a git dir a sandbox shares is walked for links first, and a link refuses the
// command; each names its git dir, so git never reads a repository above it;
// and each is stopped once its time runs out.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { PLANT_SUBMODULE } from '../test/plant-submodule.ts';
import {
  EMPTY_WORK_TREE,
  GitFailedError,
  guardedGitEnv,
  HOST_FETCH,
  hostGit,
  hostGitEnv,
  ownClone,
  retryWhileLocked,
  runClone,
  sharedClone,
  withGitConfig,
} from './host-git.ts';
import { assertPlainGitDir, UnsafeGitDirError } from './safe-git-dir.ts';
import { baseFetchArgs } from './shared-clone.ts';

const run = promisify(execFile);

const BUSY =
  "git update-ref failed: error: cannot lock ref 'refs/heads/x': Unable to create '/c/.git/refs/heads/x.lock': File exists.";

/** A command that fails with each of `errors` in turn, then answers "done". */
const failing = (...errors: string[]) => {
  let calls = 0;
  const command = async () => {
    const error = errors[calls++];
    if (error) throw new Error(error);
    return 'done';
  };
  return { command, calls: () => calls };
};

describe('retryWhileLocked', () => {
  it('tries a command again while a .lock file it needs is busy', async () => {
    const { command, calls } = failing(BUSY, BUSY);
    expect(await retryWhileLocked(command, { delayMs: 1 })).toBe('done');
    expect(calls()).toBe(3);
  });

  it('gives up after its attempts, with the last error', async () => {
    const { command, calls } = failing(BUSY, BUSY, BUSY);
    await expect(retryWhileLocked(command, { attempts: 3, delayMs: 1 })).rejects.toThrow(
      'cannot lock ref',
    );
    expect(calls()).toBe(3);
  });

  it('throws any other failure at once', async () => {
    const { command, calls } = failing('git fetch failed: no such remote');
    await expect(retryWhileLocked(command, { delayMs: 1 })).rejects.toThrow('no such remote');
    expect(calls()).toBe(1);
  });

  it("lets the host's commands wait out a ref an agent's commit holds locked", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const branch = 'agent/5-saludo';
    await git.git('update-ref', `refs/heads/${branch}`, `origin/${git.base}`);
    const lock = join(git.clone, '.git', 'refs', 'heads', `${branch}.lock`);
    await writeFile(lock, '');
    setTimeout(() => void rm(lock), 150);

    await hostGit(sharedClone(git.clone), ['update-ref', '-d', `refs/heads/${branch}`]);

    expect(await git.tip(branch)).toBeNull();
  });
});

describe('hostGit on a Mac in another language', () => {
  it.each(['es', 'ca'])('tries again while a lock is busy, in %s', async (language) => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    // git waits on its own for packed-refs and refs, but not for the index.
    const lock = join(git.clone, '.git', 'index.lock');
    await writeFile(lock, '');
    const saved = { LANG: process.env['LANG'], LANGUAGE: process.env['LANGUAGE'] };
    // As git picks its language with no locale, as under launchd, on such a Mac.
    Object.assign(process.env, { LANG: 'es_ES.UTF-8', LANGUAGE: language });
    const freed = new Promise((resolve) => setTimeout(resolve, 300)).then(() => rm(lock));
    try {
      await expect(hostGit(ownClone(git.clone), ['read-tree', `origin/${git.base}`])).resolves.toBe(
        '',
      );
    } finally {
      await freed;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('hostGitEnv', () => {
  it('turns off replacements, the commit-graph, shallow commits, reflogs, gc, loose objects from a fetch and submodules', () => {
    expect(hostGitEnv({ PATH: '/bin' })).toEqual({
      PATH: '/bin',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_SHALLOW_FILE: '/dev/null',
      LC_ALL: 'en_US.UTF-8',
      LANGUAGE: 'en',
      GIT_CONFIG_COUNT: '12',
      GIT_CONFIG_KEY_0: 'core.commitGraph',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.logAllRefUpdates',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'gc.auto',
      GIT_CONFIG_VALUE_2: '0',
      GIT_CONFIG_KEY_3: 'maintenance.auto',
      GIT_CONFIG_VALUE_3: 'false',
      GIT_CONFIG_KEY_4: 'fetch.unpackLimit',
      GIT_CONFIG_VALUE_4: '1',
      GIT_CONFIG_KEY_5: 'transfer.unpackLimit',
      GIT_CONFIG_VALUE_5: '1',
      GIT_CONFIG_KEY_6: 'fetch.recurseSubmodules',
      GIT_CONFIG_VALUE_6: 'false',
      GIT_CONFIG_KEY_7: 'submodule.recurse',
      GIT_CONFIG_VALUE_7: 'false',
      GIT_CONFIG_KEY_8: 'push.recurseSubmodules',
      GIT_CONFIG_VALUE_8: 'no',
      GIT_CONFIG_KEY_9: 'core.protectHFS',
      GIT_CONFIG_VALUE_9: 'true',
      GIT_CONFIG_KEY_10: 'core.protectNTFS',
      GIT_CONFIG_VALUE_10: 'true',
      GIT_CONFIG_KEY_11: 'core.precomposeUnicode',
      GIT_CONFIG_VALUE_11: 'true',
    });
  });

  it('adds its settings after those the environment already passes to git', () => {
    expect(
      hostGitEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' }),
    ).toMatchObject({
      GIT_CONFIG_COUNT: '13',
      GIT_CONFIG_KEY_0: 'a.b',
      GIT_CONFIG_VALUE_0: 'c',
      GIT_CONFIG_KEY_1: 'core.commitGraph',
      GIT_CONFIG_VALUE_1: 'false',
    });
  });
});

describe('withGitConfig', () => {
  it('adds settings after those already given, for git and the commands it starts', () => {
    expect(
      withGitConfig(
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' },
        { 'x.y': 'z' },
      ),
    ).toEqual({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'a.b',
      GIT_CONFIG_VALUE_0: 'c',
      GIT_CONFIG_KEY_1: 'x.y',
      GIT_CONFIG_VALUE_1: 'z',
    });
  });
});

describe('hostGit', () => {
  /** A file of the host's outside the clone, which an agent points a link at. */
  const victimBeside = async (git: GitFixture) => {
    const victim = join(git.clone, '..', 'victim');
    await writeFile(victim, 'precious\n');
    return victim;
  };

  it('refuses to run in a shared git dir that holds a link, and writes nothing through it', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await victimBeside(git);
    const fetchHead = join(git.clone, '.git', 'FETCH_HEAD');
    await rm(fetchHead, { force: true });
    await symlink(victim, fetchHead);

    const fetch = hostGit(sharedClone(git.clone), ['fetch', '--quiet', 'origin']);

    await expect(fetch).rejects.toBeInstanceOf(UnsafeGitDirError);
    await expect(fetch).rejects.toThrow(fetchHead);
    expect(await readFile(victim, 'utf8')).toBe('precious\n');
  });

  it('checks out no path HFS+ or APFS would open as .git, whatever the clone says of core.protectHFS (second adversarial review of #8)', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const place = ownClone(git.clone);
    // `.g‌it` with a zero-width non-joiner, which HFS+ ignores in names.
    const name = '.g‌it/hooks/post-checkout';
    const unsafe = ['-c', 'core.protectHFS=false', '-c', 'core.protectNTFS=false'];
    const hook = join(git.clone, '..', 'hook');
    await writeFile(hook, '#!/bin/sh\ntouch ran\n');
    const blob = (
      await run('git', ['hash-object', '-w', hook], { cwd: git.clone, env: ENV })
    ).stdout.trim();
    // A commit on the base that holds it, made in an index of its own.
    const env = { ...ENV, GIT_INDEX_FILE: join(git.clone, '..', 'hfs-index') };
    const inClone = async (...args: string[]) =>
      (await run('git', [...unsafe, ...args], { cwd: git.clone, env })).stdout.trim();
    await inClone('read-tree', 'origin/develop');
    await inClone('update-index', '--add', '--cacheinfo', `100755,${blob},${name}`);
    const sha = await inClone(
      'commit-tree',
      await inClone('write-tree'),
      '-p',
      'origin/develop',
      '-m',
      'hfs',
    );
    // The clone's own config, which an agent may write, turns the check off.
    await run('git', ['config', 'core.protectHFS', 'false'], { cwd: git.clone, env: ENV });

    await expect(
      hostGit(place, ['--work-tree', git.clone, 'checkout', '--quiet', sha]),
    ).rejects.toThrow(/invalid path/);
    expect(existsSync(join(git.clone, name))).toBe(false);
  });

  it('finds a link anywhere in the git dir, a folder of .git/worktrees included', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const link = join(git.clone, '.git', 'worktrees', 'evil');
    await mkdir(join(git.clone, '.git', 'worktrees'), { recursive: true });
    await symlink(join(git.clone, '..'), link);

    await expect(assertPlainGitDir(join(git.clone, '.git'), 'project')).rejects.toThrow(link);
  });

  it.each([
    ['packed-refs', 'fifo'],
    [join('objects', 'ab'), 'fifo'],
  ])('refuses at once a FIFO at %s, which git would wait on forever', async (name, kind) => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const fifo = join(git.clone, '.git', name);
    await rm(fifo, { recursive: true, force: true });
    await run('mkfifo', [fifo]);
    const started = Date.now();

    const status = hostGit(sharedClone(git.clone), ['for-each-ref']);

    await expect(status).rejects.toMatchObject({ path: fifo, kind });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses a socket in the git dir', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const path = join(git.clone, '.git', 's');
    const server = createServer().listen(path);
    await once(server, 'listening');
    try {
      await expect(assertPlainGitDir(join(git.clone, '.git'), 'project')).rejects.toMatchObject({
        path,
        kind: 'socket',
      });
    } finally {
      server.close();
    }
  });

  it('refuses a git dir that lists other repositories to read objects from', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const alternates = join(git.clone, '.git', 'objects', 'info', 'alternates');
    await mkdir(join(alternates, '..'), { recursive: true });
    await writeFile(alternates, `${git.origin}/objects\n`);

    await expect(hostGit(sharedClone(git.clone), ['for-each-ref'])).rejects.toMatchObject({
      path: alternates,
      kind: 'alternates',
    });
  });

  it("refuses a clone whose own git dir names another repository's as its common dir", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await GitFixture.create({ 'README.md': '# Victim' });
    const commondir = join(git.clone, '.git', 'commondir');
    // git makes one only in an entry of .git/worktrees; here git would read the
    // other repository's refs, objects and config as the clone's own.
    await writeFile(commondir, `${join(victim.clone, '.git')}\n`);

    await expect(hostGit(sharedClone(git.clone), ['for-each-ref'])).rejects.toMatchObject({
      path: commondir,
      kind: 'commondir',
    });
  });

  it.each(['./\n', '.\n', '.'])(
    'leaves a commondir of %j alone, which names the git dir itself, as Sandcastle writes it to protect it',
    async (content) => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      await writeFile(join(git.clone, '.git', 'commondir'), content);

      await assertPlainGitDir(join(git.clone, '.git'), 'project');
      expect(await hostGit(sharedClone(git.clone), ['rev-parse', `origin/${git.base}`])).toMatch(
        /^[0-9a-f]{40}/,
      );
    },
  );

  it.each(['../\n', '..\n', './objects\n', '\n'])(
    'refuses a commondir of %j, which names another folder',
    async (content) => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      const commondir = join(git.clone, '.git', 'commondir');
      await writeFile(commondir, content);

      await expect(assertPlainGitDir(join(git.clone, '.git'), 'project')).rejects.toMatchObject({
        path: commondir,
        kind: 'commondir',
      });
    },
  );

  it('leaves the commondir of an entry of .git/worktrees alone, which git writes itself', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    await git.git(
      'worktree',
      'add',
      '--quiet',
      '--detach',
      join(git.clone, '..', 'wt'),
      `origin/${git.base}`,
    );

    await assertPlainGitDir(join(git.clone, '.git'), 'project');
  });

  it("leaves a link in the person's hooks alone, which no sandbox may write", async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    await symlink('/bin/true', join(git.clone, '.git', 'hooks', 'pre-push'));

    await assertPlainGitDir(join(git.clone, '.git'), 'project');
  });

  describe('through bin/git, first on PATH as in a tick (#86)', () => {
    /** hostGit in a place only bin/git walks, with `path` as PATH. */
    const through = async (clone: string, path = guardedGitEnv()['PATH']) => {
      const saved = process.env['PATH'];
      process.env['PATH'] = path;
      try {
        return await hostGit(ownClone(clone), [
          'rev-parse',
          '--verify',
          '--quiet',
          'refs/heads/no',
        ]);
      } finally {
        process.env['PATH'] = saved;
      }
    };

    it('says what bin/git refused, not that git said no', async () => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      const link = join(await realpath(join(git.clone, '.git')), 'evil');
      await symlink('/nowhere', link);

      await expect(through(git.clone)).rejects.toMatchObject({
        name: 'UnsafeGitDirError',
        path: link,
        kind: 'refused',
      });
    });

    it.each(['0311', '0600'])(
      'names the folder of mode %s bin/git could not walk',
      async (mode) => {
        const git = await GitFixture.create({ 'README.md': '# Demo' });
        const closed = join(await realpath(join(git.clone, '.git')), 'closed');
        await mkdir(closed);
        await chmod(closed, parseInt(mode, 8));
        try {
          await expect(through(git.clone)).rejects.toMatchObject({
            name: 'UnsafeGitDirError',
            path: closed,
            kind: 'closed',
          });
        } finally {
          await chmod(closed, 0o755);
        }
      },
    );

    it("keeps git's own no a GitFailedError", async () => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      await expect(through(git.clone)).rejects.toBeInstanceOf(GitFailedError);
    });

    it('takes neither a walk that could not run nor a missing git for an answer', async () => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      const bin = await mkdtemp(join(tmpdir(), 'conductor-guard-'));
      const script = await readFile(join(import.meta.dirname, '..', 'bin', 'git'), 'utf8');
      await writeFile(join(bin, 'git'), script.replace('/usr/bin/find ', '/nowhere/find '));
      await chmod(join(bin, 'git'), 0o755);

      for (const [path, said] of [
        [[bin, process.env['PATH']].join(delimiter), /did not reach all of it/],
        [bin, /no git found/],
      ] as const) {
        const failure = await through(git.clone, path).catch((error: unknown) => error);
        expect(failure).toMatchObject({ name: 'Error', message: expect.stringMatching(said) });
      }
    });
  });

  it('fetches the base without writing FETCH_HEAD, so a link there changes nothing', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const victim = await victimBeside(git);
    const fetchHead = join(git.clone, '.git', 'FETCH_HEAD');
    await rm(fetchHead, { force: true });
    await symlink(victim, fetchHead);

    // Unguarded, so only the fetch's own arguments keep the file whole.
    await hostGit({ gitDir: join(git.clone, '.git') }, baseFetchArgs(git.base));

    expect(await readFile(victim, 'utf8')).toBe('precious\n');
  });

  describe('a submodule an agent plants in the index (adversarial review of #7)', () => {
    /** A fetch of the base from origin as the host fetches between clones. */
    const fetchBase = (git: GitFixture) => [
      ...HOST_FETCH,
      'origin',
      `+refs/heads/${git.base}:refs/remotes/origin/${git.base}`,
    ];

    /** The clone, with the plant in its git dir, and the file its hook appends to. */
    const planted = async () => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      const mark = join(git.clone, '..', 'HOOK-RAN');
      await run('/bin/sh', ['-c', PLANT_SUBMODULE, 'plant', mark], { cwd: git.clone, env: ENV });
      // A commit on origin the clone has not fetched yet, so the fetch brings one in.
      const before = await git.git('rev-parse', `origin/${git.base}`);
      await git.commitOnBase({ 'b.txt': 'b\n' });
      await git.git('update-ref', `refs/remotes/origin/${git.base}`, before);
      return { git, mark, place: { gitDir: join(git.clone, '.git') } };
    };

    it('is never recursed into by a fetch of the host', async () => {
      const { git, mark, place } = await planted();

      // Unguarded, so the walk does not stop it first.
      await hostGit(place, fetchBase(git));

      expect(existsSync(mark)).toBe(false);
    });

    it('is never recursed into when a setting given for one command turns recursion back on', async () => {
      const { git, mark, place } = await planted();

      await hostGit(place, fetchBase(git), {
        config: { 'fetch.recurseSubmodules': 'true', 'submodule.recurse': 'true' },
      });

      expect(existsSync(mark)).toBe(false);
    });

    it("makes a run's clone unsafe: its git dir has a modules folder, which git makes only for a submodule", async () => {
      const { git, mark } = await planted();

      await expect(hostGit(runClone(git.clone), fetchBase(git))).rejects.toMatchObject({
        name: 'UnsafeGitDirError',
        kind: 'modules',
        path: join(git.clone, '.git', 'modules'),
      });
      expect(existsSync(mark)).toBe(false);
    });

    it("leaves the project's clone alone, whose submodules may be a person's", async () => {
      const { git } = await planted();

      await expect(assertPlainGitDir(join(git.clone, '.git'), 'project')).resolves.toBeUndefined();
    });
  });

  describe('names APFS matches without telling case or Unicode normalization apart (second review of #7)', () => {
    it.each(['Modules', 'MODULES', 'module\u017f'])(
      "makes a run's clone unsafe with a .git/%s, which git opens as .git/modules",
      async (name) => {
        const git = await GitFixture.create({ 'README.md': '# Demo' });
        const path = join(git.clone, '.git', name);
        await mkdir(join(path, 'sub'), { recursive: true });

        await expect(assertPlainGitDir(join(git.clone, '.git'), 'run')).rejects.toMatchObject({
          kind: 'modules',
          path,
        });
      },
    );

    it.each(['Alternates', 'HTTP-alternates'])(
      'refuses a git dir with objects/info/%s, which git reads as its list of repositories',
      async (name) => {
        const git = await GitFixture.create({ 'README.md': '# Demo' });
        await mkdir(join(git.clone, '.git', 'objects', 'info'), { recursive: true });
        const path = join(git.clone, '.git', 'objects', 'info', name);
        await writeFile(path, `${git.origin}/objects\n`);

        await expect(hostGit(sharedClone(git.clone), ['for-each-ref'])).rejects.toMatchObject({
          kind: 'alternates',
          path,
        });
      },
    );

    it("refuses a clone with a CommonDir naming another repository's git dir", async () => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      const victim = await GitFixture.create({ 'README.md': '# Victim' });
      const path = join(git.clone, '.git', 'CommonDir');
      await writeFile(path, `${join(victim.clone, '.git')}\n`);

      await expect(hostGit(sharedClone(git.clone), ['for-each-ref'])).rejects.toMatchObject({
        kind: 'commondir',
        path,
      });
    });
  });

  it('gives every command a work tree that is empty, never the folder the Conductor runs in', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });

    const top = await hostGit({ gitDir: join(git.clone, '.git') }, [
      'rev-parse',
      '--show-toplevel',
    ]);

    expect(top.trim()).toBe(await realpath(EMPTY_WORK_TREE));
    expect(await readdir(EMPTY_WORK_TREE)).toEqual([]);
  });

  it('lets a command name its own work tree', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });

    const top = await hostGit({ gitDir: join(git.clone, '.git') }, [
      '--work-tree',
      git.clone,
      'rev-parse',
      '--show-toplevel',
    ]);

    expect(await realpath(top.trim())).toBe(await realpath(git.clone));
  });

  it('never reads a repository above an emptied git dir', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const inner = join(git.clone, '.sandcastle', 'trusted');
    await mkdir(join(inner, '.git'), { recursive: true });

    await expect(hostGit(ownClone(inner), ['rev-parse', '--absolute-git-dir'])).rejects.toThrow(
      /not a git repository/,
    );
  });

  it('stops a command whose time runs out, and every process it started', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const started = Date.now();
    const marker = join(git.clone, '..', 'still-running');
    // An alias runs a shell, which starts a child that would write the marker later.
    const command = hostGit(
      sharedClone(git.clone),
      ['-c', `alias.wait=!sh -c 'sleep 3; touch ${marker}' & wait`, 'wait'],
      { timeoutMs: 500, retry: false },
    );

    await expect(command).rejects.toThrow(/took longer than 0.5 s/);
    expect(Date.now() - started).toBeLessThan(2500);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    await expect(readFile(marker)).rejects.toThrow();
  }, 10_000);

  it('kills the commands still running when the Conductor ends first', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const marker = join(git.clone, '..', 'orphan-ran');
    const script = [
      `import { hostGit, sharedClone } from ${JSON.stringify(join(import.meta.dirname, 'host-git.ts'))};`,
      `void hostGit(sharedClone(${JSON.stringify(git.clone)}), ['-c', ${JSON.stringify(`alias.wait=!sh -c 'sleep 2; touch ${marker}' & wait`)}, 'wait']).catch(() => undefined);`,
      'setTimeout(() => process.exit(0), 500);',
    ].join('\n');

    await run(process.execPath, ['--input-type=module', '-e', script]);
    await new Promise((resolve) => setTimeout(resolve, 3000));

    await expect(readFile(marker)).rejects.toThrow();
  }, 10_000);

  it.each(['gc', 'maintenance'])(
    "refuses git %s, whose worktree prune of git's own would follow a link",
    async (command) => {
      const git = await GitFixture.create({ 'README.md': '# Demo' });
      const victim = join(git.clone, '..', 'victim');
      await mkdir(victim);
      await writeFile(join(victim, 'keep'), 'keep\n');
      await mkdir(join(git.clone, '.git', 'worktrees'));
      await symlink(victim, join(git.clone, '.git', 'worktrees', 'evil'));

      // Unguarded, so only the refusal keeps gc from following the link.
      await expect(hostGit({ gitDir: join(git.clone, '.git') }, [command, 'run'])).rejects.toThrow(
        `git ${command} never runs on the host`,
      );

      expect(await readFile(join(victim, 'keep'), 'utf8')).toBe('keep\n');
    },
  );

  it('gives what the command reads on its standard input', async () => {
    const git = await GitFixture.create({ 'README.md': '# Demo' });
    const sha = await hostGit(sharedClone(git.clone), ['hash-object', '--stdin'], {
      input: 'hello\n',
    });
    // The blob of "hello\n".
    expect(sha.trim()).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  });
});
