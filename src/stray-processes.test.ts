// The stray processes of a sandbox run (ADR 0020, jhancarlosmj/conductor#66):
// which processes of the host belong to a run's sandbox folder, and their
// kill. Every process killed here is one this test started.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  belongsTo,
  environmentOf,
  hostStrayKiller,
  killStrayProcesses,
  listHostProcesses,
  sandboxFolder,
  sandboxFolderOfHome,
  strayLine,
  type HostProcess,
} from './stray-processes.ts';
import { folderAt, testFolder } from '../test/sandbox-folder.ts';

const FOLDER = testFolder();

const proc = (fields: Partial<HostProcess>): HostProcess => ({
  pid: 100,
  args: 'sleep 30',
  env: 'HOME=/Users/someone TMPDIR=/var/folders/x/T/',
  cwd: '/Users/someone',
  ...fields,
});

describe('belongsTo', () => {
  it('takes a process whose HOME or TMPDIR lies in the folder', () => {
    expect(belongsTo(proc({ env: `PATH=/usr/bin HOME=${FOLDER}/home` }), FOLDER)).toBe(true);
    expect(belongsTo(proc({ env: `TMPDIR=${FOLDER}/tmp USER=x` }), FOLDER)).toBe(true);
  });

  it('takes a process whose arguments name the folder', () => {
    expect(belongsTo(proc({ args: `zsh -c source ${FOLDER}/home/x.sh` }), FOLDER)).toBe(true);
    expect(belongsTo(proc({ args: `ls ${FOLDER}` }), FOLDER)).toBe(true);
  });

  it('takes a process whose working directory is inside the folder', () => {
    expect(belongsTo(proc({ cwd: `${FOLDER}/tmp/work` }), FOLDER)).toBe(true);
    expect(belongsTo(proc({ cwd: FOLDER }), FOLDER)).toBe(true);
  });

  it("leaves a process of the host, and one of another run's folder that shares the start of its name", () => {
    expect(belongsTo(proc({}), FOLDER)).toBe(false);
    const other = `${FOLDER}9`;
    expect(
      belongsTo(proc({ args: `ls ${other}`, env: `HOME=${other}/home`, cwd: other }), FOLDER),
    ).toBe(false);
  });

  it('reads HOME and TMPDIR only from the environment, not from a variable named like them', () => {
    expect(belongsTo(proc({ env: `MYHOME=${FOLDER}/home` }), FOLDER)).toBe(false);
  });
});

describe('sandboxFolder (jhancarlosmj/conductor#66)', () => {
  const temp = '/private/var/folders/x/T';

  it('takes a folder named as seatbelt() names one, right in the temporary folder of the host', () => {
    expect(sandboxFolder(`${temp}/sandcastle-seatbelt-abc123`, temp)).toBe(
      `${temp}/sandcastle-seatbelt-abc123`,
    );
    expect(sandboxFolder(FOLDER)).toBe(FOLDER);
  });

  it('refuses any other path, so no broken declaration can name the host for a kill', () => {
    for (const path of [
      '/Users/someone',
      '/',
      `${temp}`,
      `${temp}/other-abc123`,
      `${temp}/sandcastle-seatbelt-`,
      `${temp}/deeper/sandcastle-seatbelt-abc123`,
      `${temp}/sandcastle-seatbelt-abc123/`,
      `${temp}/sandcastle-seatbelt-abc123/home`,
      `${temp}/../T/sandcastle-seatbelt-abc123`,
      `/tmp/sandcastle-seatbelt-abc123`,
      'sandcastle-seatbelt-abc123',
      '',
    ]) {
      expect(sandboxFolder(path, temp), path).toBeNull();
    }
  });
});

describe('environmentOf', () => {
  it('gives what ps -E adds after the arguments', () => {
    expect(environmentOf('sleep 30', 'sleep 30 HOME=/x TMPDIR=/y')).toBe('HOME=/x TMPDIR=/y');
    expect(environmentOf('sleep 30', 'sleep 30')).toBe('');
  });

  it('gives none when the line with the environment does not start with the arguments, so no argument counts as the environment', () => {
    expect(environmentOf(`zsh -c HOME=${FOLDER}/home`, `zsh -c exec HOME=${FOLDER}/home`)).toBe('');
    expect(environmentOf('sleep 3', 'sleep 30 HOME=/x')).toBe('');
    expect(environmentOf('sleep 30', '')).toBe('');
  });
});

