// The sandbox runs the host declares (ADR 0010, jhancarlosmj/conductor#13).
import { spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hostConfigFile, hostLocksDir, locksDir, sandboxRunsDir } from './host-files.ts';
import {
  hostSlotLock,
  identityOf,
  lockFileName,
  processIdentity,
  slotLock,
  ticketLock,
} from './lock.ts';
import {
  FileSandboxRuns,
  readDeclaredLogs,
  readSandboxRuns,
  sweepSandboxRuns,
  WRITE_STALE_MS,
  WRITING_SUFFIX,
  type SandboxRunStart,
} from './sandbox-runs.ts';
import { belongsTo, listHostProcesses, StrayKills, type SandboxFolder } from './stray-processes.ts';
import { folderAt, testFolder } from '../test/sandbox-folder.ts';

const SHA = 'a'.repeat(40);
const REVIEW: SandboxRunStart = {
  ticket: 5,
  role: 'reviewer',
  reviewer: 'release',
  sha: SHA,
  log: '/clone/.sandcastle/logs/review.log',
};

/** The sandbox folder seatbelt() made for a run. */
const FOLDER = testFolder();

const runsDir = async () => join(await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-')), 'runs');

describe('FileSandboxRuns.declare', () => {
  it('writes one whole declaration, with its start and its process, and nothing beside it', async () => {
    const dir = await runsDir();
    const runs = new FileSandboxRuns(dir, { now: () => new Date('2026-12-18T10:00:00.000Z') });

    await runs.declare(REVIEW);

    const names = await readdir(dir);
    expect(names).toEqual([expect.stringMatching(/^reviewer-5-[0-9a-f]{12}\.json$/)]);
    expect(JSON.parse(await readFile(join(dir, names[0] ?? ''), 'utf8'))).toEqual({
      ...REVIEW,
      startedAt: '2026-12-18T10:00:00.000Z',
      process: await processIdentity(),
      folder: null,
    });
  });

  it('names a store fill, which is for no ticket, apart from any ticket', async () => {
    const dir = await runsDir();

    await new FileSandboxRuns(dir).declare({
      ticket: null,
      role: 'store-fill',
      reviewer: null,
      sha: SHA,
      log: null,
    });

    expect(await readdir(dir)).toEqual([
      expect.stringMatching(/^store-fill-none-[0-9a-f]+\.json$/),
    ]);
  });

  it('withdraws only its own declaration, and twice as once', async () => {
    const dir = await runsDir();
    const runs = new FileSandboxRuns(dir);

    const first = await runs.declare(REVIEW);
    await runs.declare(REVIEW);
    await first.withdraw();
    await first.withdraw();

    expect(await readdir(dir)).toHaveLength(1);
  });

  it('leaves nothing when it cannot tell its process', async () => {
    const dir = await runsDir();
    const runs = new FileSandboxRuns(dir, {
      identity: () => Promise.reject(new Error('no ps')),
    });

    await expect(runs.declare(REVIEW)).rejects.toThrow('no ps');
    expect(await readdir(dir).catch(() => [])).toEqual([]);
  });

  it("holds the run's sandbox folder once it is told it, whole, and nothing once withdrawn (jhancarlosmj/conductor#66)", async () => {
    const dir = await runsDir();
    const declared = await new FileSandboxRuns(dir).declare(REVIEW);

    await declared.recordFolder(FOLDER);

    const names = await readdir(dir);
    expect(names).toEqual([expect.stringMatching(/^reviewer-5-[0-9a-f]{12}\.json$/)]);
    expect(JSON.parse(await readFile(join(dir, names[0] ?? ''), 'utf8'))).toMatchObject({
      ...REVIEW,
      folder: FOLDER,
    });
    await declared.withdraw();
    await declared.recordFolder(FOLDER);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reads a declaration written before it held a folder as one with none', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    await mkdir(sandboxRunsDir(clonePath), { recursive: true });
    const older = {
      ...REVIEW,
      startedAt: '2026-12-18T10:00:00.000Z',
      process: await processIdentity(),
    };
    await writeFile(join(sandboxRunsDir(clonePath), 'reviewer-5-1.json'), JSON.stringify(older));

    expect((await readSandboxRuns({ clonePath, slots: 1 })).runs).toEqual([
      { ...older, folder: null },
    ]);
  });
});

/** The identity of a process that ran and is gone: a tick that died. */
const deadIdentity = async (): Promise<string> => {
  const child = spawn('sleep', ['30']);
  const identity = await identityOf(child.pid ?? 0);
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
  expect(identity).toMatch(/^\d+@\S/);
  return identity ?? '';
};

/** This process's pid as a process that started at another time had it: a pid reused. */
const reusedIdentity = () => `${process.pid}@Thu Jan  1 00:00:00 1970`;

/** A project's clone with `declared` written as each tick would, under `process`. */
const cloneWith = async (
  declared: readonly { run: SandboxRunStart; process: string; folder?: SandboxFolder }[],
) => {
  const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
  for (const { run, process: identity, folder } of declared) {
    const made = await new FileSandboxRuns(sandboxRunsDir(clonePath), {
      identity: async () => identity,
    }).declare(run);
    if (folder) await made.recordFolder(folder);
  }
  return clonePath;
};

const AGENT: SandboxRunStart = { ticket: 7, role: 'agent', reviewer: null, sha: SHA, log: null };

describe('readSandboxRuns', () => {
  it('gives a run while its declaration is there and its process lives, and none once it is withdrawn', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    const { withdraw } = await new FileSandboxRuns(sandboxRunsDir(clonePath)).declare(REVIEW);

    const { runs } = await readSandboxRuns({ clonePath, slots: 2 });
    expect(runs).toEqual([
      { ...REVIEW, startedAt: expect.any(String), process: await processIdentity(), folder: null },
    ]);

    await withdraw();
    expect((await readSandboxRuns({ clonePath, slots: 2 })).runs).toEqual([]);
  });

  it('gives none of a tick that died, nor of a process whose pid another got since', async () => {
    const clonePath = await cloneWith([
      { run: AGENT, process: await deadIdentity() },
      { run: { ...AGENT, ticket: 8 }, process: reusedIdentity() },
      { run: REVIEW, process: await processIdentity() },
    ]);

    const { runs } = await readSandboxRuns({ clonePath, slots: 2 });

    expect(runs.map(({ ticket, role }) => ({ ticket, role }))).toEqual([
      { ticket: 5, role: 'reviewer' },
    ]);
  });

  it('gives none for a clone where no run was ever declared', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    expect(await readSandboxRuns({ clonePath, slots: 2 })).toEqual({
      runs: [],
      slotsInUse: 0,
      hostSlots: null,
      ticketsInWork: [],
    });
  });

  it('skips a declaration being written and a file that is no declaration', async () => {
    const clonePath = await cloneWith([{ run: REVIEW, process: await processIdentity() }]);
    const dir = sandboxRunsDir(clonePath);
    await writeFile(join(dir, `agent-7-0${WRITING_SUFFIX}`), '{"ticket":');
    await writeFile(join(dir, 'agent-7-1.json'), 'not json');
    await writeFile(join(dir, 'agent-7-2.json'), JSON.stringify({ ticket: 7 }));

    const { runs } = await readSandboxRuns({ clonePath, slots: 2 });

    expect(runs.map(({ role }) => role)).toEqual(['reviewer']);
  });

  it('skips a declaration that names a role no run site has', async () => {
    const live = await processIdentity();
    const clonePath = await cloneWith([
      { run: REVIEW, process: live },
      { run: { ...REVIEW, role: 'deployer' as SandboxRunStart['role'] }, process: live },
    ]);

    const { runs } = await readSandboxRuns({ clonePath, slots: 2 });

    expect(runs.map(({ role }) => role)).toEqual(['reviewer']);
  });

  it('skips a folder or a link named like a declaration, and still gives the rest', async () => {
    const live = await processIdentity();
    const clonePath = await cloneWith([{ run: REVIEW, process: live }]);
    const dir = sandboxRunsDir(clonePath);
    await mkdir(join(dir, 'agent-7-3.json'));
    // A whole declaration elsewhere, of a live process: still no run of this clone.
    const elsewhere = join(await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-')), 'run.json');
    await writeFile(
      elsewhere,
      JSON.stringify({ ...AGENT, startedAt: new Date().toISOString(), process: live }),
    );
    await symlink(elsewhere, join(dir, 'agent-7-4.json'));

    const { runs } = await readSandboxRuns({ clonePath, slots: 2 });

    expect(runs.map(({ role }) => role)).toEqual(['reviewer']);
  });

  it('gives the runs of every role, those for no ticket included', async () => {
    const live = await processIdentity();
    const none = { ticket: null, reviewer: null, sha: SHA, log: null } as const;
    const clonePath = await cloneWith([
      { run: AGENT, process: live },
      { run: REVIEW, process: live },
      { run: { ...AGENT, role: 'walk-stack' }, process: live },
      { run: { ...AGENT, role: 'walk-harness' }, process: live },
      { run: { ...none, role: 'store-fill' }, process: live },
      { run: { ...none, role: 'hooks-check' }, process: live },
    ]);

    const { runs } = await readSandboxRuns({ clonePath, slots: 2 });

    expect(runs.map(({ role }) => role).sort()).toEqual([
      'agent',
      'hooks-check',
      'reviewer',
      'store-fill',
      'walk-harness',
      'walk-stack',
    ]);
  });

  it('gives the latest run first', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    for (const [ticket, at] of [
      [1, '2026-12-18T09:00:00.000Z'],
      [2, '2026-12-18T11:00:00.000Z'],
      [3, '2026-12-18T10:00:00.000Z'],
    ] as const) {
      await new FileSandboxRuns(sandboxRunsDir(clonePath), { now: () => new Date(at) }).declare({
        ...AGENT,
        ticket,
      });
    }

    const { runs } = await readSandboxRuns({ clonePath, slots: 2 });

    expect(runs.map(({ ticket }) => ticket)).toEqual([2, 3, 1]);
  });

  it('counts the slots a live process holds, up to the cap, and none another left as it died', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    const locks = locksDir(clonePath);
    await mkdir(locks, { recursive: true });
    const holders: Record<string, string> = {
      [slotLock(0)]: await processIdentity(),
      [slotLock(1)]: await deadIdentity(),
      [slotLock(2)]: reusedIdentity(),
      [slotLock(3)]: await processIdentity(),
      // A ticket's lock is no slot.
      [ticketLock(4)]: await processIdentity(),
    };
    for (const [name, holder] of Object.entries(holders)) {
      await writeFile(join(locks, lockFileName(name)), holder);
    }

    expect((await readSandboxRuns({ clonePath, slots: 3 })).slotsInUse).toBe(1);
    expect((await readSandboxRuns({ clonePath, slots: 4 })).slotsInUse).toBe(2);
  });

  it('gives the tickets whose lock a live process holds, and none a dead one left nor a slot', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    const locks = locksDir(clonePath);
    await mkdir(locks, { recursive: true });
    const holders: Record<string, string> = {
      [ticketLock(12)]: await processIdentity(),
      [ticketLock(4)]: await processIdentity(),
      [ticketLock(5)]: await deadIdentity(),
      [ticketLock(6)]: reusedIdentity(),
      [slotLock(0)]: await processIdentity(),
    };
    for (const [name, holder] of Object.entries(holders)) {
      await writeFile(join(locks, lockFileName(name)), holder);
    }
    // Named like a ticket's lock, but no lock.ts name.
    await writeFile(join(locks, 'ticket-007.lock'), await processIdentity());

    expect((await readSandboxRuns({ clonePath, slots: 1 })).ticketsInWork).toEqual([4, 12]);
  });
});

