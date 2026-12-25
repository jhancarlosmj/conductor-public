// The store's fill, with git and the run sites replaced, so a test sees what
// it asks of them without a sandbox or a clone (jhancarlosmj/conductor#5,
// ADR 0006, jhancarlosmj/conductor#11).
import { dirname } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hostGit } from './host-git.ts';
import {
  fillBranch,
  hooksCheckBranch,
  HooksChecks,
  hooksInstallCommand,
  storeFill,
  type StoreFillOptions,
} from './pnpm-store.ts';
import type { RunSite } from './run-site.ts';
import type { StoreFillSiteRequest } from './site-roles.ts';

vi.mock('./host-git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./host-git.ts')>();
  return { ...actual, hostGit: vi.fn() };
});

const BASE = '0123456789abcdef0123456789abcdef01234567';
const STORE = { path: '/stores/store', locks: '/stores/fill-locks' };

interface Exec {
  exitCode: number;
  stdout: string;
  stderr: string;
}
const done = (exitCode = 0, stderr = ''): Exec => ({ exitCode, stdout: '', stderr });

/** What the fake trusted clone answers, and where it records what it is asked. */
let asked: { events: string[]; lockfile: boolean } = { events: [], lockfile: true };

/**
 * git recording each command as `git(<repo>) <args>`, which the fill should
 * never run, and a trusted clone that records each file it is asked about
 * and holds the lockfile only when `lockfile`.
 */
const fakeGit = (events: string[], { lockfile = true } = {}) => {
  asked = { events, lockfile };
  vi.mocked(hostGit).mockImplementation(async (place, args) => {
    events.push(`git(${place ? dirname(place.gitDir) : ''}) ${args.join(' ')}`);
    return '';
  });
};

const TRUSTED: StoreFillOptions['trusted'] = {
  hasFile: async (sha, path) => {
    asked.events.push(`trusted has ${sha}:${path}`);
    return path !== 'pnpm-lock.yaml' || asked.lockfile;
  },
  exportCommand: (sha) => `export ${sha}`,
};

/**
 * Store-fill sites that record each one opened and closed, one copy each,
 * whose sandbox answers each command with what `answer` gives.
 */
const recordingSites = (
  events: string[],
  answer: (command: string) => Promise<Exec> = async () => done(),
) => {
  let made = 0;
  const requests: StoreFillSiteRequest[] = [];
  const sites = {
    open: async (request: StoreFillSiteRequest): Promise<RunSite> => {
      made += 1;
      const at = made;
      requests.push(request);
      events.push(
        `site ${at} of ${request.base.slice(0, 7)} on ${request.branch} with ` +
          (request.store ? `${request.store.path} and ${request.store.locks}` : 'no store'),
      );
      const aborting = new AbortController();
      const { signal } = aborting;
      return {
        path: `/copies/${at}/clone`,
        sandbox: {
          exec: async (command: string, options?: { signal?: AbortSignal }) => {
            events.push(
              `exec ${command}${options?.signal === signal ? '' : ' without its signal'}`,
            );
            return answer(command);
          },
        } as never,
        signal,
        abort: (reason: unknown) => {
          events.push(
            `site ${at} aborted: ${reason instanceof Error ? reason.message : String(reason)}`,
          );
          aborting.abort(reason);
        },
        close: async () => {
          events.push(`site ${at} closed`);
        },
      };
    },
  };
  return { sites, requests };
};

const fill = (
  events: string[],
  options: Partial<StoreFillOptions> = {},
  answer?: (command: string) => Promise<Exec>,
) =>
  storeFill({
    clonePath: '/clone',
    trusted: TRUSTED,
    sites: recordingSites(events, answer).sites,
    ...options,
  });

