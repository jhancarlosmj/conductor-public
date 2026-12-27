// What the sandbox of every run is made of (site-sandbox.ts). seatbelt() is
// replaced, so a test sees what the site hands it without starting a sandbox.
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { seatbelt } from '@ai-hero/sandcastle/sandboxes/seatbelt';
import { describe, expect, it, vi } from 'vitest';
import { hostTempDir } from './stray-processes.ts';
import {
  BROWSERS_VARIABLE,
  isReservedVariable,
  LOCKS_VARIABLE,
  SANDBOX_OWN_VARIABLES,
  SANDBOX_VARIABLE,
  STORE_VARIABLE,
} from './sandbox-variables.ts';
import {
  firstOnPath,
  onSandboxFolder,
  pathLine,
  PROFILE_FILES,
  profileOf,
  siteSandbox,
  type SandboxProvider,
} from './site-sandbox.ts';
import { testFolder } from '../test/sandbox-folder.ts';

vi.mock('@ai-hero/sandcastle/sandboxes/seatbelt', () => ({ seatbelt: vi.fn(() => ({})) }));

describe('siteSandbox', () => {
  /** What seatbelt() is handed for a sandbox given every option, with a store. */
  const everything = () => {
    vi.mocked(seatbelt).mockClear();
    siteSandbox(
      { TEST_POSTGRES_URL: 'postgres://127.0.0.1:1/db' },
      {
        store: { path: '/runs/1/store', locks: '/runs/1/locks' },
        gitPaths: [
          { hostPath: '/clone/.git/logs', sandboxPath: '/clone/.git/logs', readonly: true },
        ],
        mounts: [{ hostPath: '/walk', sandboxPath: '/walk', readonly: true }],
        env: { HOME: '/h' },
      },
    );
    return vi.mocked(seatbelt).mock.calls[0]?.[0] ?? {};
  };

  it('hands seatbelt() the same variables, mounts and Mach services as before (jhancarlosmj/conductor#83)', () => {
    const browsers = '/h/Library/Caches/ms-playwright';
    expect(everything()).toEqual({
      env: {
        TEST_POSTGRES_URL: 'postgres://127.0.0.1:1/db',
        PLAYWRIGHT_BROWSERS_PATH: browsers,
        CONDUCTOR_SANDBOX: '1',
        PNPM_CONFIG_STORE_DIR: '/runs/1/store',
        XDG_RUNTIME_DIR: '/runs/1/locks',
      },
      mounts: [
        { hostPath: browsers, sandboxPath: browsers, readonly: true },
        { hostPath: '/runs/1/store', sandboxPath: '/runs/1/store' },
        { hostPath: '/runs/1/locks', sandboxPath: '/runs/1/locks' },
        { hostPath: '/clone/.git/logs', sandboxPath: '/clone/.git/logs', readonly: true },
        { hostPath: '/walk', sandboxPath: '/walk', readonly: true },
      ],
      machServices: {
        register: ['org.chromium.*'],
        lookup: ['org.chromium.Chromium.MachPortRendezvousServer.*'],
      },
    });
  });

  it('sets no variable of its own that a service could replace', () => {
    const own = Object.keys(everything().env ?? {}).filter((name) => name !== 'TEST_POSTGRES_URL');

    expect(own.filter((name) => !isReservedVariable(name))).toEqual([]);
    expect([...own].sort()).toEqual([...SANDBOX_OWN_VARIABLES].sort());
  });

  const options = (variables = {}, env: NodeJS.ProcessEnv = {}) => {
    vi.mocked(seatbelt).mockClear();
    siteSandbox(variables, { env });
    return vi.mocked(seatbelt).mock.calls[0]?.[0] ?? {};
  };

  it("gives the sandbox Chromium's Mach services and nothing wider", () => {
    expect(options().machServices).toEqual({
      register: ['org.chromium.*'],
      lookup: ['org.chromium.Chromium.MachPortRendezvousServer.*'],
    });
  });

  it("mounts Playwright's browsers read-only and points Playwright at them", () => {
    const browsers = '/Users/someone/Library/Caches/ms-playwright';
    expect(options({}, { HOME: '/Users/someone' })).toMatchObject({
      mounts: [{ hostPath: browsers, sandboxPath: browsers, readonly: true }],
      env: { [BROWSERS_VARIABLE]: browsers },
    });
  });

  it("follows the host's own PLAYWRIGHT_BROWSERS_PATH", () => {
    expect(options({}, { HOME: '/h', [BROWSERS_VARIABLE]: '/opt/browsers' })).toMatchObject({
      mounts: [{ hostPath: '/opt/browsers', readonly: true }],
      env: { [BROWSERS_VARIABLE]: '/opt/browsers' },
    });
  });

  it('mounts nothing when Playwright keeps its browsers in node_modules', () => {
    expect(options({}, { HOME: '/h', [BROWSERS_VARIABLE]: '0' })).toMatchObject({
      mounts: [],
      env: { [BROWSERS_VARIABLE]: '0' },
    });
  });

  it('tells every sandbox that it is one, so the checks can leave out what needs the host', () => {
    expect(options({ TEST_POSTGRES_URL: 'postgres://x' })).toMatchObject({
      env: { [SANDBOX_VARIABLE]: '1', TEST_POSTGRES_URL: 'postgres://x' },
    });
  });

  it('mounts the paths of the shared git dir it is given read-only, after the rest', () => {
    vi.mocked(seatbelt).mockClear();
    const logs = { hostPath: '/clone/.git/logs', sandboxPath: '/clone/.git/logs', readonly: true };
    siteSandbox({}, { gitPaths: [logs], env: { HOME: '/h', [BROWSERS_VARIABLE]: '0' } });

    expect(vi.mocked(seatbelt).mock.calls[0]?.[0]?.mounts).toEqual([logs]);
  });

  it("mounts the run's pnpm store and its own lock folder writable, and points pnpm at both", () => {
    vi.mocked(seatbelt).mockClear();
    const store = {
      path: '/clone/.sandcastle/pnpm/runs/1-ab/store',
      locks: '/clone/.sandcastle/pnpm/runs/1-ab/locks',
    };
    siteSandbox({}, { store, env: { HOME: '/h', [BROWSERS_VARIABLE]: '0' } });

    expect(vi.mocked(seatbelt).mock.calls[0]?.[0]).toMatchObject({
      mounts: [
        { hostPath: store.path, sandboxPath: store.path },
        { hostPath: store.locks, sandboxPath: store.locks },
      ],
      env: { [STORE_VARIABLE]: store.path, [LOCKS_VARIABLE]: store.locks },
    });
  });

  it('gives no store to a sandbox without one', () => {
    expect(options({}, { HOME: '/h', [BROWSERS_VARIABLE]: '0' })).toMatchObject({ mounts: [] });
    expect(options().env).not.toHaveProperty(STORE_VARIABLE);
    expect(options().env).not.toHaveProperty(LOCKS_VARIABLE);
  });

  it("mounts the run's toolchain copy writable, after its store, and sets no variable for it (jhancarlosmj/conductor#82)", () => {
    vi.mocked(seatbelt).mockClear();
    const store = { path: '/runs/1/store', locks: '/runs/1/locks' };
    const toolchains = { folder: '/clone/.sandcastle/toolchains/runs/1-ab', path: ['/t/0/x/bin'] };
    const logs = { hostPath: '/clone/.git/logs', sandboxPath: '/clone/.git/logs', readonly: true };
    siteSandbox(
      {},
      { store, toolchains, gitPaths: [logs], env: { HOME: '/h', [BROWSERS_VARIABLE]: '0' } },
    );
    const given = vi.mocked(seatbelt).mock.calls[0]?.[0] ?? {};

    expect(given.mounts).toEqual([
      { hostPath: store.path, sandboxPath: store.path },
      { hostPath: store.locks, sandboxPath: store.locks },
      { hostPath: toolchains.folder, sandboxPath: toolchains.folder },
      logs,
    ]);
    expect(Object.keys(given.env ?? {}).sort()).toEqual(
      [BROWSERS_VARIABLE, SANDBOX_VARIABLE, STORE_VARIABLE, LOCKS_VARIABLE].sort(),
    );
  });

  it('mounts no toolchain for a run without one, as before', () => {
    expect(options({}, { HOME: '/h', [BROWSERS_VARIABLE]: '0' })).toMatchObject({ mounts: [] });
  });

  it("passes the run's service variables beside the browsers", () => {
    expect(options({ TEST_POSTGRES_URL: 'postgres://127.0.0.1:1/db' }, { HOME: '/h' }).env).toEqual(
      {
        TEST_POSTGRES_URL: 'postgres://127.0.0.1:1/db',
        [BROWSERS_VARIABLE]: '/h/Library/Caches/ms-playwright',
        [SANDBOX_VARIABLE]: '1',
      },
    );
  });
});