describe('readSandboxRuns with the host cap (jhancarlosmj/conductor#51)', () => {
  const clone = () => mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
  const host = async (config: string | null, holders: Record<string, string> = {}) => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-host-'));
    if (config !== null) await writeFile(hostConfigFile(dir), config);
    await mkdir(hostLocksDir(dir), { recursive: true });
    for (const [name, holder] of Object.entries(holders)) {
      await writeFile(join(hostLocksDir(dir), lockFileName(name)), holder);
    }
    return dir;
  };

  it('counts the host slots a live process holds, up to the cap host.json sets', async () => {
    const hostDir = await host(JSON.stringify({ maxParallelTickets: 2 }), {
      [hostSlotLock(0)]: await processIdentity(),
      [hostSlotLock(1)]: await deadIdentity(),
      // Past the cap: no host slot.
      [hostSlotLock(2)]: await processIdentity(),
    });

    const read = await readSandboxRuns({ clonePath: await clone(), slots: 2, hostDir });

    expect(read.hostSlots).toEqual({ used: 1, cap: 2 });
  });

  it('gives no host slots without host.json, with no cap in it, or with no host folder', async () => {
    const clonePath = await clone();
    for (const hostDir of [await host(null), await host('{}')]) {
      expect((await readSandboxRuns({ clonePath, slots: 2, hostDir })).hostSlots).toBeNull();
    }
    expect((await readSandboxRuns({ clonePath, slots: 2 })).hostSlots).toBeNull();
  });

  it('gives no host slots, and does not fail, when host.json cannot be read', async () => {
    const hostDir = await host('{ not json');

    const read = await readSandboxRuns({ clonePath: await clone(), slots: 2, hostDir });

    expect(read.hostSlots).toBeNull();
  });
});