describe('sandboxFolderOfHome', () => {
  it("gives the run's own sandbox folder for the home seatbelt() makes in it", () => {
    expect(sandboxFolderOfHome(`${FOLDER}/home`)).toBe(FOLDER);
    expect(sandboxFolderOfHome(`${FOLDER}/home/`)).toBe(FOLDER);
  });

  it('gives none for any other home, such as the host’s under noSandbox()', () => {
    expect(sandboxFolderOfHome('/Users/someone')).toBeNull();
    expect(sandboxFolderOfHome('/home/agent')).toBeNull();
    expect(sandboxFolderOfHome('')).toBeNull();
    expect(sandboxFolderOfHome('relative/sandcastle-seatbelt-x/home')).toBeNull();
  });
});

describe('killStrayProcesses', () => {
  it('kills each process of each folder, lists once a round, and counts each process once', async () => {
    const other = testFolder('sandcastle-seatbelt-def456');
    let alive: HostProcess[] = [
      proc({ pid: 1, env: `HOME=${FOLDER}/home` }),
      proc({ pid: 2, cwd: `${other}/tmp` }),
      proc({ pid: 3 }),
    ];
    let listings = 0;
    const killed: number[] = [];
    const counts = await killStrayProcesses([FOLDER, other], {
      list: async () => {
        listings++;
        return alive;
      },
      kill: (pid) => {
        killed.push(pid);
        alive = alive.filter((found) => found.pid !== pid);
      },
      pollMs: 1,
    });
    expect(killed.sort()).toEqual([1, 2]);
    expect(Object.fromEntries(counts)).toEqual({
      [FOLDER]: { killed: 1, left: 0 },
      [other]: { killed: 1, left: 0 },
    });
    expect(listings).toBe(2);
  });

  it('kills one started since the last round, and gives up on one that will not end', async () => {
    let round = 0;
    const lines: string[] = [];
    const counts = await killStrayProcesses([FOLDER], {
      list: async () => {
        round++;
        return round === 1
          ? [proc({ pid: 1, env: `HOME=${FOLDER}/home` })]
          : [proc({ pid: 2, env: `HOME=${FOLDER}/home` })];
      },
      kill: () => undefined,
      pollMs: 1,
      waitMs: 20,
      log: (line) => lines.push(line),
    });
    expect(counts.get(FOLDER)).toEqual({ killed: 2, left: 1 });
    expect(lines).toEqual([expect.stringContaining('1 stray process of')]);
  });

  it('kills what it finds even when one listing takes longer than its wait, as on a busy host', async () => {
    let alive: HostProcess[] = [proc({ pid: 1, env: `HOME=${FOLDER}/home` })];
    const lines: string[] = [];
    const counts = await killStrayProcesses([FOLDER], {
      list: async () => {
        await new Promise((done) => setTimeout(done, 30));
        return alive;
      },
      kill: (pid) => {
        alive = alive.filter((found) => found.pid !== pid);
      },
      pollMs: 1,
      waitMs: 10,
      log: (line) => lines.push(line),
    });
    expect(counts.get(FOLDER)).toEqual({ killed: 1, left: 0 });
    expect(lines).toEqual([]);
  });

  it('kills each one it finds at least once before it counts it as left, however slow the listing', async () => {
    const killed: number[] = [];
    const counts = await killStrayProcesses([FOLDER], {
      list: async () => {
        await new Promise((done) => setTimeout(done, 30));
        return [proc({ pid: 1, env: `HOME=${FOLDER}/home` })];
      },
      kill: (pid) => killed.push(pid),
      pollMs: 1,
      waitMs: 10,
      log: () => undefined,
    });
    expect(killed).toContain(1);
    expect(counts.get(FOLDER)).toEqual({ killed: 1, left: 1 });
  });

  it('lists nothing when it is given no folder', async () => {
    const counts = await killStrayProcesses([], {
      list: () => Promise.reject(new Error('listed')),
    });
    expect(counts.size).toBe(0);
  });

  it('never kills its own process', async () => {
    const killed: number[] = [];
    await killStrayProcesses([FOLDER], {
      list: async () => [proc({ pid: process.pid, args: `node ${FOLDER}` })],
      kill: (pid) => killed.push(pid),
      pollMs: 1,
      waitMs: 5,
    });
    expect(killed).toEqual([]);
  });
});

