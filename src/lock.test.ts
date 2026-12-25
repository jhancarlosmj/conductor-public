import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireLock,
  FileLocks,
  identityOf,
  MemoryLocks,
  processIdentity,
  serialized,
  TAKEOVER_STALE_MS,
} from './lock.ts';

// The file system calls the locks make, recorded in order, and a hook run
// after each, so a test can act as another process would at that moment.
const fs = vi.hoisted(() => ({
  calls: [] as string[],
  after: undefined as ((call: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const recorded =
    <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const label = `${name} ${String(args[name === 'link' ? 1 : 0])}`;
      fs.calls.push(label);
      try {
        return await call(...args);
      } finally {
        await fs.after?.(label);
      }
    };
  return {
    ...real,
    link: recorded('link', real.link),
    rm: recorded('rm', real.rm),
    readFile: recorded('readFile', real.readFile) as typeof real.readFile,
  };
});
const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

beforeEach(() => {
  fs.calls.length = 0;
  fs.after = undefined;
});

const run = promisify(execFile);
const LOCK_MODULE = join(import.meta.dirname, 'lock.ts');

const lockPath = async () => join(await mkdtemp(join(tmpdir(), 'conductor-lock-')), 'tick.lock');

describe('acquireLock', () => {
  it('takes a free lock, writes its pid and start and frees it on release', async () => {
    const path = await lockPath();
    const release = await acquireLock(path);
    expect(release).not.toBeNull();
    expect(await readFile(path, 'utf8')).toBe(await processIdentity());
    expect(await processIdentity()).toMatch(new RegExp(`^${process.pid}@\\S`));
    await release?.();
    expect(await acquireLock(path)).not.toBeNull();
  });

  it.each([
    ['its pid and start', async () => (await identityOf(process.ppid)) ?? ''],
    ['its pid alone, as locks before the start was kept', async () => String(process.ppid)],
  ])('refuses a lock a live process holds, written with %s', async (_, holder) => {
    const path = await lockPath();
    await writeFile(path, await holder());
    expect(await acquireLock(path)).toBeNull();
  });

  it('takes over a lock whose pid another process got since its holder died', async () => {
    const path = await lockPath();
    await writeFile(path, `${process.ppid}@Thu Jan  1 00:00:00 1970`);
    expect(await acquireLock(path)).not.toBeNull();
    expect(await readFile(path, 'utf8')).toBe(await processIdentity());
  });

  it('leaves a lock that is no longer its own when released', async () => {
    const path = await lockPath();
    const release = await acquireLock(path);
    // Taken over meanwhile, as by a process that found this one dead.
    const other = (await identityOf(process.ppid)) ?? '';
    await writeFile(path, other);

    await release?.();

    expect(await readFile(path, 'utf8')).toBe(other);
  });

  it('waits for a takeover under way, and clears one left too long by a process that died in it', async () => {
    const path = await lockPath();
    await writeFile(path, '2147483646');
    const guard = `${path}.takeover`;
    await mkdir(guard);
    expect(await acquireLock(path)).toBeNull();

    const old = new Date(Date.now() - TAKEOVER_STALE_MS - 1000);
    await utimes(guard, old, old);
    expect(await acquireLock(path)).not.toBeNull();
    expect(await readFile(path, 'utf8')).toBe(await processIdentity());
  });

  it('holds the takeover guard until its own lock is linked in place', async () => {
    const path = await lockPath();
    await writeFile(path, '2147483646');

    expect(await acquireLock(path)).not.toBeNull();

    // Linked first, then the guard let go: no other takeover can find the
    // lock missing and remove the one about to be linked.
    const linked = fs.calls.lastIndexOf(`link ${path}`);
    const unguarded = fs.calls.indexOf(`rm ${path}.takeover`);
    expect(linked).toBeGreaterThan(-1);
    expect(linked).toBeLessThan(unguarded);
  });

  it('removes no lock in a takeover that finds none, as another may be linked in meanwhile', async () => {
    const path = await lockPath();
    await writeFile(path, (await identityOf(process.ppid)) ?? '');
    const other = `${process.ppid}@another`;
    fs.after = async (call) => {
      // Its live holder lets go once this process has failed to link.
      if (call === `link ${path}` && !fs.calls.includes(`readFile ${path}`)) await realFs.rm(path);
      // Another process links its lock in once the takeover finds none.
      if (call === `readFile ${path}`) {
        fs.after = undefined;
        await realFs.writeFile(path, other);
      }
    };

    expect(await acquireLock(path)).toBeNull();
    expect(await realFs.readFile(path, 'utf8')).toBe(other);
  });

  it.each([
    ['a free lock', null],
    ['a lock a dead process left', '2147483646'],
  ])(
    'gives %s to one of many processes trying at once',
    async (_, left) => {
      for (let round = 0; round < 10; round++) {
        const path = await lockPath();
        if (left) await writeFile(path, left);
        // Each process notes that it tried; the one that took the lock holds it
        // until all ten have, so no lock it leaves can be taken over meanwhile.
        const script = `import { readdir, writeFile } from 'node:fs/promises';
        import { acquireLock } from ${JSON.stringify(LOCK_MODULE)};
        const [path, tried] = process.argv.slice(1);
        const taken = await acquireLock(path);
        await writeFile(tried + '/' + process.pid, '');
        if (taken) {
          console.log('taken');
          while ((await readdir(tried)).length < 10) await new Promise((r) => setTimeout(r, 20));
        }`;
        const tried = await mkdtemp(join(tmpdir(), 'conductor-tried-'));
        const outputs = await Promise.all(
          Array.from({ length: 10 }, () =>
            run('node', ['--input-type=module', '--eval', script, path, tried]).then(
              (r) => r.stdout,
            ),
          ),
        );
        expect(outputs.filter((out) => out.includes('taken'))).toHaveLength(1);
      }
    },
    30_000,
  );

  it('takes over a lock left by a dead process', async () => {
    const path = await lockPath();
    await writeFile(path, '2147483646');
    expect(await acquireLock(path)).not.toBeNull();
    expect(await readFile(path, 'utf8')).toBe(await processIdentity());
  });
});

/** Whether two calls of `use` ever ran at the same time. */
const overlapOf = async (run: (use: () => Promise<void>) => Promise<void>) => {
  let inside = 0;
  let overlapped = false;
  const use = async () => {
    inside++;
    if (inside > 1) overlapped = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    inside--;
  };
  await Promise.all([run(use), run(use), run(use)]);
  return overlapped;
};

describe.each([
  ['FileLocks', async () => new FileLocks(await mkdtemp(join(tmpdir(), 'conductor-locks-')))],
  ['MemoryLocks', async () => new MemoryLocks()],
])('%s', (_, make) => {
  it('gives a lock to one holder at a time, and to the next once it is released', async () => {
    const locks = await make();
    const release = await locks.take('ticket-5');
    expect(release).not.toBeNull();
    expect(await locks.take('ticket-5')).toBeNull();
    expect(await locks.take('ticket-6')).not.toBeNull();

    await release?.();
    expect(await locks.take('ticket-5')).not.toBeNull();
  });

  it('runs what holds one lock one at a time, and what holds two different locks at once', async () => {
    const locks = await make();
    expect(await overlapOf((use) => locks.hold('clone', use))).toBe(false);
    let next = 0;
    expect(await overlapOf((use) => locks.hold(`clone-${next++}`, use))).toBe(true);
  });

  it('frees a held lock when what holds it fails', async () => {
    const locks = await make();
    await expect(locks.hold('clone', () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    expect(await locks.take('clone')).not.toBeNull();
  });
});

describe('FileLocks', () => {
  it('waits to hold a lock another live process holds, until that process frees it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-locks-'));
    const locks = new FileLocks(dir, { pollMs: 5 });
    // The parent process is alive, and is not this one.
    await writeFile(join(dir, 'clone.lock'), (await identityOf(process.ppid)) ?? '');
    let held = false;
    const holding = locks.hold('clone', async () => {
      held = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(held).toBe(false);

    await rm(join(dir, 'clone.lock'));
    await holding;
    expect(held).toBe(true);
  });
});

describe('serialized', () => {
  const target = () => ({
    calls: 0,
    async write(use: () => Promise<void>) {
      this.calls++;
      await use();
    },
    async read(use: () => Promise<void>) {
      this.calls++;
      await use();
    },
  });

  it('runs the methods it names one at a time, under one lock, on the object it wraps', async () => {
    const object = target();
    const wrapped = serialized(object, new MemoryLocks(), 'clone', ['write']);

    expect(await overlapOf((use) => wrapped.write(use))).toBe(false);
    expect(object.calls).toBe(3);
  });

  it('runs the methods it does not name at once', async () => {
    const wrapped = serialized(target(), new MemoryLocks(), 'clone', ['write']);
    expect(await overlapOf((use) => wrapped.read(use))).toBe(true);
  });
});