describe('onSandboxFolder', () => {
  const FOLDER = testFolder();

  /** A provider whose create makes a sandbox with `home`, writing down what happens. */
  const providerWith = (events: string[], home: string | undefined) =>
    ({
      name: 'fake',
      create: async () => {
        events.push('created');
        return {
          ...(home === undefined ? {} : { sandboxHomedir: home }),
          close: async () => void events.push('closed'),
        };
      },
    }) as unknown as SandboxProvider;

  const create = (provider: SandboxProvider) =>
    (provider as unknown as { create(options: object): Promise<unknown> }).create({});

  it('gives the folder of the sandbox it makes before handing the sandbox on', async () => {
    const events: string[] = [];
    const provider = providerWith(events, `${FOLDER}/home`);
    onSandboxFolder(provider, async (folder) => void events.push(`found ${folder}`));

    await create(provider);
    events.push('handed on');

    expect(events).toEqual(['created', `found ${FOLDER}`, 'handed on']);
  });

  it('closes the sandbox and fails its start when the folder cannot be recorded (ADR 0020)', async () => {
    const events: string[] = [];
    const provider = providerWith(events, `${FOLDER}/home`);
    onSandboxFolder(provider, () => Promise.reject(new Error('disk full')));

    await expect(create(provider)).rejects.toThrow('disk full');

    expect(events).toEqual(['created', 'closed']);
  });

  it('gives no folder for a home that is none of its own, nor for a sandbox without a home', async () => {
    for (const home of ['/Users/someone', undefined]) {
      const events: string[] = [];
      const provider = providerWith(events, home);
      onSandboxFolder(provider, async () => void events.push('found'));

      await create(provider);

      expect(events).toEqual(['created']);
    }
  });

  it('leaves a provider with no create of its own as it is', () => {
    const provider = { name: 'none' } as unknown as SandboxProvider;
    onSandboxFolder(provider, async () => undefined);

    expect(provider).toEqual({ name: 'none' });
  });
});

