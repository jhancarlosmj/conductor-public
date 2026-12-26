import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { MemoryLocks, type Locks } from './lock.ts';
import { removeFolder } from './folder-copies.ts';
import { hooksInstallCommand, ProjectStore, STORE_LOCK, type FillStore } from './pnpm-store.ts';
import { TrustedClone } from './trusted-clone.ts';

const execFileAsync = promisify(execFile);

const root = () => mkdtemp(join(tmpdir(), 'conductor-pnpm-'));

const BASE_1 = '1'.repeat(40);
const BASE_2 = '2'.repeat(40);

/** A fill that writes the base it fetched into the store, as a package file. */
const recordingFill = (fills: string[] = []): FillStore =>
  vi.fn(async ({ path }, base: string) => {
    fills.push(base);
    await mkdir(join(path, 'v11', 'files'), { recursive: true });
    await writeFile(join(path, 'v11', 'files', 'package.js'), `fetched from ${base}\n`);
    return true;
  });

const packageIn = (store: string) => readFile(join(store, 'v11', 'files', 'package.js'), 'utf8');

describe('ProjectStore.copy', () => {
  it("gives a run a copy of the project's store, filled from the base", async () => {
    const store = new ProjectStore(await root(), new MemoryLocks(), recordingFill());
    const copy = await store.copy(BASE_1);

    expect(await packageIn(copy.path)).toBe(`fetched from ${BASE_1}\n`);
  });

  it('gives each copy an empty lock folder of its own, for its owner alone', async () => {
    const store = new ProjectStore(await root(), new MemoryLocks(), recordingFill());
    const first = await store.copy(BASE_1);
    const second = await store.copy(BASE_1);

    expect(first.locks).not.toBe(second.locks);
    for (const { locks } of [first, second]) {
      expect(await readdir(locks)).toEqual([]);
      expect((await lstat(locks)).mode & 0o777).toBe(0o700);
    }
  });

  it.each(['', 'develop', 'abc'])('refuses a base that is not a sha: %j', async (base) => {
    const fill = recordingFill();
    const store = new ProjectStore(await root(), new MemoryLocks(), fill);

    await expect(store.copy(base)).rejects.toThrow('not a sha');
    expect(fill).not.toHaveBeenCalled();
  });

  it('fills the store once per base, and again once the base moves on', async () => {
    const fills: string[] = [];
    const store = new ProjectStore(await root(), new MemoryLocks(), recordingFill(fills));

    await store.copy(BASE_1);
    await store.copy(BASE_1);
    await store.copy(BASE_2);

    expect(fills).toEqual([BASE_1, BASE_2]);
  });

  it('fills the store again for the next run when the fill asks to be tried again', async () => {
    const fills: string[] = [];
    const fill: FillStore = async (store, base) => {
      await recordingFill(fills)(store, base);
      return false;
    };
    const store = new ProjectStore(await root(), new MemoryLocks(), fill);

    await store.copy(BASE_1);
    await store.copy(BASE_1);

    expect(fills).toEqual([BASE_1, BASE_1]);
  });

  it('gives each fill a fresh lock folder of its own, apart from the store', async () => {
    const seen: string[][] = [];
    const fill: FillStore = async (store, base) => {
      seen.push(await readdir(store.locks));
      await writeFile(join(store.locks, 'all-stores.lock'), '');
      expect(store.locks.startsWith(store.path)).toBe(false);
      return recordingFill()(store, base);
    };
    const store = new ProjectStore(await root(), new MemoryLocks(), fill);

    await store.copy(BASE_1);
    await store.copy(BASE_2);

    expect(seen).toEqual([[], []]);
  });

  it("keeps a run's changes out of the store and out of every other run's copy", async () => {
    const dir = await root();
    const store = new ProjectStore(dir, new MemoryLocks(), recordingFill());
    const first = await store.copy(BASE_1);
    const second = await store.copy(BASE_1);

    await writeFile(join(first.path, 'v11', 'files', 'package.js'), 'altered\n');
    await writeFile(join(first.path, 'v11', 'files', 'planted.js'), 'planted\n');
    const third = await store.copy(BASE_1);

    for (const copy of [second, third]) {
      expect(await packageIn(copy.path)).toBe(`fetched from ${BASE_1}\n`);
      expect(existsSync(join(copy.path, 'v11', 'files', 'planted.js'))).toBe(false);
    }
    expect(await packageIn(join(dir, 'store'))).toBe(`fetched from ${BASE_1}\n`);
  });

  it('removes the copy and its lock folder when the run lets go of it', async () => {
    const store = new ProjectStore(await root(), new MemoryLocks(), recordingFill());
    const copy = await store.copy(BASE_1);

    await copy.remove();

    expect(existsSync(copy.path)).toBe(false);
    expect(existsSync(copy.locks)).toBe(false);
  });

  it('removes a copy an agent made immutable and read-only', async () => {
    const store = new ProjectStore(await root(), new MemoryLocks(), recordingFill());
    const copy = await store.copy(BASE_1);
    await execFileAsync('/usr/bin/chflags', ['-R', 'uchg', copy.path]);
    await execFileAsync('/bin/chmod', ['-R', 'a-w', copy.locks]);

    await copy.remove();

    expect(existsSync(copy.path)).toBe(false);
  });

  it('moves aside a copy that will not go, and still makes the next one', async () => {
    const dir = await root();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = new ProjectStore(dir, new MemoryLocks(), recordingFill(), {
      removeFolder: async (path) => {
        if (path.includes('/runs/')) throw new Error('EPERM');
        await removeFolder(path);
      },
    });
    const copy = await store.copy(BASE_1);

    await copy.remove();
    expect(existsSync(copy.path)).toBe(false);
    expect(await readdir(join(dir, 'stuck'))).toHaveLength(1);
    const next = await store.copy(BASE_1);

    expect(await packageIn(next.path)).toBe(`fetched from ${BASE_1}\n`);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('moved aside'));
    error.mockRestore();
  });

  it('tries the copies moved aside again on each sweep, and says with its size which will not go', async () => {
    const dir = await root();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let stubborn = true;
    const store = new ProjectStore(dir, new MemoryLocks(), recordingFill(), {
      removeFolder: async (path) => {
        if (stubborn && path.includes('/runs/')) throw new Error('EPERM');
        if (stubborn && path.includes('/stuck/')) throw new Error('still EPERM');
        await removeFolder(path);
      },
    });
    const copy = await store.copy(BASE_1);
    await copy.remove();

    await store.copy(BASE_1);
    expect(await readdir(join(dir, 'stuck'))).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/still not removed, \S+ left/));

    stubborn = false;
    await store.copy(BASE_1);
    expect(await readdir(join(dir, 'stuck'))).toEqual([]);
    error.mockRestore();
  });

  it('removes the copies a dead process left, and keeps those of a live one', async () => {
    const dir = await root();
    const store = new ProjectStore(dir, new MemoryLocks(), recordingFill());
    const live = await store.copy(BASE_1);
    const dead = join(dir, 'runs', 'dead');
    await mkdir(join(dead, 'store', 'v11'), { recursive: true });
    await execFileAsync('/usr/bin/chflags', ['-R', 'uchg', dead]);
    // A pid no process has: above the highest pid macOS gives.
    await writeFile(join(dir, 'runs', 'dead.owner'), '999999@Thu Jan  1 00:00:00 1970');

    await store.copy(BASE_1);

    expect(existsSync(dead)).toBe(false);
    expect(existsSync(join(dir, 'runs', 'dead.owner'))).toBe(false);
    expect(existsSync(live.path)).toBe(true);
  });

  it('still gives a copy when the fill fails, and tries the fill again on the next run', async () => {
    const fills: string[] = [];
    const fill: FillStore = async (store, base) => {
      fills.push(base);
      if (fills.length === 1) throw new Error('registry unreachable');
      return recordingFill()(store, base);
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = new ProjectStore(await root(), new MemoryLocks(), fill);

    const first = await store.copy(BASE_1);
    const second = await store.copy(BASE_1);

    expect(existsSync(first.path)).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('registry unreachable'));
    expect(fills).toEqual([BASE_1, BASE_1]);
    expect(await packageIn(second.path)).toBe(`fetched from ${BASE_1}\n`);
    error.mockRestore();
  });

  it('leaves nothing in runs/ when the copy of the store fails, and gives the caller the error (#84)', async () => {
    const dir = await root();
    // A fill that takes the store away, so its clonefile(2) copy fails.
    const fill: FillStore = async ({ path }) => {
      await rm(path, { recursive: true, force: true });
      return true;
    };
    const store = new ProjectStore(dir, new MemoryLocks(), fill);

    await expect(store.copy(BASE_1)).rejects.toThrow();

    expect(await readdir(join(dir, 'runs'))).toEqual([]);
  });

  it("fills and copies the store under the store's lock, so no copy catches a fill midway", async () => {
    const dir = await root();
    const events: string[] = [];
    const inner = new MemoryLocks();
    const locks: Locks = {
      take: (name) => inner.take(name),
      hold: (name, use) =>
        inner.hold(name, async () => {
          events.push(`hold ${name}`);
          try {
            return await use();
          } finally {
            const runs = await readdir(join(dir, 'runs')).catch(() => []);
            events.push(`free ${name} with ${runs.length} in runs/`);
          }
        }),
    };
    const fill: FillStore = async (store, base) => {
      events.push('fill');
      return recordingFill()(store, base);
    };
    const store = new ProjectStore(dir, locks, fill);

    const copy = await store.copy(BASE_1);

    // The copy and its owner file are both in place before the lock goes.
    expect(events).toEqual([`hold ${STORE_LOCK}`, 'fill', `free ${STORE_LOCK} with 2 in runs/`]);
    expect(await packageIn(copy.path)).toBe(`fetched from ${BASE_1}\n`);
    expect(await readdir(join(dir, 'runs'))).toHaveLength(2);
  });
});

