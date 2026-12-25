import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentClone } from '../test/agent-clone.ts';
import { describe, expect, it } from 'vitest';
import type { AgentOutcome, AgentRun, AgentRunner } from './agent-runner.ts';
import { ConfigError, type ProjectConfig } from './config.ts';
import { hostConfigFile, hostFolder, hostLocksDir } from './host-files.ts';
import { loadHostSlots, sweepThenLoadHostSlots, type HostSlots } from './host-slots.ts';
import { MemoryJournal } from './journal.ts';
import {
  hostSlotLock,
  identityOf,
  lockFileName,
  MemoryLocks,
  processIdentity,
  slotLock,
  ticketLock,
  type Locks,
} from './lock.ts';
import { tick, TickError } from './tick.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { testProject } from '../test/project-config.ts';

const PINNED = 99;

const project = (name: string): ProjectConfig =>
  testProject({
    name,
    tracker: { kind: 'github', repo: `owner/${name}` },
    clonePath: `/clones/${name}`,
    baseBranch: 'develop',
    branchPrefix: 'agent/',
    readyLabel: 'ready-for-agent',
    trustedAuthors: ['conductor'],
    policyPath: '.conductor/policy.json',
    pinnedIssue: PINNED,
    agent: { model: 'claude-test' },
    maxParallelTickets: 2,
  });

const finished: AgentOutcome = {
  completed: true,
  commits: ['a1b2c3d4e5f6'],
  sessionId: 'session-1',
  report: { proofs: [] },
};

/** A sandbox whose agent finishes once `during` lets it, recording the tickets it ran. */
class WaitingRunner implements AgentRunner {
  readonly runs: number[] = [];
  during: (run: AgentRun) => void | Promise<void> = () => undefined;
  async run(run: AgentRun): Promise<AgentOutcome> {
    this.runs.push(run.ticket);
    await this.during(run);
    return finished;
  }
  async resume(): Promise<AgentOutcome> {
    throw new Error('this suite never resumes an agent');
  }
  async review(): Promise<unknown> {
    throw new Error('this suite never reviews');
  }
  async screenWalk(): Promise<never> {
    throw new Error('this suite never walks screens');
  }
}

/** One project's tick, with its own tracker and locks, sharing the host's slots. */
const projectTick = (
  name: string,
  ready: readonly number[],
  hostSlots: HostSlots | null,
  {
    maxParallelTickets = 2,
    locks = new MemoryLocks(),
  }: { maxParallelTickets?: number; locks?: Locks } = {},
) => {
  const tracker = new MemoryTracker('conductor');
  tracker.add({ number: PINNED });
  for (const number of ready) tracker.add({ number, labels: ['ready-for-agent'] });
  const runner = new WaitingRunner();
  return {
    tracker,
    runner,
    run: () =>
      tick({
        config: { ...project(name), maxParallelTickets },
        tracker,
        runner,
        repository: agentClone(['a1b2c3d4e5f6']),
        journal: new MemoryJournal(),
        locks,
        ...(hostSlots ? { hostSlots } : {}),
      }),
  };
};

/** A folder for the host's files, never the real home. */
const hostDir = () => mkdtemp(join(tmpdir(), 'conductor-host-'));

const hostWith = async (config: unknown): Promise<string> => {
  const dir = await hostDir();
  await writeFile(hostConfigFile(dir), JSON.stringify(config));
  return dir;
};

/** The identity of a process that has ended. */
const deadIdentity = async (): Promise<string> => {
  const child = spawn('sleep', ['30']);
  const identity = await identityOf(child.pid ?? 0);
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
  expect(identity).toMatch(/^\d+@\S/);
  return identity ?? '';
};

