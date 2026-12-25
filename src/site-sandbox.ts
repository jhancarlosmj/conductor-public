// The sandbox every run site starts: seatbelt() on the site's clone, with the
// variables, mounts and Mach services each run needs (CONTEXT.md, ADR 0006).
// What a role adds to it, its store and its paths of the host, the run site
// passes in as the role decided (site-roles.ts).
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { BindMountSandboxProvider, MountConfig, NoSandboxProvider } from '@ai-hero/sandcastle';
import { seatbelt } from '@ai-hero/sandcastle/sandboxes/seatbelt';
import type { ServiceVariables } from './agent-runner.ts';
import { LOCKS_VARIABLE, STORE_VARIABLE, type SandboxStore } from './pnpm-store.ts';

/** A sandbox that works on the clone's own checkout: seatbelt(), or noSandbox() in tests. */
export type SandboxProvider = BindMountSandboxProvider | NoSandboxProvider;

export const BROWSERS_VARIABLE = 'PLAYWRIGHT_BROWSERS_PATH';

/**
 * Set to "1" in every sandbox, so a project's checks can leave out the tests
 * that need the host, such as those that call ps, which seatbelt() refuses.
 * The pull request checks still run every test before a merge.
 */
export const SANDBOX_VARIABLE = 'CONDUCTOR_SANDBOX';

/**
 * Where Playwright keeps its browsers on the host. "0" is Playwright's own
 * setting for browsers inside the project's node_modules.
 */
export const browsersPath = (env: NodeJS.ProcessEnv = process.env): string =>
  env[BROWSERS_VARIABLE] || join(env['HOME'] || homedir(), 'Library', 'Caches', 'ms-playwright');

export interface SiteSandboxOptions {
  /** The run's own pnpm store, writable, when it has one (jhancarlosmj/conductor#5). */
  readonly store?: SandboxStore;
  /** The paths of the clone's git dir no sandbox may write (sandbox-git.ts). */
  readonly gitPaths?: readonly MountConfig[];
  /** Other paths of the host the sandbox gets, read-only or not. */
  readonly mounts?: readonly MountConfig[];
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * The sandbox every run gets: seatbelt(), whose only variables from the
 * Conductor are the URLs of the run's services, where Playwright's browsers
 * are, its pnpm store and pnpm's lock folder, and CONDUCTOR_SANDBOX. Headless
 * Chromium needs its own Mach services and the host's browsers, read-only,
 * since the sandbox's home is empty.
 */
export const siteSandbox = (
  variables: ServiceVariables,
  { store, gitPaths = [], mounts = [], env = process.env }: SiteSandboxOptions = {},
) => {
  const browsers = browsersPath(env);
  return seatbelt({
    env: {
      ...variables,
      [BROWSERS_VARIABLE]: browsers,
      [SANDBOX_VARIABLE]: '1',
      ...(store ? { [STORE_VARIABLE]: store.path, [LOCKS_VARIABLE]: store.locks } : {}),
    },
    mounts: [
      ...(browsers === '0' ? [] : [{ hostPath: browsers, sandboxPath: browsers, readonly: true }]),
      ...(store
        ? [
            { hostPath: store.path, sandboxPath: store.path },
            { hostPath: store.locks, sandboxPath: store.locks },
          ]
        : []),
      ...gitPaths,
      ...mounts,
    ],
    machServices: {
      register: ['org.chromium.*'],
      lookup: ['org.chromium.Chromium.MachPortRendezvousServer.*'],
    },
  });
};