describe('removeFolder', () => {
  it('removes a folder whose files are immutable and whose folders deny writing', async () => {
    const dir = join(await root(), 'copy');
    await mkdir(join(dir, 'inner'), { recursive: true });
    await writeFile(join(dir, 'inner', 'file'), 'x');
    await execFileAsync('/bin/chmod', ['+a', 'everyone deny delete', join(dir, 'inner', 'file')]);
    await execFileAsync('/usr/bin/chflags', ['uchg', join(dir, 'inner', 'file')]);
    await chmod(join(dir, 'inner'), 0o500);

    await removeFolder(dir);

    expect(existsSync(dir)).toBe(false);
  });

  it('removes a folder with an append-only file and a folder no one may read or enter', async () => {
    const dir = join(await root(), 'copy');
    await mkdir(join(dir, 'locked', 'deeper'), { recursive: true });
    await writeFile(join(dir, 'append-only'), 'x');
    await writeFile(join(dir, 'locked', 'deeper', 'file'), 'x');
    await execFileAsync('/usr/bin/chflags', ['uappnd', join(dir, 'append-only')]);
    await chmod(join(dir, 'locked', 'deeper'), 0o000);
    await chmod(join(dir, 'locked'), 0o000);

    await removeFolder(dir);

    expect(existsSync(dir)).toBe(false);
  });

  it('does nothing for a folder that is not there', async () => {
    await expect(removeFolder(join(await root(), 'missing'))).resolves.toBeUndefined();
  });
});