describe('firstOnPath (jhancarlosmj/conductor#82)', () => {
  const run = promisify(execFile);

  /**
   * A sandbox folder of its own in the host's temporary folder, with its
   * empty home, a toolchain copy whose flutter writes inside its own
   * installation, as Flutter does, and a host's flutter in a folder of its
   * own, first on the PATH the sandbox gets, as Sandcastle puts the host's.
   */
  const made = async () => {
    const folder = await mkdtemp(join(hostTempDir(), 'sandcastle-seatbelt-'));
    const home = join(folder, 'home');
    await mkdir(home);
    const flutter = (name: string) =>
      [
        '#!/bin/sh',
        'here=$(dirname "$0")',
        'mkdir -p "$here/cache" && echo stamp > "$here/cache/engine.stamp" || exit 1',
        `echo "Flutter ${name}"`,
        '',
      ].join('\n');
    const copyBin = join(folder, 'copy', '0', 'flutter', 'bin');
    const hostBin = join(folder, 'host', 'bin');
    for (const [bin, name] of [
      [copyBin, 'copy'],
      [hostBin, 'host'],
    ] as const) {
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, 'flutter'), flutter(name));
      await chmod(join(bin, 'flutter'), 0o755);
    }
    const events: string[] = [];
    const provider = {
      name: 'fake',
      create: async () => ({
        sandboxHomedir: home,
        exec: async (command: string) => {
          events.push(command);
          return run('/bin/sh', ['-c', command], {
            env: { HOME: home, PATH: `${hostBin}:/usr/bin:/bin:/usr/sbin:/sbin` },
          }).then(
            ({ stdout }) => ({ exitCode: 0, stdout: stdout.trim() }),
            (error: { code?: number; stdout?: string }) => ({
              exitCode: error.code ?? 1,
              stdout: error.stdout?.trim() ?? '',
            }),
          );
        },
        close: async () => void events.push('closed'),
      }),
    } as unknown as SandboxProvider;
    return { folder, home, copyBin, hostBin, provider, events };
  };

  type Exec = (command: string) => Promise<{ exitCode: number; stdout: string }>;
  const create = async (provider: SandboxProvider) =>
    (await (provider as unknown as { create(options: object): Promise<{ exec: Exec }> }).create(
      {},
    )) as { exec: Exec };

  it("writes the three profile files of a login shell into the sandbox's home before it hands the sandbox on", async () => {
    const { folder, home, copyBin, provider, events } = await made();
    try {
      firstOnPath(provider, [copyBin, '/second/bin']);
      await create(provider);

      expect(events).toEqual([]);
      expect((await readdir(home)).sort()).toEqual([...PROFILE_FILES].sort());
      for (const name of PROFILE_FILES) {
        expect(await readFile(join(home, name), 'utf8')).toBe(profileOf([copyBin, '/second/bin']));
      }
      expect(profileOf([copyBin])).toContain(`\n${pathLine([copyBin])}\n`);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('runs every command with the copy first on the PATH, so its flutter runs and writes in the copy', async () => {
    const { folder, copyBin, hostBin, provider } = await made();
    try {
      firstOnPath(provider, [copyBin]);
      const sandbox = await create(provider);

      expect(await sandbox.exec('flutter --version')).toEqual({
        exitCode: 0,
        stdout: 'Flutter copy',
      });
      expect((await sandbox.exec('command -v flutter')).stdout).toBe(join(copyBin, 'flutter'));
      expect(await readFile(join(copyBin, 'cache', 'engine.stamp'), 'utf8')).toBe('stamp\n');
      await expect(readdir(join(hostBin, 'cache'))).rejects.toThrow();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it.each(['zsh', 'bash', 'sh'])(
    'puts the copy first in %s -lc too, after the system profile put its own folders first',
    async (shell) => {
      const { folder, copyBin, provider } = await made();
      try {
        firstOnPath(provider, [copyBin]);
        const sandbox = await create(provider);

        expect(await sandbox.exec(`${shell} -lc 'flutter --version'`)).toEqual({
          exitCode: 0,
          stdout: 'Flutter copy',
        });
        expect((await sandbox.exec(`${shell} -lc 'command -v flutter'`)).stdout).toBe(
          join(copyBin, 'flutter'),
        );
        expect((await sandbox.exec(`${shell} -lc 'printf %s "\${PATH%%:*}"'`)).stdout).toBe(
          copyBin,
        );
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  );

  it('quotes a folder with spaces and quotes as one word', async () => {
    const { folder, provider } = await made();
    try {
      const odd = join(folder, "it's a folder", 'bin');
      firstOnPath(provider, [odd]);
      const sandbox = await create(provider);

      expect((await sandbox.exec('printf %s "${PATH%%:*}"')).stdout).toBe(odd);
      expect((await sandbox.exec(`sh -lc 'printf %s "\${PATH%%:*}"'`)).stdout).toBe(odd);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("refuses a home that is no sandbox folder of its own, as the host's, writes nothing in it and closes the sandbox", async () => {
    const { folder, copyBin, events } = await made();
    const hostHome = await mkdtemp(join(hostTempDir(), 'conductor-host-home-'));
    try {
      const provider = {
        name: 'fake',
        create: async () => ({
          sandboxHomedir: hostHome,
          exec: async () => ({ exitCode: 0 }),
          close: async () => void events.push('closed'),
        }),
      } as unknown as SandboxProvider;
      firstOnPath(provider, [copyBin]);

      await expect(create(provider)).rejects.toThrow("no home of the sandbox's own");

      expect(await readdir(hostHome)).toEqual([]);
      expect(events).toEqual(['closed']);
    } finally {
      await rm(folder, { recursive: true, force: true });
      await rm(hostHome, { recursive: true, force: true });
    }
  });

  it('follows no link a home already holds, and closes the sandbox', async () => {
    const { folder, home, copyBin, provider, events } = await made();
    try {
      const elsewhere = join(folder, 'elsewhere');
      await symlink(elsewhere, join(home, '.zprofile'));
      firstOnPath(provider, [copyBin]);

      await expect(create(provider)).rejects.toThrow();

      await expect(readFile(elsewhere)).rejects.toThrow();
      expect(events).toEqual(['closed']);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
