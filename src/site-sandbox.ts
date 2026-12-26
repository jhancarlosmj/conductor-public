// The sandbox every run site starts: seatbelt() on the site's clone, with the
// variables, mounts and Mach services each run needs (CONTEXT.md, ADR 0006).
// What a role adds to it, its store and its paths of the host, the run site
// passes in as the role decided (site-roles.ts), and what to do once the
// sandbox's own folder exists, before anything runs in it (ADR 0020).
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { BindMountSandboxProvider, MountConfig, NoSandboxProvider } from '@ai-hero/sandcastle';
import { seatbelt } from '@ai-hero/sandcastle/sandboxes/seatbelt';
import type { ServiceVariables } from './agent-runner.ts';
import type { SandboxStore } from './pnpm-store.ts';
import {
  BROWSERS_VARIABLE,
  LOCKS_VARIABLE,
  SANDBOX_VARIABLE,
  STORE_VARIABLE,
} from './sandbox-variables.ts';
import { sandboxFolderOfHome, type SandboxFolder } from './stray-processes.ts';

/** A sandbox that works on the clone's own checkout: seatbelt(), or noSandbox() in tests. */
export type SandboxProvider = BindMountSandboxProvider | NoSandboxProvider;

/** What a provider's sandbox is, as far as the host reads it: its home, and its close. */
interface MadeSandbox {
  readonly sandboxHomedir?: string;
  close?(): Promise<unknown>;
}

/**
 * Has `provider` give `found` the folder of the sandbox it makes, its home's
 * folder as seatbelt() makes them, before it hands the sandbox to Sandcastle,
 * which runs nothing in it until then. A provider with no `create` of its own,
 * and a home that is no sandbox folder, as the host's under noSandbox(), give none.
 * A sandbox whose folder could not be recorded is closed, and its start fails.
 */
export const onSandboxFolder = (
  provider: SandboxProvider,
  found: (folder: SandboxFolder) => Promise<void>,
): void => {
  const maker = provider as { create?: (options: unknown) => Promise<MadeSandbox> };
  const create = maker.create;
  if (typeof create !== 'function') return;
  maker.create = async (options) => {
    const made = await create.call(provider, options);
    const folder =
      made.sandboxHomedir === undefined ? null : sandboxFolderOfHome(made.sandboxHomedir);
    if (folder === null) return made;
    try {
      await found(folder);
    } catch (error) {
      await made.close?.().catch(() => undefined);
      throw error;
    }
    return made;
  };
};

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