describe('readDeclaredLogs', () => {
  // The panel polls it every second (jhancarlosmj/conductor#35), so it asks no process
  // whether it lives: that costs a `ps` per declaration, and the Sweep removes a dead
  // tick's declarations as the next tick starts.
  it('gives the log each declaration names, of a live process or a dead one, and no other file (jhancarlosmj/conductor#35)', async () => {
    const clonePath = await cloneWith([
      { run: REVIEW, process: await processIdentity() },
      {
        run: { ...AGENT, log: '/clone/.sandcastle/logs/agent.log' },
        process: await deadIdentity(),
      },
      { run: { ...AGENT, ticket: 8 }, process: await processIdentity() },
    ]);
    const dir = sandboxRunsDir(clonePath);
    await writeFile(join(dir, `agent-9-0${WRITING_SUFFIX}`), JSON.stringify({ log: '/x.log' }));
    await writeFile(join(dir, 'agent-9-1.json'), 'not json');
    await mkdir(join(dir, 'agent-9-2.json'));

    expect(await readDeclaredLogs(clonePath)).toEqual([
      '/clone/.sandcastle/logs/agent.log',
      '/clone/.sandcastle/logs/review.log',
    ]);
  });

  it('gives none for a clone where no run was ever declared (jhancarlosmj/conductor#35)', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    expect(await readDeclaredLogs(clonePath)).toEqual([]);
  });
});

