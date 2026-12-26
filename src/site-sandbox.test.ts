// What the sandbox of every run is made of (site-sandbox.ts). seatbelt() is
// replaced, so a test sees what the site hands it without starting a sandbox.
import { seatbelt } from '@ai-hero/sandcastle/sandboxes/seatbelt';
import { describe, expect, it, vi } from 'vitest';
import {
  BROWSERS_VARIABLE,
  isReservedVariable,
  LOCKS_VARIABLE,
  SANDBOX_OWN_VARIABLES,
  SANDBOX_VARIABLE,
  STORE_VARIABLE,
} from './sandbox-variables.ts';
import { onSandboxFolder, siteSandbox, type SandboxProvider } from './site-sandbox.ts';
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
