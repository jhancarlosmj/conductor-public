// What the sandbox of every run is made of (site-sandbox.ts). seatbelt() is
// replaced, so a test sees what the site hands it without starting a sandbox.
import { seatbelt } from '@ai-hero/sandcastle/sandboxes/seatbelt';
import { describe, expect, it, vi } from 'vitest';
import { LOCKS_VARIABLE, STORE_VARIABLE } from './pnpm-store.ts';
import { BROWSERS_VARIABLE, SANDBOX_VARIABLE, siteSandbox } from './site-sandbox.ts';

vi.mock('@ai-hero/sandcastle/sandboxes/seatbelt', () => ({ seatbelt: vi.fn(() => ({})) }));

describe('siteSandbox', () => {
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
