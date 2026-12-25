// A sandbox run leaves no process alive on the host (ADR 0020,
// jhancarlosmj/conductor#66). The run's command, in the real seatbelt()
// sandbox of a run site, leaves a wait loop that calls setsid, as Claude
// Code's background commands do, and so leaves the run's process group, which
// Sandcastle kills. Once the site closes, after a normal end, a timeout or the
// real brake, read as a tick reads it from a tracker in memory, nothing of it
// is alive. The only process this test kills itself is
// that loop, should the site have left it.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Brake, BrakeError, PAUSE_LABEL, watchBrake } from '../src/brake.ts';
import { withTimeout } from '../src/pnpm-store.ts';
import { RunSites, type RunSite } from '../src/run-site.ts';
import { readSandboxRuns } from '../src/sandbox-runs.ts';
import { sandboxFolderOfHome, StrayKills } from '../src/stray-processes.ts';
import { MemoryTracker } from '../src/trackers/memory.ts';
import { GitFixture } from './git-fixture.ts';

/**
 * A wait loop in a session of its own, out of the run's group, for a file under the run's
 * folder that never comes, as the five shells of #66 were; its pid written in the checkout.
 * Its arguments name the folder: macOS shows ps no environment of its own binaries, such as
 * zsh, so their HOME tells nothing. The second's wait lets it call setsid before the
 * command ends and Sandcastle kills the group.
 */
const LEAVE_SLEEP =
  "perl -MPOSIX -e 'POSIX::setsid() or die; exec @ARGV' /bin/zsh -c " +
  '"until [ -f \\"$TMPDIR/never\\" ]; do sleep 2; done" </dev/null >/dev/null 2>&1 &' +
  ' echo $! > stray.pid; sleep 1';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The process group of `pid`, as ps gives it. */
const groupOf = (pid: number): Promise<number> =>
  new Promise((resolve, reject) => {
    execFile('ps', ['-o', 'pgid=', '-p', String(pid)], (error, stdout) => {
      if (error) reject(error);
      else resolve(Number(stdout.trim()));
    });
  });

/** A hooks-check site, which needs no token and no store, on a clone of a fixture's origin. */
const openSite = async (
  kills: StrayKills,
  signal?: AbortSignal,
): Promise<{ readonly site: RunSite; readonly clonePath: string }> => {
  const git = await GitFixture.create({ 'README.md': 'stray processes\n' });
  const base = await git.git('rev-parse', `origin/${git.base}`);
  await git.git('checkout', '--quiet', base);
  const sites = new RunSites({
    clonePath: git.clone,
    copies: { copy: async () => ({ path: git.clone, base, remove: async () => undefined }) },
    stores: {
      copy: () => Promise.reject(new Error('a check of the git hooks has no store')),
    },
    kills,
  });
  const site = await sites.open(
    { role: 'hooks-check', base, branch: 'conductor/hooks-check-66' },
    signal ? { signal } : {},
  );
  return { site, clonePath: git.clone };
};

/** The pinned issue and the ticket of the test's brake, read from a tracker in memory. */
const PINNED = 1;
const TICKET = 66;

/** The pid the run's command wrote, once it is there. */
const strayPid = async (site: RunSite): Promise<number> => {
  const file = join(site.path, 'stray.pid');
  await vi.waitFor(() => expect(existsSync(file)).toBe(true), { timeout: 30_000 });
  let pid = 0;
  await vi.waitFor(async () => {
    pid = Number((await readFile(file, 'utf8')).trim());
    expect(pid).toBeGreaterThan(0);
  });
  return pid;
};

describe('a sandbox run on the host', () => {
  /** How a case ends its run: by itself, at its time, or by the brake the test puts on. */
  type Ending = (site: RunSite, brakeOn: () => void) => Promise<void>;
  const cases: readonly (readonly [string, Ending])[] = [
    [
      'ends on its own',
      async (site) => {
        const result = await site.sandbox.exec(LEAVE_SLEEP, { signal: site.signal });
        expect(result.exitCode).toBe(0);
      },
    ],
    [
      'runs out of time',
      async (site) => {
        const running = site.sandbox.exec(`${LEAVE_SLEEP}; sleep 300`, { signal: site.signal });
        running.catch(() => undefined);
        await strayPid(site);
        // As the store's fill does: the run is stopped as its time is up.
        await expect(
          withTimeout(running, 1_000, 'the run').catch((error: unknown) => {
            site.abort(error);
            throw error;
          }),
        ).rejects.toThrow('longer than');
        await expect(running).rejects.toThrow('longer than');
      },
    ],
    [
      'meets the brake',
      async (site, brakeOn) => {
        const running = site.sandbox.exec(`${LEAVE_SLEEP}; sleep 300`, { signal: site.signal });
        running.catch(() => undefined);
        await strayPid(site);
        brakeOn();
        // Stopped as the watch reads the brake, before the site closes.
        await expect(running).rejects.toBeInstanceOf(BrakeError);
      },
    ],
  ];

  it.each(cases)('leaves no process alive once it %s', async (_, ending) => {
    const kills = new StrayKills();
    // The real brake, as a tick reads it, on a tracker in memory: no write reaches GitHub.
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: PINNED });
    tracker.add({ number: TICKET });
    const watch = watchBrake(() => new Brake(tracker, PINNED).check(TICKET), {
      intervalMs: 100,
    });
    const { site, clonePath } = await openSite(kills, watch.signal);
    let pid = 0;
    try {
      try {
        // The run's folder is declared already, as its HOME's.
        const home = await site.sandbox.exec('printf %s "$HOME"', { signal: site.signal });
        const [declared] = (await readSandboxRuns({ clonePath, slots: 1 })).runs;
        expect(declared?.folder).toBe(sandboxFolderOfHome(home.stdout));
        expect(declared?.folder).not.toBeNull();
        await ending(site, () => {
          tracker.issue(PINNED).labels = [PAUSE_LABEL];
        });
        pid = await strayPid(site);
        // It left the run's group: Sandcastle's kill of the group misses it.
        expect(alive(pid)).toBe(true);
        expect(await groupOf(pid)).toBe(pid);
      } finally {
        watch.stop();
        await site.close();
      }
      expect(site.signal.aborted).toBe(true);
      expect(alive(pid)).toBe(false);
      expect(kills.all()).toEqual([
        expect.objectContaining({ role: 'hooks-check', killed: expect.any(Number), left: 0 }),
      ]);
      expect(kills.all()[0]?.killed).toBeGreaterThanOrEqual(1);
    } finally {
      // The loop this test's run started, should the site have left it.
      if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
});
