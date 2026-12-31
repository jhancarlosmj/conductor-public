// What the Conductor needs of the Sandcastle it has installed (ADR 0007): the
// version it pins, no removal in place of a folder a sandbox can write
// (mattpocock/sandcastle#1915, fixed upstream in 0.20.0), and the local patch
// that 0.21.0 still needs: such a removal takes all of the folder whatever a
// process left behind pinned in it, and the host takes the token alone from
// .sandcastle/.env, never a value of its own, and no file over 1 MiB. 0.21.0
// itself refuses a file that is not plain. These read the Sandcastle
// installed, so an update that loses any of it fails here, not in a run.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ENV } from '../test/git-fixture.ts';
import { PINNED_CASES, unpinForCleanup } from '../test/pinned-folders.ts';
import {
  body,
  distFiles,
  fileDefining,
  moduleDefining,
  removeWorktree,
  runOnHost,
  sandcastleDist,
} from '../test/sandcastle-dist.ts';
import { describeError } from './moves.ts';

const run = promisify(execFile);

/** The Sandcastle version package.json pins, and the patch is made for. */
const PINNED = '0.21.0';

interface PrivateDirs {
  readonly root: string;
  readonly home: string;
  readonly tmp: string;
  readonly closing: string;
}

/** seatbelt()'s own making and removal of a run's private home and tmp. */
const seatbeltPrivateDirs = () =>
  moduleDefining<{ makePrivateDirs: unknown; removePrivateDirs: (dirs: PrivateDirs) => unknown }>(
    'var movedRoot =',
  );