describe('loadHostSlots', () => {
  it('gives no host slots, and writes nothing, without host.json', async () => {
    const dir = await hostDir();

    expect(await loadHostSlots(dir)).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it('gives no host slots when host.json sets no cap', async () => {
    expect(await loadHostSlots(await hostWith({}))).toBeNull();
  });

  it('gives the cap host.json sets', async () => {
    expect((await loadHostSlots(await hostWith({ maxParallelTickets: 3 })))?.cap).toBe(3);
  });

  it.each([0, 1.5, '2', -1])('refuses a cap of %j', async (cap) => {
    await expect(loadHostSlots(await hostWith({ maxParallelTickets: cap }))).rejects.toThrow(
      ConfigError,
    );
  });

  it.each(['null', '[]', '2'])('refuses a host.json holding %s', async (text) => {
    const dir = await hostDir();
    await writeFile(hostConfigFile(dir), text);
    await expect(loadHostSlots(dir)).rejects.toThrow(ConfigError);
  });

  it('refuses a host.json that is not JSON', async () => {
    const dir = await hostDir();
    await writeFile(hostConfigFile(dir), '{ not json');
    await expect(loadHostSlots(dir)).rejects.toThrow(ConfigError);
  });
});

describe('sweepThenLoadHostSlots', () => {
  it('reads host.json in the host folder of the home it is given', async () => {
    const home = await hostDir();
    await mkdir(hostFolder(home));
    await writeFile(hostConfigFile(hostFolder(home)), JSON.stringify({ maxParallelTickets: 2 }));

    expect(hostFolder(home)).toBe(join(home, '.conductor'));
    const slots = await sweepThenLoadHostSlots(async () => undefined, hostFolder(home));
    expect(slots?.cap).toBe(2);
  });

  it('sweeps before it reads a host.json that is not JSON, then fails', async () => {
    const dir = await hostDir();
    await writeFile(hostConfigFile(dir), '{ not json');
    let swept = false;

    await expect(
      sweepThenLoadHostSlots(async () => {
        swept = true;
      }, dir),
    ).rejects.toThrow(ConfigError);
    expect(swept).toBe(true);
  });
});

describe('the host cap', () => {
  it('with a host cap of 2, keeps the third ticket waiting though its project has a slot', async () => {
    const hostSlots = await loadHostSlots(await hostWith({ maxParallelTickets: 2 }));
    const first = projectTick('first', [3, 4], hostSlots);
    const second = projectTick('second', [7], hostSlots);
    let inside = 0;
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let bothInside!: () => void;
    const both = new Promise<void>((resolve) => {
      bothInside = resolve;
    });
    first.runner.during = async () => {
      if (++inside === 2) bothInside();
      await held;
    };

    const firstTick = first.run();
    await both;
    // Both host slots are the first project's: the second one's ticket waits.
    expect(await second.run()).toEqual({ moved: [] });
    expect(second.runner.runs).toEqual([]);
    expect(second.tracker.movedTo(7)).toEqual([]);

    letGo();
    expect((await firstTick).moved).toHaveLength(2);
    // Once they are free, the next tick of the second project takes one.
    expect(await second.run()).toEqual({ moved: [{ ticket: 7, state: 'agent:review' }] });
  });

  it('takes no host slot while its project has none free or taking one throws', async () => {
    const dir = await hostWith({ maxParallelTickets: 1 });
    const loaded = await loadHostSlots(dir);
    expect(loaded).not.toBeNull();
    const host = (loaded as HostSlots).locks;
    const taken: string[] = [];
    const hostSlots: HostSlots = {
      cap: 1,
      locks: {
        take: async (name) => {
          taken.push(name);
          return host.take(name);
        },
        hold: (name, use) => host.hold(name, use),
      },
    };
    const full = new MemoryLocks();
    // Another tick of the project holds its one slot.
    await full.take(slotLock(0));
    const broken: Locks = {
      take: async (name) => {
        if (name === slotLock(0)) throw new Error('the locks did not answer');
        return full.take(name);
      },
      hold: (name, use) => full.hold(name, use),
    };
    for (const locks of [full, broken]) {
      const { run } = projectTick('first', [5], hostSlots, { maxParallelTickets: 1, locks });
      taken.length = 0;
      await run().catch(() => undefined);
      // The host's slot stays free for another project the whole time.
      expect(taken).toEqual([]);
      const ticket = await full.take(ticketLock(5));
      expect(ticket).not.toBeNull();
      await ticket?.();
    }
  });

  it('lets go of the project slot when the host has none free or taking one throws', async () => {
    const dir = await hostWith({ maxParallelTickets: 1 });
    const loaded = await loadHostSlots(dir);
    expect(loaded).not.toBeNull();
    const fullHost = loaded as HostSlots;
    // Another project's tick holds the host's one slot.
    const held = await fullHost.locks.take(hostSlotLock(0));
    expect(held).toBeTruthy();
    const brokenHost: HostSlots = {
      cap: 1,
      locks: {
        take: async () => {
          throw new Error('the locks did not answer');
        },
        hold: (name, use) => fullHost.locks.hold(name, use),
      },
    };
    for (const hostSlots of [fullHost, brokenHost]) {
      const locks = new MemoryLocks();
      const { runner, run } = projectTick('first', [5], hostSlots, { locks });
      await run().catch(() => undefined);
      expect(runner.runs).toEqual([]);
      for (const name of [slotLock(0), ticketLock(5)]) {
        expect(await locks.take(name)).not.toBeNull();
      }
    }
    await held?.();
  });

  it.each([ticketLock(5), slotLock(0)])(
    'lets go of the host slot when letting go of %s throws',
    async (failing) => {
      const dir = await hostWith({ maxParallelTickets: 1 });
      const memory = new MemoryLocks();
      // The lock called `failing` throws as it is let go, and stays held.
      const locks: Locks = {
        take: async (name) => {
          const release = await memory.take(name);
          if (!release || name !== failing) return release;
          return async () => {
            throw new Error('the locks did not answer');
          };
        },
        hold: (name, use) => memory.hold(name, use),
      };
      const { run } = projectTick('first', [5], await loadHostSlots(dir), { locks });

      const error = await run().catch((caught: unknown) => caught);

      expect((error as TickError).errors.map((e: Error) => e.message)).toEqual([
        'the locks did not answer',
      ]);
      expect(await readdir(hostLocksDir(dir))).toEqual([]);
      // The other lock of the project was let go all the same.
      const other = failing === slotLock(0) ? ticketLock(5) : slotLock(0);
      expect(await memory.take(other)).not.toBeNull();
    },
  );

  it('gives a verdict a host slot too: a ticket in agent:review waits while the host is full', async () => {
    const hostSlots = await loadHostSlots(await hostWith({ maxParallelTickets: 1 }));
    const { tracker, run } = projectTick('first', [], hostSlots);
    tracker.add({ number: 6, labels: ['ready-for-agent', 'agent:review'] });
    const reads: number[] = [];
    const get = tracker.get.bind(tracker);
    tracker.get = async (number) => {
      if (number !== PINNED) reads.push(number);
      return get(number);
    };
    // Another project's tick holds the host's one slot.
    const held = await hostSlots?.locks.take(hostSlotLock(0));
    expect(held).toBeTruthy();

    expect(await run()).toEqual({ moved: [] });
    expect(reads).toEqual([]);

    await held?.();
    await run().catch(() => undefined);
    expect(reads).toContain(6);
  });

  it('takes over a host slot a tick that died left', async () => {
    const dir = await hostWith({ maxParallelTickets: 1 });
    await mkdir(hostLocksDir(dir), { recursive: true });
    const slot = join(hostLocksDir(dir), lockFileName(hostSlotLock(0)));
    await writeFile(slot, await deadIdentity());
    const { runner, run } = projectTick('first', [5], await loadHostSlots(dir));
    let holder: string | null = null;
    runner.during = async () => {
      holder = await readFile(slot, 'utf8');
    };

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });
    expect(holder).toBe(await processIdentity());
    expect(await readdir(hostLocksDir(dir))).toEqual([]);
  });

  it('runs as today without host.json: each project fills its own slots', async () => {
    const hostSlots = await loadHostSlots(await hostDir());
    const first = projectTick('first', [3, 4], hostSlots);
    const second = projectTick('second', [7], hostSlots);
    let inside = 0;
    let most = 0;
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const during = async () => {
      most = Math.max(most, ++inside);
      if (inside === 3) letGo();
      await held;
    };
    first.runner.during = during;
    second.runner.during = during;

    const [a, b] = await Promise.all([first.run(), second.run()]);

    expect(most).toBe(3);
    expect(a.moved).toHaveLength(2);
    expect(b).toEqual({ moved: [{ ticket: 7, state: 'agent:review' }] });
  });
});