describe('hooksInstallCommand', () => {
  it("writes the base's hooks into the clone, whatever an agent left in the clone's checkout and refs", async () => {
    const installer =
      '#!/bin/sh\nprintf "%s\\n" "$1" > "$(git rev-parse --git-common-dir)/hooks/pre-commit"\n';
    const git = await GitFixture.create({ 'install-hooks.sh': installer });
    const base = await git.git('rev-parse', `origin/${git.base}`);
    // An agent's own installer, on a branch, checked out, and as the replacement of the base.
    const planted = await git.commitOnBranch('agent/5-x', {
      'install-hooks.sh':
        '#!/bin/sh\nprintf "planted\\n" > "$(git rev-parse --git-common-dir)/hooks/pre-commit"\n',
    });
    await git.git('checkout', '--quiet', '--force', 'agent/5-x');
    await git.git('replace', base, planted);
    const trusted = new TrustedClone({
      path: join(await root(), 'trusted'),
      clonePath: git.clone,
      baseBranch: git.base,
      locks: new MemoryLocks(),
    });
    await trusted.fetchBase();

    const command = hooksInstallCommand(['sh', 'install-hooks.sh', 'from-the-base'], {
      clonePath: git.clone,
      exportBase: trusted.exportCommand(base),
    });
    await execFileAsync('/bin/sh', ['-c', command], { env: ENV });

    expect(await readFile(join(git.clone, '.git', 'hooks', 'pre-commit'), 'utf8')).toBe(
      'from-the-base\n',
    );
  });
});