describe('the Sandcastle the Conductor runs (ADR 0007)', () => {
  // Each test's temporary folders, removed after it with whatever flags,
  // access lists and modes it left on them.
  const made: string[] = [];
  const tempDir = async (): Promise<string> => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'conductor-sandcastle-')));
    made.push(dir);
    return dir;
  };
  afterEach(async () => {
    for (const dir of made.splice(0)) {
      await unpinForCleanup(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  /** A folder of 50 files a removal must leave as it is. */
  const victimIn = async (dir: string): Promise<string> => {
    const victim = join(dir, 'victim');
    await mkdir(victim);
    for (let n = 0; n < 50; n++) await writeFile(join(victim, `keep-${n}`), 'keep\n');
    return victim;
  };

  it(`is ${PINNED}, the version package.json pins, with the local patch applied`, async () => {
    const manifest = JSON.parse(
      await readFile(join(sandcastleDist, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    const ours = JSON.parse(await readFile('package.json', 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.version).toBe(PINNED);
    expect(ours.dependencies['@ai-hero/sandcastle']).toBe(PINNED);
    expect(existsSync(join(sandcastleDist, 'unpin-tree.js'))).toBe(true);
  });

  it("moves seatbelt()'s private home and tmp to a folder no sandbox writes before removing them, as the sandbox closes", async () => {
    const { text } = await fileDefining('var movedRoot =');
    const removal = body(text, 'var removePrivateDirs =');
    const moved = removal.indexOf('fs.rename(dirs.root, movedRoot(dirs))');
    expect(moved).toBeGreaterThan(-1);
    expect(removal.indexOf('unpinTree(dirs.closing)')).toBeGreaterThan(moved);
    expect(removal.indexOf('fs.remove(dirs.closing')).toBeGreaterThan(moved);
    expect(removal).not.toContain('remove(dirs.root');
  });

  it('moves them there first on shutdown too', async () => {
    const { text } = await fileDefining('var registerNativeSandboxShutdown =');
    const shutdown = body(text, 'var registerNativeSandboxShutdown =');
    const moved = shutdown.indexOf('renameSync(dirs.root, movedRoot(dirs))');
    expect(moved).toBeGreaterThan(-1);
    expect(shutdown.indexOf('unpinTree(dirs.closing)')).toBeGreaterThan(moved);
    expect(shutdown.indexOf('rmSync(dirs.closing')).toBeGreaterThan(moved);
    expect(shutdown).not.toContain('rmSync(dirs.root');
  });

  it("removes bwrap()'s private folders only where no process of the sandbox outlives it", async () => {
    // bwrap() removes them in place, but in a PID namespace of their own that
    // dies with its first process, so nothing is left to swap in a link.
    const { text } = await fileDefining('var registerBwrapShutdown =');
    expect(body(text, 'var registerBwrapShutdown =')).toMatch(
      /if \(gone\) \{[\s\S]*unpinTree\(root\);\s*rmSync\(root/,
    );
    const args = (await distFiles()).filter(({ text }) => text.includes('"--die-with-parent"'));
    expect(args).toHaveLength(1);
    expect(args[0]!.text).toContain('"--unshare-all"');
    expect(body(args[0]!.text, 'var removePrivateDirs =')).toContain('unpinTree(dirs.root)');
  });

  it('moves a worktree and its record aside before removing them, and prunes no orphan in place', async () => {
    const { text } = await fileDefining('var removeWorktree =');
    const removal = body(text, 'var removeWorktree =');
    const moved = removal.indexOf('moveAside(worktreePath');
    expect(moved).toBeGreaterThan(-1);
    expect(removal.indexOf('deleteMoved(worktree)')).toBeGreaterThan(moved);
    expect(body(text, 'var removeOrphan =')).toContain('moveAside(entryPath');
    expect(body(text, 'var deleteMoved =')).toMatch(/unpinTree\(moved\.value\)[\s\S]*fs\.remove/);
  });

  it("removes seatbelt()'s private folders without following a link in them, and leaves nothing behind", async () => {
    const { makePrivateDirs, removePrivateDirs } = await seatbeltPrivateDirs();
    const victim = await victimIn(await tempDir());
    const dirs = (await runOnHost(makePrivateDirs)) as PrivateDirs;
    await writeFile(join(dirs.home, 'own'), 'own\n');
    await symlink(victim, join(dirs.home, 'link'));
    await symlink(victim, join(dirs.tmp, 'link'));

    await runOnHost(removePrivateDirs(dirs));

    expect(existsSync(dirs.root)).toBe(false);
    expect(existsSync(dirs.closing)).toBe(false);
    expect((await readdir(victim)).length).toBe(50);
  });

  it.each(PINNED_CASES)(
    "removes seatbelt()'s private folders with %s, and leaves nothing in the temp dir",
    async (_, plant) => {
      const { makePrivateDirs, removePrivateDirs } = await seatbeltPrivateDirs();
      const dirs = (await runOnHost(makePrivateDirs)) as PrivateDirs;
      made.push(dirs.root, dirs.closing);
      await plant(dirs.home);
      await plant(dirs.tmp);

      await runOnHost(removePrivateDirs(dirs));

      expect(existsSync(dirs.root)).toBe(false);
      expect(existsSync(dirs.closing)).toBe(false);
    },
  );

  /** A repository with a commit and a worktree at `.sandcastle/worktrees/run`. */
  const repoWithWorktree = async (dir: string) => {
    const repo = join(dir, 'repo');
    const worktrees = join(repo, '.sandcastle', 'worktrees');
    const worktree = join(worktrees, 'run');
    await mkdir(repo);
    const git = (...args: string[]) => run('git', ['-C', repo, ...args], { env: ENV });
    await git('init', '--quiet');
    await git('commit', '--quiet', '--allow-empty', '-m', 'init');
    await git('worktree', 'add', '--quiet', '-b', 'run', worktree);
    return { repo, worktrees, worktree, git };
  };

  it.each([['a link to a folder outside', async () => undefined], ...PINNED_CASES] as const)(
    "removes a worktree with %s, and git's record of it, leaving nothing at its path or beside it",
    async (_, plant) => {
      const dir = await tempDir();
      const victim = await victimIn(dir);
      const { worktrees, worktree, git } = await repoWithWorktree(dir);
      await writeFile(join(worktree, 'work.txt'), 'work\n');
      await symlink(victim, join(worktree, 'link'));
      await mkdir(join(worktree, 'pinned'));
      await plant(join(worktree, 'pinned'));

      await removeWorktree(worktree);

      expect(await readdir(worktrees)).toEqual([]);
      expect((await git('worktree', 'list', '--porcelain')).stdout).not.toContain(worktree);
      expect((await readdir(victim)).length).toBe(50);
    },
  );

  it.each([['a link to a folder outside', async () => undefined], ...PINNED_CASES] as const)(
    'prunes an orphaned worktree folder with %s, leaving nothing of it',
    async (_, plant) => {
      const dir = await tempDir();
      const victim = await victimIn(dir);
      const { repo, worktrees } = await repoWithWorktree(dir);
      const orphan = join(worktrees, 'orphan');
      await mkdir(join(orphan, 'pinned'), { recursive: true });
      await symlink(victim, join(orphan, 'link'));
      await plant(join(orphan, 'pinned'));
      const { pruneStale } = await moduleDefining<{ pruneStale: (repoDir: string) => unknown }>(
        'var pruneStale =',
      );

      await runOnHost(pruneStale(repo));

      expect(await readdir(worktrees)).toEqual(['run']);
      expect((await readdir(victim)).length).toBe(50);
    },
  );
});

describe("the host's read of .sandcastle/.env, by 0.21.0 and the local patch", () => {
  // The one key the Conductor writes there; each probe uses it, so none
  // passes only because another key is dropped.
  const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
  const hostToken = process.env[TOKEN];
  const made: string[] = [];
  afterEach(async () => {
    if (hostToken === undefined) delete process.env[TOKEN];
    else process.env[TOKEN] = hostToken;
    for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  /** A repository with a commit, and a folder outside it, both with every link followed. */
  const repoAndOutside = async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'conductor-env-')));
    made.push(dir);
    const repo = join(dir, 'repo');
    const outside = join(dir, 'outside');
    await mkdir(join(repo, '.sandcastle'), { recursive: true });
    await mkdir(outside);
    const git = (...args: string[]) => run('git', ['-C', repo, ...args], { env: ENV });
    await git('init', '--quiet');
    await git('commit', '--quiet', '--allow-empty', '-m', 'init');
    return { repo, outside };
  };

  /**
   * What `name` holds in the environment Sandcastle gives the provider of a
   * sandbox it makes on a worktree of `repo`; noSandbox() would add the
   * host's own on top, so the provider's view is read instead.
   */
  const seen = async (repo: string, name: string): Promise<string> => {
    const { createWorktree } = await import('@ai-hero/sandcastle');
    const { noSandbox } = await import('@ai-hero/sandcastle/sandboxes/no-sandbox');
    const worktree = await createWorktree({ cwd: repo, branchStrategy: { type: 'merge-to-head' } });
    const provider = noSandbox();
    // Its create(), which Sandcastle calls with the environment it resolved.
    const inner = provider as unknown as {
      create(options: { env: Record<string, string> }): Promise<unknown>;
    };
    let given: Record<string, string> = {};
    const spy = {
      ...provider,
      create: (options: { env: Record<string, string> }) => {
        given = { ...options.env };
        return inner.create(options);
      },
    } as unknown as typeof provider;
    const sandbox = await worktree.createSandbox({ sandbox: spy });
    await sandbox.close();
    return given[name] ?? '';
  };

  it('reads .sandcastle/.env in one place alone, the patched resolveEnv, which every run, sandbox and worktree goes through (review of #9)', async () => {
    const files = await distFiles();
    const defining = files.filter(({ text }) => text.includes('var resolveEnv ='));
    expect(defining.map(({ path }) => path)).toEqual(['index.js']);
    const resolve = body(defining[0]!.text, 'var resolveEnv =');
    expect(resolve).toContain('parseEnvFile(repoDir)');
    expect(resolve).toContain('ENV_FILE_KEYS.has(key)');
    expect(resolve).not.toContain('process.env');
    const count = (text: string, part: string) => text.split(part).length - 1;
    for (const { path, text } of files) {
      expect(count(text, 'parseEnvFile('), path).toBe(path === 'index.js' ? 1 : 0);
      expect(count(text, 'readEnvFile('), path).toBe(path === 'index.js' ? 1 : 0);
      if (path === 'main.js') {
        // The CLI, which the Conductor never runs: the name only in init's
        // list of text files and in its help text.
        expect(count(text, '".env"'), path).toBe(
          count(body(text, 'var TEXT_FILE_EXTENSIONS ='), '".env"'),
        );
        expect(text, path).not.toContain('resolveEnv');
      } else {
        // Two more name it, and read nothing of it: parseEnvFile's own path,
        // and envFileToProtect, which keeps a sandbox from writing it.
        const named = ['var parseEnvFile =', 'var envFileToProtect =']
          .filter((definition) => text.includes(definition))
          .map((definition) => body(text, definition));
        for (const part of named) expect(part, path).not.toMatch(/\breadText|\breadFile\(/);
        const rest = named
          .reduce((left, part) => left.replace(part, ''), text)
          .replaceAll(/^\s*\/\/.*$/gm, '');
        expect(rest, path).not.toMatch(/["'`]\.env["'`]|\.sandcastle\/\.env/);
      }
    }
  });

  it('reads the token from a plain file of its own', async () => {
    const { repo } = await repoAndOutside();
    await writeFile(join(repo, '.sandcastle', '.env'), 'CLAUDE_CODE_OAUTH_TOKEN=plain\n');

    expect(await seen(repo, TOKEN)).toBe('plain');
  });

  it.each([
    'DEVELOPER_DIR',
    'CONDUCTOR_PROBE_OTHER',
    'PATH',
    'HOME',
    'CLAUDE_CODE_TMPDIR',
    'NODE_OPTIONS',
  ])(
    'takes no key but the token from the file, not %s (second adversarial review of #8)',
    async (key) => {
      const { repo, outside } = await repoAndOutside();
      await writeFile(
        join(repo, '.sandcastle', '.env'),
        `CLAUDE_CODE_OAUTH_TOKEN=plain\n${key}=${outside}\n`,
      );

      expect(await seen(repo, key)).not.toBe(outside);
      expect(await seen(repo, TOKEN)).toBe('plain');
    },
  );

  it("gives a key with no value nothing of the host's environment", async () => {
    const { repo } = await repoAndOutside();
    process.env[TOKEN] = 'host-secret';
    await writeFile(join(repo, '.sandcastle', '.env'), `${TOKEN}=\n`);

    expect(await seen(repo, TOKEN)).toBe('');
  });

  /** What a ticket's comment says of a sandbox on `repo` that did not start. */
  const refusal = async (repo: string): Promise<string> =>
    seen(repo, TOKEN).then(
      (value) => {
        throw new Error(`the sandbox started, its token ${value ? 'set' : 'empty'}`);
      },
      (error: unknown) => describeError(error),
    );

  it('refuses a link at .env to a file outside, saying why and nothing of that file (#88)', async () => {
    const { repo, outside } = await repoAndOutside();
    await writeFile(join(outside, 'secrets'), `${TOKEN}=outside-secret\n`);
    await symlink(join(outside, 'secrets'), join(repo, '.sandcastle', '.env'));

    const said = await refusal(repo);
    expect(said).toContain('.sandcastle/.env must be a plain file, but it is a symlink');
    expect(said).not.toContain('outside-secret');
  });

  it('refuses a link at .sandcastle to a folder outside that holds a .env (#88)', async () => {
    const { repo, outside } = await repoAndOutside();
    await writeFile(join(outside, '.env'), `${TOKEN}=outside-secret\n`);
    await rm(join(repo, '.sandcastle'), { recursive: true });
    await symlink(outside, join(repo, '.sandcastle'));

    const said = await refusal(repo);
    expect(said).toContain('.sandcastle is not a plain directory');
    expect(said).not.toContain('outside-secret');
  });

  it('refuses a hard link to a file outside (#88)', async () => {
    const { repo, outside } = await repoAndOutside();
    await writeFile(join(outside, 'secrets'), `${TOKEN}=outside-secret\n`);
    await link(join(outside, 'secrets'), join(repo, '.sandcastle', '.env'));

    const said = await refusal(repo);
    expect(said).toContain('it has more than one hard link');
    expect(said).not.toContain('outside-secret');
  });

  it('refuses a file larger than 1 MiB, and reads one of 1 MiB (#88)', async () => {
    const { repo } = await repoAndOutside();
    const env = join(repo, '.sandcastle', '.env');
    const line = `${TOKEN}=plain\n`;
    await writeFile(env, line + '#'.repeat(1024 * 1024 - line.length));
    expect(await seen(repo, TOKEN)).toBe('plain');

    await writeFile(env, line + '#'.repeat(1024 * 1024 - line.length + 1));
    expect(await refusal(repo)).toContain('it is larger than 1 MiB');
  });

  it("lets seatbelt() read a DEVELOPER_DIR only from its own options or the host's environment (#88)", async () => {
    const { text } = await fileDefining('var trustedDeveloperDir =');
    expect(body(text, 'var trustedDeveloperDir =')).toContain('trusted.includes(dir) ? dir');
    expect(text).toContain('trustedDeveloperDir(options.env, provider, hostDeveloperDir)');
  });
});
