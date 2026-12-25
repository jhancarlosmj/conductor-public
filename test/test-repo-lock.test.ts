// The seatbelt suites that run a tick hold the test repository one at a time,
// even from two processes, as two vitest runs are (#16).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { holdTestRepo } from './test-repo-lock.ts';

const HELPER = join(import.meta.dirname, 'test-repo-lock.ts');

/**
 * Another process that holds the test repository `repo` until its stdin
 * closes, as a suite of another vitest run would. Resolves once it holds it.
 */
const holderInAnotherProcess = async (locksDir: string, repo: string): Promise<ChildProcess> => {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { holdTestRepo } from ${JSON.stringify(HELPER)};
      const release = await holdTestRepo(process.argv[2], { locksDir: process.argv[1], pollMs: 20 });
      process.stdout.write('held\\n');
      process.stdin.resume();
      process.stdin.on('end', async () => { await release(); process.exit(0); });`,
      locksDir,
      repo,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('held')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`holder exited with ${code} before holding`)));
  });
  return child;
};

const exited = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null) resolve();
    else child.on('exit', () => resolve());
  });

const REPO = 'owner/sandbox';

describe('holdTestRepo', () => {
  const dirs: string[] = [];
  const children: ChildProcess[] = [];
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill();
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  const locksDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-test-locks-'));
    dirs.push(dir);
    return dir;
  };

  it('waits while a suite in another process holds the repository, and takes it once let go', async () => {
    const dir = await locksDir();
    const holder = await holderInAnotherProcess(dir, REPO);
    children.push(holder);

    let held = false;
    const waiting = holdTestRepo(REPO, { locksDir: dir, pollMs: 20 }).then((release) => {
      held = true;
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(held).toBe(false);

    holder.stdin?.end();
    await exited(holder);
    const release = await waiting;
    expect(held).toBe(true);
    await release();
  });

  it('does not wait for a suite that holds another repository', async () => {
    const dir = await locksDir();
    children.push(await holderInAnotherProcess(dir, 'owner/other'));

    const release = await holdTestRepo(REPO, { locksDir: dir, pollMs: 20, timeoutMs: 200 });
    await release();
  });

  it('takes over the repository from a suite that died holding it', async () => {
    const dir = await locksDir();
    const holder = await holderInAnotherProcess(dir, REPO);
    holder.kill('SIGKILL');
    await exited(holder);

    const release = await holdTestRepo(REPO, { locksDir: dir, pollMs: 20, timeoutMs: 5_000 });
    await release();
  });

  it('gives up once another suite has held the repository past the timeout', async () => {
    const dir = await locksDir();
    children.push(await holderInAnotherProcess(dir, REPO));

    const started = Date.now();
    await expect(
      holdTestRepo(REPO, { locksDir: dir, pollMs: 5_000, timeoutMs: 200 }),
    ).rejects.toThrow(/held the test repository/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