describe('sweepSandboxRuns', () => {
  it('removes the declarations of processes that died or whose pid another got, and none of a live one, of this tick or another', async () => {
    const other = (await identityOf(process.ppid)) ?? '';
    expect(other).toMatch(/^\d+@\S/);
    const clonePath = await cloneWith([
      { run: AGENT, process: await deadIdentity() },
      { run: { ...AGENT, ticket: 8 }, process: reusedIdentity() },
      { run: REVIEW, process: await processIdentity() },
      { run: { ...REVIEW, ticket: 6 }, process: other },
    ]);
    const before = await readdir(sandboxRunsDir(clonePath));

    await sweepSandboxRuns(clonePath);

    const kept = await readdir(sandboxRunsDir(clonePath));
    expect(kept.sort()).toEqual(before.filter((name) => /^reviewer-[56]-/.test(name)).sort());
    expect(kept).toHaveLength(2);
  });

  it('removes a declaration that names a role no run site has, though its process lives', async () => {
    const live = await processIdentity();
    const clonePath = await cloneWith([
      { run: REVIEW, process: live },
      { run: { ...AGENT, role: 'deployer' as SandboxRunStart['role'] }, process: live },
    ]);

    await sweepSandboxRuns(clonePath);

    const kept = await readdir(sandboxRunsDir(clonePath));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^reviewer-5-/);
  });

  it('removes a file holding no declaration, and one left half written once it is old', async () => {
    const clonePath = await cloneWith([]);
    const dir = sandboxRunsDir(clonePath);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'agent-7-1.json'), 'not json');
    const old = join(dir, `agent-7-2${WRITING_SUFFIX}`);
    await writeFile(old, '{"ticket":');
    const long = new Date(Date.now() - 10 * 60_000);
    await utimes(old, long, long);
    // Being written by a live tick, this very moment.
    const young = `agent-7-3${WRITING_SUFFIX}`;
    await writeFile(join(dir, young), '{"ticket":');

    await sweepSandboxRuns(clonePath);

    expect(await readdir(dir)).toEqual([young]);
  });

  it('judges a half-written declaration old by the clock it is given', async () => {
    const clonePath = await cloneWith([]);
    const dir = sandboxRunsDir(clonePath);
    await mkdir(dir, { recursive: true });
    const name = `agent-7-2${WRITING_SUFFIX}`;
    await writeFile(join(dir, name), '{"ticket":');

    await sweepSandboxRuns(clonePath, { now: () => new Date(Date.now() + WRITE_STALE_MS / 2) });
    expect(await readdir(dir)).toEqual([name]);

    await sweepSandboxRuns(clonePath, { now: () => new Date(Date.now() + 2 * WRITE_STALE_MS) });
    expect(await readdir(dir)).toEqual([]);
  });

  it('leaves a folder or a link named like a declaration, and sweeps the rest', async () => {
    const clonePath = await cloneWith([{ run: AGENT, process: await deadIdentity() }]);
    const dir = sandboxRunsDir(clonePath);
    await mkdir(join(dir, 'agent-7-3.json'));
    await symlink(join(clonePath, 'nowhere'), join(dir, 'agent-7-4.json'));
    const lines: string[] = [];

    await sweepSandboxRuns(clonePath, { log: (line) => lines.push(line) });

    expect((await readdir(dir)).sort()).toEqual(['agent-7-3.json', 'agent-7-4.json']);
    expect(lines).toEqual([]);
  });

  it("kills the stray processes of a dead run by its folder, and never a live run's (jhancarlosmj/conductor#66)", async () => {
    const live = testFolder('sandcastle-seatbelt-abc123-live');
    const clonePath = await cloneWith([
      { run: AGENT, process: await deadIdentity(), folder: FOLDER },
      { run: REVIEW, process: await processIdentity(), folder: live },
      { run: { ...AGENT, ticket: 9 }, process: await deadIdentity() },
    ]);
    const asked: (readonly string[])[] = [];
    const kills = new StrayKills();

    await sweepSandboxRuns(clonePath, {
      strays: {
        kill: async (folders) => {
          asked.push(folders);
          return new Map([[FOLDER, { killed: 2, left: 0 }]]);
        },
      },
      kills,
    });

    expect(asked).toEqual([[FOLDER]]);
    expect(kills.all()).toEqual([
      { ticket: 7, role: 'agent', reviewer: null, killed: 2, left: 0, deadTick: true },
    ]);
    expect(await readdir(sandboxRunsDir(clonePath))).toEqual([
      expect.stringMatching(/^reviewer-5-/),
    ]);
  });

  it("kills on the host the process a dead run left, and leaves a live run's alone", async () => {
    const folderOf = async () => {
      const folder = folderAt(
        await realpath(await mkdtemp(join(tmpdir(), 'sandcastle-seatbelt-'))),
      );
      await mkdir(join(folder, 'home'));
      return folder;
    };
    const [dead, live] = [await folderOf(), await folderOf()];
    // Node, since macOS shows ps no environment of its own binaries, such as sleep.
    const left = (folder: string) =>
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], {
        stdio: 'ignore',
        env: { ...process.env, HOME: join(folder, 'home') },
      });
    const [ofDead, ofLive] = [left(dead), left(live)];
    try {
      const clonePath = await cloneWith([
        { run: AGENT, process: await deadIdentity(), folder: dead },
        { run: REVIEW, process: await processIdentity(), folder: live },
      ]);
      const ended = new Promise((done) => ofDead.once('exit', done));
      const kills = new StrayKills();
      // Each is listed as its run's before the sweep, so none is missed for not having started yet.
      // A listing alone can take longer than waitFor's own second on a busy Mac.
      await vi.waitFor(
        async () => {
          const listed = await listHostProcesses();
          expect(listed.some((found) => found.pid === ofDead.pid && belongsTo(found, dead))).toBe(
            true,
          );
          expect(listed.some((found) => found.pid === ofLive.pid && belongsTo(found, live))).toBe(
            true,
          );
        },
        { timeout: 30_000 },
      );

      await sweepSandboxRuns(clonePath, { kills });

      await ended;
      expect(ofDead.signalCode).toBe('SIGKILL');
      expect(ofLive.exitCode === null && ofLive.signalCode === null).toBe(true);
      expect(kills.all()).toEqual([
        { ticket: 7, role: 'agent', reviewer: null, killed: 1, left: 0, deadTick: true },
      ]);
    } finally {
      for (const child of [ofDead, ofLive]) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }
  }, 60_000);

  it('kills nothing for a declaration whose folder is no sandbox folder of the host, and says so (jhancarlosmj/conductor#66)', async () => {
    const clonePath = await cloneWith([{ run: AGENT, process: await deadIdentity() }]);
    const dir = sandboxRunsDir(clonePath);
    const [name] = await readdir(dir);
    const path = join(dir, name ?? '');
    const broken = { ...JSON.parse(await readFile(path, 'utf8')), folder: '/Users/someone' };
    await writeFile(path, JSON.stringify(broken));
    const kills = new StrayKills();

    expect((await readSandboxRuns({ clonePath, slots: 1 })).runs).toEqual([]);
    await sweepSandboxRuns(clonePath, {
      strays: { kill: () => Promise.reject(new Error('listed the processes')) },
      kills,
    });

    expect(kills.all()).toEqual([
      {
        ticket: 7,
        role: 'agent',
        reviewer: null,
        killed: 0,
        left: 0,
        deadTick: true,
        refusedFolder: '/Users/someone',
      },
    ]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("reads a live run's declaration whose folder is no sandbox folder as one with none", async () => {
    const clonePath = await cloneWith([{ run: REVIEW, process: await processIdentity() }]);
    const dir = sandboxRunsDir(clonePath);
    const [name] = await readdir(dir);
    const path = join(dir, name ?? '');
    await writeFile(
      path,
      JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), folder: '/' }),
    );

    expect((await readSandboxRuns({ clonePath, slots: 1 })).runs).toEqual([
      expect.objectContaining({ role: 'reviewer', folder: null }),
    ]);
  });

  it("keeps a dead run's declaration while a process of it is still alive after the kill", async () => {
    const clonePath = await cloneWith([
      { run: AGENT, process: await deadIdentity(), folder: FOLDER },
    ]);
    const kills = new StrayKills();

    await sweepSandboxRuns(clonePath, {
      strays: { kill: async () => new Map([[FOLDER, { killed: 1, left: 1 }]]) },
      kills,
    });

    expect(await readdir(sandboxRunsDir(clonePath))).toEqual([expect.stringMatching(/^agent-7-/)]);
    expect(kills.all()).toEqual([
      { ticket: 7, role: 'agent', reviewer: null, killed: 1, left: 1, deadTick: true },
    ]);
  });

  it('lists no process when no dead run holds a folder', async () => {
    const clonePath = await cloneWith([{ run: AGENT, process: await deadIdentity() }]);

    await sweepSandboxRuns(clonePath, {
      strays: { kill: () => Promise.reject(new Error('listed the processes')) },
    });

    expect(await readdir(sandboxRunsDir(clonePath))).toEqual([]);
  });

  it("keeps a dead run's declaration whose processes could not be killed, for the next sweep", async () => {
    const clonePath = await cloneWith([
      { run: AGENT, process: await deadIdentity(), folder: FOLDER },
      { run: { ...AGENT, ticket: 9 }, process: await deadIdentity() },
    ]);
    const lines: string[] = [];

    await sweepSandboxRuns(clonePath, {
      strays: { kill: () => Promise.reject(new Error('no ps')) },
      log: (line) => lines.push(line),
    });

    expect(await readdir(sandboxRunsDir(clonePath))).toEqual([expect.stringMatching(/^agent-7-/)]);
    expect(lines).toEqual([expect.stringContaining('no ps')]);
  });

  it('sweeps a clone where no run was ever declared', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    await expect(sweepSandboxRuns(clonePath)).resolves.toBeUndefined();
  });

  it('never fails the tick: a sweep that cannot read the folder says so', async () => {
    const clonePath = await mkdtemp(join(tmpdir(), 'conductor-sandbox-runs-'));
    await mkdir(join(clonePath, '.sandcastle'));
    // A file where the folder should be: readdir fails with ENOTDIR.
    await writeFile(sandboxRunsDir(clonePath), '');
    const lines: string[] = [];

    await sweepSandboxRuns(clonePath, { log: (line) => lines.push(line) });

    expect(lines).toEqual([expect.stringContaining('sandbox runs left by an earlier tick')]);
  });
});