describe('the stray processes on the host', () => {
  const started: ChildProcess[] = [];
  afterEach(() => {
    for (const child of started.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  /** A process this test starts, which outlives the test unless it is killed. */
  const start = (command: string, args: string[], options: Parameters<typeof spawn>[2] = {}) => {
    const child = spawn(command, args, { stdio: 'ignore', ...options });
    started.push(child);
    return child;
  };

  const ended = (child: ChildProcess) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((done) => child.once('exit', () => done()));

  it('kills one with its HOME there, one that only names the folder and one that only works in it, and leaves a process of the host', async () => {
    const folder = folderAt(await realpath(await mkdtemp(join(tmpdir(), 'sandcastle-seatbelt-'))));
    await mkdir(join(folder, 'home'));
    await mkdir(join(folder, 'work'));
    // macOS shows ps no environment of its own binaries, such as sleep: Node's it shows.
    const withHome = start(process.execPath, ['-e', 'setTimeout(() => {}, 61_000)'], {
      env: { ...process.env, HOME: join(folder, 'home') },
    });
    // Node waits itself, so no child of its own is left once it is killed.
    const naming = start(process.execPath, ['-e', 'setTimeout(() => {}, 62_000)', folder]);
    const working = start('sleep', ['63'], { cwd: join(folder, 'work') });
    const host = start('sleep', ['64']);
    // Each is listed as the run's before the kill, so none is missed for not having started yet.
    // A listing alone can take longer than waitFor's own second on a busy Mac.
    await vi.waitFor(
      async () => {
        const listed = await listHostProcesses();
        for (const child of [withHome, naming, working]) {
          expect(listed.some((found) => found.pid === child.pid && belongsTo(found, folder))).toBe(
            true,
          );
        }
      },
      { timeout: 30_000 },
    );

    const counts = await hostStrayKiller.kill([folder]);

    await Promise.all([ended(withHome), ended(naming), ended(working)]);
    expect(withHome.signalCode).toBe('SIGKILL');
    expect(naming.signalCode).toBe('SIGKILL');
    expect(working.signalCode).toBe('SIGKILL');
    expect(host.exitCode === null && host.signalCode === null).toBe(true);
    expect(counts.get(folder)).toEqual({ killed: 3, left: 0 });
  }, 60_000);
});

describe('strayLine', () => {
  it('says a dead run whose declaration names no sandbox folder of the host had nothing killed', () => {
    expect(
      strayLine({
        ticket: 7,
        role: 'agent',
        reviewer: null,
        killed: 0,
        left: 0,
        deadTick: true,
        refusedFolder: '/Users/someone',
      }),
    ).toBe(
      '#7 agent run of a tick that died: no process killed, its declaration names "/Users/someone", no sandbox folder of this host',
    );
  });

  it('says how many it killed did not end, so a person sees what is still alive', () => {
    expect(
      strayLine({ ticket: 7, role: 'agent', reviewer: null, killed: 2, left: 1, deadTick: true }),
    ).toBe(
      '#7 agent run of a tick that died: killed 2 stray processes it left, 1 still alive after the kill',
    );
  });

  it("names the run and how many it killed, and whether a dead tick's", () => {
    expect(
      strayLine({ ticket: 7, role: 'agent', reviewer: null, killed: 2, left: 0, deadTick: false }),
    ).toBe('#7 agent run: killed 2 stray processes it left');
    expect(
      strayLine({
        ticket: 7,
        role: 'reviewer',
        reviewer: 'release',
        killed: 1,
        left: 0,
        deadTick: true,
      }),
    ).toBe('#7 reviewer release run of a tick that died: killed 1 stray process it left');
    expect(
      strayLine({
        ticket: null,
        role: 'store-fill',
        reviewer: null,
        killed: 3,
        left: 0,
        deadTick: false,
      }),
    ).toBe('store-fill run: killed 3 stray processes it left');
  });
});