describe('storeFill', () => {
  it("fetches the base's lockfile into the store in a store-fill site at the base, on the copy's own checkout", async () => {
    const events: string[] = [];
    fakeGit(events);

    expect(await fill(events)(STORE, BASE)).toBe(true);

    expect(events).toEqual([
      `trusted has ${BASE}:pnpm-lock.yaml`,
      `site 1 of ${BASE.slice(0, 7)} on ${fillBranch(BASE)} with /stores/store and /stores/fill-locks`,
      'exec pnpm fetch',
      'site 1 closed',
    ]);
  });

  it('asks for a store-fill site and a hooks-check site, and runs no git of the host, and asks the trusted clone only for the lockfile', async () => {
    const events: string[] = [];
    const { sites, requests } = recordingSites(events);
    fakeGit(events);

    await storeFill({
      clonePath: '/clone',
      trusted: TRUSTED,
      sites,
      gitHooksInstall: ['sh', 'hooks.sh'],
    })(STORE, BASE);

    expect(requests).toEqual([
      { role: 'store-fill', base: BASE, branch: fillBranch(BASE), store: STORE },
      { role: 'hooks-check', base: BASE, branch: hooksCheckBranch(BASE) },
    ]);
    expect(events.filter((e) => e.startsWith('git'))).toEqual([]);
    expect(events.filter((e) => e.startsWith('trusted'))).toEqual([
      `trusted has ${BASE}:pnpm-lock.yaml`,
    ]);
  });

  it('fetches nothing, and opens no site, when the base has no lockfile', async () => {
    const events: string[] = [];
    fakeGit(events, { lockfile: false });

    expect(await fill(events)(STORE, BASE)).toBe(true);

    expect(events).toEqual([`trusted has ${BASE}:pnpm-lock.yaml`]);
  });

  it('fails with the end of what pnpm said, and closes its site', async () => {
    const events: string[] = [];
    fakeGit([]);

    await expect(
      fill(events, {}, async () => done(1, 'ERR_PNPM_FETCH_404 is-number not found\n'))(
        STORE,
        BASE,
      ),
    ).rejects.toThrow('pnpm fetch exited 1: ERR_PNPM_FETCH_404 is-number not found');
    expect(events.at(-1)).toBe('site 1 closed');
  });

  it('stops a fetch that hangs once its time is up, and closes its site', async () => {
    const events: string[] = [];
    fakeGit([]);

    await expect(
      fill(events, { timeoutMs: 20 }, () => new Promise<Exec>(() => undefined))(STORE, BASE),
    ).rejects.toThrow('pnpm fetch took longer than');
    expect(events.at(-1)).toBe('site 1 closed');
  });

  it("aborts the fetch's run as soon as its time is up, before its site closes (jhancarlosmj/conductor#66)", async () => {
    const events: string[] = [];
    fakeGit([]);

    await expect(
      fill(events, { timeoutMs: 20 }, () => new Promise<Exec>(() => undefined))(STORE, BASE),
    ).rejects.toThrow('pnpm fetch took longer than');
    expect(events.slice(-2)).toEqual([
      'site 1 aborted: pnpm fetch took longer than 0.02 s',
      'site 1 closed',
    ]);
  });

  it("checks the project's git hooks in a site of its own, with no store, never in the project's clone", async () => {
    const events: string[] = [];
    fakeGit(events);

    const gitHooksInstall = ['node', 'tooling/git-hooks/install.ts'];
    expect(await fill(events, { gitHooksInstall })(STORE, BASE)).toBe(true);

    expect(events.slice(events.indexOf('site 1 closed') + 1)).toEqual([
      `site 2 of ${BASE.slice(0, 7)} on ${hooksCheckBranch(BASE)} with no store`,
      'exec node tooling/git-hooks/install.ts',
      'site 2 closed',
    ]);
  });

  it("gives the safe command that puts the git hooks right when they are not the base's, and asks to be tried again", async () => {
    const events: string[] = [];
    fakeGit([]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const gitHooksInstall = ['node', 'tooling/git-hooks/install.ts'];
    expect(
      await fill(events, { gitHooksInstall }, async (command) =>
        done(command.startsWith('node') ? 1 : 0, 'EPERM: operation not permitted'),
      )(STORE, BASE),
    ).toBe(false);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        hooksInstallCommand(gitHooksInstall, {
          clonePath: '/clone',
          exportBase: `export ${BASE}`,
        }),
      ),
    );
    error.mockRestore();
  });

  it('records what each check of the git hooks found, for the walk to tell a person, not only the log (#27)', async () => {
    fakeGit([], { lockfile: false });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hooksChecks = new HooksChecks();
    const OTHER = 'f'.repeat(40);
    let installs = 0;
    const answer = async () => done((installs += 1) === 1 ? 1 : 0);

    const check = fill([], { gitHooksInstall: ['sh', 'hooks.sh'], hooksChecks }, answer);
    await check(STORE, BASE);
    expect(hooksChecks.matched(BASE)).toBe(false);
    expect(hooksChecks.matched(OTHER)).toBeUndefined();

    await check(STORE, BASE);
    expect(hooksChecks.matched(BASE)).toBe(true);
    vi.mocked(console.error).mockRestore();
  });

  it('checks the git hooks even when the base has no lockfile', async () => {
    const events: string[] = [];
    fakeGit([], { lockfile: false });

    expect(await fill(events, { gitHooksInstall: ['sh', 'hooks.sh'] })(STORE, BASE)).toBe(true);

    expect(events.filter((e) => e.startsWith('exec'))).toEqual(['exec sh hooks.sh']);
  });

  it('still checks the git hooks when the lockfile cannot be read, and asks to be tried again', async () => {
    const events: string[] = [];
    fakeGit(events);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing: StoreFillOptions['trusted'] = {
      ...TRUSTED,
      hasFile: () => Promise.reject(new Error(`${BASE} did not come intact`)),
    };

    expect(
      await fill(events, { trusted: failing, gitHooksInstall: ['sh', 'hooks.sh'] })(STORE, BASE),
    ).toBe(false);

    expect(events.filter((e) => e.startsWith('site') || e.startsWith('exec'))).toEqual([
      `site 1 of ${BASE.slice(0, 7)} on ${hooksCheckBranch(BASE)} with no store`,
      'exec sh hooks.sh',
      'site 1 closed',
    ]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`${BASE} did not come intact`));
    error.mockRestore();
  });
});
