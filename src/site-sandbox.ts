// The sandbox every run site starts: seatbelt() on the site's clone, with the
// variables, mounts and Mach services each run needs (CONTEXT.md, ADR 0006).
// What a role adds to it, its store and its paths of the host, the run site
// passes in as the role decided (site-roles.ts), and what to do once the
// sandbox's own folder exists, before anything runs in it (ADR 0020): record
// it, and for a run with toolchains put their copy first on the PATH, which
// Sandcastle's own PATH would otherwise hide (jhancarlosmj/conductor#82).
import { writeFile } from 'node:fs/promises';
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
import type { SandboxToolchains } from './toolchains.ts';

/** A sandbox that works on the clone's own checkout: seatbelt(), or noSandbox() in tests. */
export type SandboxProvider = BindMountSandboxProvider | NoSandboxProvider;

/** What a provider's sandbox is, as far as the host reads it: its home, its commands and its close. */
interface MadeSandbox {
  readonly sandboxHomedir?: string;
  exec?: (command: string, options?: unknown) => Promise<unknown>;
  close?(): Promise<unknown>;
}

/**
 * Has `provider` give `made` each sandbox it makes, before it hands the
 * sandbox to Sandcastle, which runs nothing in it until then. A provider with
 * no `create` of its own is left as it is. A sandbox `made` fails on is
 * closed, and its start fails.
 */
const onSandboxMade = (
  provider: SandboxProvider,
  made: (sandbox: MadeSandbox) => Promise<void>,
): void => {
  const maker = provider as { create?: (options: unknown) => Promise<MadeSandbox> };
  const create = maker.create;
  if (typeof create !== 'function') return;
  maker.create = async (options) => {
    const sandbox = await create.call(provider, options);
    try {
      await made(sandbox);
    } catch (error) {
      await sandbox.close?.().catch(() => undefined);
      throw error;
    }
    return sandbox;
  };
};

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
): void =>
  onSandboxMade(provider, async (made) => {
    const folder =
      made.sandboxHomedir === undefined ? null : sandboxFolderOfHome(made.sandboxHomedir);
    if (folder !== null) await found(folder);
  });

/**
 * The files of the sandbox's home a login shell reads after the system's
 * profile: zsh's, bash's, and sh's, which is bash's when bash finds none of its
 * own. /etc/zprofile and /etc/profile run path_helper, which puts Homebrew's
 * folders before every other, so a toolchain's would no longer come first.
 */
export const PROFILE_FILES = ['.zprofile', '.bash_profile', '.profile'] as const;

/** One word for /bin/sh. */
const shellWord = (word: string) =>
  /^[\w./:=@+-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** The line of shell that puts `path` first on the PATH, before the PATH it finds. */
export const pathLine = (path: readonly string[]): string =>
  `export PATH=${shellWord(path.join(':'))}:"$PATH"`;

/** What each profile file of a sandbox with toolchains holds. */
export const profileOf = (path: readonly string[]): string =>
  [
    "# Written by the Conductor as the sandbox started: the run's toolchains, first on",
    "# the PATH after the system's profile (jhancarlosmj/conductor#82).",
    pathLine(path),
    '',
  ].join('\n');

/**
 * Has every sandbox `provider` makes run its commands with `path` first on
 * the PATH: Sandcastle puts the host's PATH over the one it is given, so the
 * line goes before each command, and before anything runs the profile files
 * of a login shell go into the sandbox's own home, which goes with the
 * sandbox. They are the agent's to change: they reach no other run. A home
 * that is no sandbox folder of its own, as the host's under noSandbox(), is
 * refused, so nothing is ever written into the host's home; `tempDir` is
 * where sandbox folders are, the host's temporary folder by default.
 */
export const firstOnPath = (
  provider: SandboxProvider,
  path: readonly string[],
  tempDir?: string,
): void =>
  onSandboxMade(provider, async (made) => {
    const home = made.sandboxHomedir;
    if (home === undefined || sandboxFolderOfHome(home, tempDir) === null) {
      throw new Error(`no home of the sandbox's own to put the toolchains in: ${String(home)}`);
    }
    const exec = made.exec;
    if (typeof exec !== 'function') throw new Error('the sandbox runs no commands');
    // A new file each, so no link a home already held is followed.
    for (const name of PROFILE_FILES) {
      await writeFile(join(home, name), profileOf(path), { flag: 'wx', mode: 0o644 });
    }
    const line = pathLine(path);
    made.exec = (command, options) => exec.call(made, `${line}\n${command}`, options);
  });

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
  /** The run's own copy of the project's toolchains, writable and first on the PATH (jhancarlosmj/conductor#82). */
  readonly toolchains?: SandboxToolchains;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * The sandbox every run gets: seatbelt(), whose only variables from the
 * Conductor are the URLs of the run's services, where Playwright's browsers
 * are, its pnpm store and pnpm's lock folder, and CONDUCTOR_SANDBOX. Headless
 * Chromium needs its own Mach services and the host's browsers, read-only,
 * since the sandbox's home is empty. A run with toolchains gets its copy
 * writable, and first on the PATH of every command and every login shell.
 */
export const siteSandbox = (
  variables: ServiceVariables,
  { store, gitPaths = [], mounts = [], toolchains, env = process.env }: SiteSandboxOptions = {},
) => {
  const browsers = browsersPath(env);
  const provider = seatbelt({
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
      ...(toolchains ? [{ hostPath: toolchains.folder, sandboxPath: toolchains.folder }] : []),
      ...gitPaths,
      ...mounts,
    ],
    machServices: {
      register: ['org.chromium.*'],
      lookup: ['org.chromium.Chromium.MachPortRendezvousServer.*'],
    },
  });
  if (toolchains) firstOnPath(provider, toolchains.path);
  return provider;
};
