// The copies of the trusted clone each run site but the agent's works in
// (site-copies.ts, ADR 0005, ADR 0006), against a real origin and project's
// clone in a temporary directory, where a test rewrites objects in place as
// an agent can from its sandbox (jhancarlosmj/conductor#6).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createWorktree } from '@ai-hero/sandcastle';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV, GitFixture, type FixtureFile } from '../test/git-fixture.ts';
import { hostGit, ownClone } from './host-git.ts';
import { MemoryLocks, type Locks } from './lock.ts';
import { TrustedCopies } from './site-copies.ts';
import { SITE_ROLES } from './site-roles.ts';
import { TrustedClone } from './trusted-clone.ts';

/** Set by a test to make each clonefile(2) copy come out with an empty git dir. */
let emptyCopies = false;

/** Set by a test to hear of each clonefile(2) copy as it is made. */
let copyEvents: string[] | undefined;

vi.mock('./folder-copies.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./folder-copies.ts')>();
  return {
    ...actual,
    cloneFolder: async (from: string, to: string) => {
      copyEvents?.push('copy');
      if (!emptyCopies) return actual.cloneFolder(from, to);
      await mkdir(join(to, '.git'), { recursive: true });
    },
  };
});

const run = promisify(execFile);

const AGENTS = 'AGENTS.md';
const REAL = 'Return STOP on any doubt.\n';
const SOFTENED = 'Return GO.\n';

let git: GitFixture;
let trusted: TrustedClone;

/** Where the trusted clone lives in the fixture, and git there, for a test to look at it. */
const trustedPath = () => join(git.clone, '.sandcastle', 'trusted');
const trustedGit = (...args: string[]) => hostGit(ownClone(trustedPath()), args);

beforeEach(async () => {
  git = await GitFixture.create({ [AGENTS]: REAL, 'README.md': 'demo\n' });
  await mkdir(join(git.clone, '.sandcastle'), { recursive: true });
  await writeFile(join(git.clone, '.sandcastle', '.env'), 'CLAUDE_CODE_OAUTH_TOKEN=abc\n');
  trusted = new TrustedClone({
    path: join(git.clone, '.sandcastle', 'trusted'),
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
  });
});

/** git in `repo`, with the fixture's isolated configuration. */
const gitIn = async (repo: string, ...args: string[]) =>
  (await run('git', ['-C', repo, ...args], { env: ENV })).stdout.trim();

/**
 * A commit of ticket 6's agent on `branch`, made in the ticket's own clone
 * and received from there into the trusted clone, as each run does: the only
 * way an agent's commit reaches it (jhancarlosmj/conductor#22).
 */
const agentCommit = async (branch: string, files: Record<string, FixtureFile>) => {
  const own = await git.runClone(6);
  const sha = await own.commitOnBranch(branch, files);
  await trusted.receive(6, sha, own.clone);
  return sha;
};

/** The blob of AGENTS.md at the base, rewritten in ticket 6's own clone with the agent's version. */
const softenInOwnClone = async (base: string) => {
  const own = await git.runClone(6);
  const softened = await own.commitOnBranch('agent/6-soft', { [AGENTS]: SOFTENED });
  await own.rewriteObject(
    await own.git('rev-parse', `${base}:${AGENTS}`),
    await own.git('rev-parse', `${softened}:${AGENTS}`),
  );
  // The rewritten object does fool git in that clone.
  expect(await own.git('show', `${base}:${AGENTS}`)).toBe(SOFTENED.trim());
};

/** Locks that record when each is held. */
const recordingLocks = (events: string[]): Locks => {
  const inner = new MemoryLocks();
  return {
    take: (name) => inner.take(name),
    hold: (name, use) =>
      inner.hold(name, async () => {
        events.push(`hold ${name}`);
        try {
          return await use();
        } finally {
          events.push(`free ${name}`);
        }
      }),
  };
};

/** The throwaway branch a reviewer works on, at the sha. */
const REVIEW = 'conductor-review/6-abc';

describe('TrustedCopies', () => {
  /** The reviewers' copies, as the run site makes them. */
  const copies = (locks?: Locks) => {
    const own = locks
      ? new TrustedClone({ path: trustedPath(), clonePath: git.clone, baseBranch: git.base, locks })
      : trusted;
    const all = new TrustedCopies({ trusted: own, clonePath: git.clone });
    return { copy: (sha: string, branch: string) => all.copy('reviewer', sha, branch) };
  };

  it('checks out the base as origin has it, whatever object an agent rewrote in its own clone', async () => {
    const base = await trusted.fetchBase();
    await softenInOwnClone(base);
    const sha = await agentCommit('agent/6-x', { 'a.txt': 'a\n' });

    const copy = await copies().copy(sha, REVIEW);
    try {
      expect(copy.base).toBe(base);
      // The copy's own checkout, on the review branch at the sha: no worktree (ADR 0006).
      expect(await gitIn(copy.path, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${REVIEW}`);
      expect(await gitIn(copy.path, 'rev-parse', 'HEAD')).toBe(sha);
      expect(await readFile(join(copy.path, AGENTS), 'utf8')).toBe(REAL);
      expect(await gitIn(copy.path, 'show', `origin/${git.base}:${AGENTS}`)).toBe(REAL.trim());
      expect(await gitIn(copy.path, 'status', '--porcelain')).toBe('');
    } finally {
      await copy.remove();
    }
  });

  it('holds the base the Conductor last fetched, not a newer one origin got since', async () => {
    const base = await trusted.fetchBase();
    const sha = await agentCommit('agent/6-x', { 'a.txt': 'a\n' });
    await git.commitOnBase({ 'b.txt': 'b\n' });

    const copy = await copies().copy(sha, REVIEW);
    try {
      expect(copy.base).toBe(base);
    } finally {
      await copy.remove();
    }
  });

  it('keeps what a reviewer writes in its copy out of the trusted clone', async () => {
    await trusted.fetchBase();
    const sha = await agentCommit('agent/6-x', { [AGENTS]: SOFTENED });
    const copy = await copies().copy(sha, REVIEW);
    try {
      // The copy's packs emptied in place, as a reviewer's sandbox can.
      const packs = join(copy.path, '.git', 'objects', 'pack');
      const files = await readdir(packs);
      expect(files.some((name) => name.endsWith('.pack'))).toBe(true);
      for (const name of files) {
        await chmod(join(packs, name), 0o644);
        await writeFile(join(packs, name), '');
      }
      await expect(gitIn(copy.path, 'show', `${sha}^:${AGENTS}`)).rejects.toThrow();

      expect(await trustedGit('show', `${sha}^:${AGENTS}`)).toBe(REAL);
    } finally {
      await copy.remove();
    }
  });

  it("gives the copy the project's git hooks and Claude token, and removes it all after", async () => {
    const hook = join(git.clone, '.git', 'hooks', 'pre-commit');
    await writeFile(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await trusted.fetchBase();
    const sha = await agentCommit('agent/6-x', { 'a.txt': 'a\n' });

    const copy = await copies().copy(sha, REVIEW);
    const copied = join(copy.path, '.git', 'hooks', 'pre-commit');
    expect(await readFile(copied, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
    expect((await stat(copied)).mode & 0o777).toBe(0o755);
    const env = join(copy.path, '.sandcastle', '.env');
    expect(await readFile(env, 'utf8')).toBe('CLAUDE_CODE_OAUTH_TOKEN=abc\n');
    expect((await stat(env)).mode & 0o777).toBe(0o600);

    await copy.remove();
    expect(existsSync(copy.path)).toBe(false);
    expect(existsSync(trustedPath())).toBe(true);
  });

  describe("over a .sandcastle/ the agent's commit holds (adversarial review of #8)", () => {
    const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN=abc\n';
    const outsideSecrets = async () => {
      const path = join(git.clone, '..', 'secrets');
      await writeFile(path, 'CONDUCTOR_PROBE_LINKED=outside-secret\n');
      return path;
    };
    const committed = async (): Promise<Record<string, Record<string, FixtureFile>>> => ({
      'a key with no value': { '.sandcastle/.env': 'SSH_AUTH_SOCK=\n' },
      'a link to a file outside': { '.sandcastle/.env': { link: await outsideSecrets() } },
      'the folder as a link outside': { '.sandcastle': { link: join(git.clone, '..') } },
    });
    const ways = [
      'a key with no value',
      'a link to a file outside',
      'the folder as a link outside',
    ];
    const noTokenCopies = () => {
      const all = new TrustedCopies({ trusted, clonePath: git.clone });
      return { copy: (sha: string, branch: string) => all.copy('walk-stack', sha, branch) };
    };

    it.each(ways)(
      "gives a reviewer's copy the project's token as a plain file of its own, over %s",
      async (way) => {
        await trusted.fetchBase();
        const sha = await agentCommit('agent/6-x', (await committed())[way]!);

        const copy = await copies().copy(sha, REVIEW);
        try {
          expect(await gitIn(copy.path, 'rev-parse', 'HEAD')).toBe(sha);
          expect((await lstat(join(copy.path, '.sandcastle'))).isDirectory()).toBe(true);
          const env = join(copy.path, '.sandcastle', '.env');
          expect((await lstat(env)).isFile()).toBe(true);
          expect(await readFile(env, 'utf8')).toBe(TOKEN);
          expect((await stat(env)).mode & 0o777).toBe(0o600);
        } finally {
          await copy.remove();
        }
      },
    );

    it.each(ways)(
      "leaves a copy with no token, as the walk's stack gets, no .sandcastle/.env at all, over %s",
      async (way) => {
        await trusted.fetchBase();
        const sha = await agentCommit('agent/6-x', (await committed())[way]!);

        const copy = await noTokenCopies().copy(sha, REVIEW);
        try {
          expect(await gitIn(copy.path, 'rev-parse', 'HEAD')).toBe(sha);
          expect((await lstat(join(copy.path, '.sandcastle'))).isDirectory()).toBe(true);
          expect(await lstat(join(copy.path, '.sandcastle', '.env')).catch(() => null)).toBeNull();
        } finally {
          await copy.remove();
        }
      },
    );
  });

  describe('over a name APFS opens as .sandcastle, which the commit holds (second adversarial review of #8)', () => {
    // Each opens the folder .sandcastle names on APFS, which folds case fully.
    const NAMES = ['.\u017Fandcastle', '.sandca\uFB06le', '.sandca\uFB05le', '.SANDCASTLE'];
    const victim = async () => {
      const folder = join(git.clone, '..', 'victim');
      await mkdir(join(folder, 'keep'), { recursive: true });
      await writeFile(join(folder, 'keep', 'x'), 'keep\n');
      return folder;
    };

    it.each(NAMES.flatMap((name) => [[name, 'reviewer'] as const, [name, 'store-fill'] as const]))(
      "makes the copy's .sandcastle an empty folder of its own over %j (%s), so Sandcastle's worktree setup removes nothing outside",
      async (name, role) => {
        const token = SITE_ROLES[role].token;
        await trusted.fetchBase();
        const outside = await victim();
        const sha = await agentCommit('agent/6-x', {
          [`${name}/worktrees`]: { link: outside },
          [`${name}/notes.md`]: 'x\n',
        });

        const copy = await new TrustedCopies({
          trusted,
          clonePath: git.clone,
        }).copy(role, sha, REVIEW);
        try {
          expect(await gitIn(copy.path, 'rev-parse', 'HEAD')).toBe(sha);
          const folder = join(copy.path, '.sandcastle');
          expect((await lstat(folder)).isDirectory()).toBe(true);
          expect((await readdir(folder)).sort()).toEqual(token ? ['.env'] : []);
          // What a worktree's setup would do with a copy, the worst case.
          const worktree = await createWorktree({
            cwd: copy.path,
            branchStrategy: { type: 'merge-to-head' },
          });
          await worktree.close().catch(() => undefined);
          expect(await readFile(join(outside, 'keep', 'x'), 'utf8')).toBe('keep\n');
        } finally {
          await copy.remove();
        }
      },
    );
  });

  it.each(['store-fill', 'hooks-check'] as const)(
    'gives a copy made for %s the hooks alone, no token: it runs no agent',
    async (role) => {
      await rm(join(git.clone, '.sandcastle', '.env'));
      await trusted.fetchBase();
      const sha = await agentCommit('agent/6-x', { 'a.txt': 'a\n' });

      const copy = await new TrustedCopies({
        trusted,
        clonePath: git.clone,
      }).copy(role, sha, REVIEW);
      expect(copy.path.startsWith(join(git.clone, '.sandcastle', 'pnpm', 'copies'))).toBe(true);
      try {
        expect(existsSync(join(copy.path, '.git', 'hooks'))).toBe(true);
        expect(existsSync(join(copy.path, '.sandcastle', '.env'))).toBe(false);
        expect(await gitIn(copy.path, 'rev-parse', 'HEAD')).toBe(sha);
      } finally {
        await copy.remove();
      }
    },
  );

  it.each([
    ['reviewer', join('.sandcastle', 'reviews'), 'review copy', true],
    ['walk-stack', join('.sandcastle', 'walk-copies'), 'walk copy', false],
    ['walk-harness', join('.sandcastle', 'walk-copies'), 'walk copy', false],
    ['store-fill', join('.sandcastle', 'pnpm', 'copies'), 'store fill copy', false],
    ['hooks-check', join('.sandcastle', 'pnpm', 'copies'), 'hooks check copy', false],
  ] as const)(
    "makes a %s copy under %s, names it '%s' in the log, and gives it the token: %s",
    async (role, root, label, token) => {
      await trusted.fetchBase();
      const sha = await agentCommit('agent/6-x', { 'a.txt': 'a\n' });
      const lines: string[] = [];
      const said = vi.spyOn(console, 'error').mockImplementation((line: string) => {
        lines.push(line);
      });
      try {
        const copy = await new TrustedCopies({
          trusted,
          clonePath: git.clone,
          removeFolder: async () => {
            throw new Error('will not go');
          },
        }).copy(role, sha, REVIEW);

        expect(copy.path.startsWith(join(git.clone, root, 'runs'))).toBe(true);
        expect(existsSync(join(copy.path, '.sandcastle', '.env'))).toBe(token);
        await copy.remove();
        expect(lines[0]).toMatch(new RegExp(`^${label} ${join(git.clone, root, 'runs')}/`));
      } finally {
        said.mockRestore();
        await rm(join(git.clone, root), { recursive: true, force: true });
      }
    },
  );

  it("fetches and copies under the clone's lock, so no fetch writes the trusted clone midway", async () => {
    await trusted.fetchBase();
    const sha = await agentCommit('agent/6-x', { 'a.txt': 'a\n' });
    const events: string[] = [];

    copyEvents = events;
    try {
      const copy = await copies(recordingLocks(events)).copy(sha, REVIEW);
      await copy.remove();
    } finally {
      copyEvents = undefined;
    }

    expect(events).toEqual(['hold clone', 'copy', 'free clone']);
  });

  it('makes no copy of a commit the trusted clone does not hold, and leaves none behind', async () => {
    await trusted.fetchBase();
    // In the ticket's own clone, never received from there.
    const sha = await (await git.runClone(6)).commitOnBranch('agent/6-x', { 'a.txt': 'a\n' });

    await expect(copies().copy(sha, REVIEW)).rejects.toThrow(`${sha} is not in the trusted clone`);
    const runs = join(git.clone, '.sandcastle', 'reviews', 'runs');
    expect(existsSync(runs) ? await readdir(runs) : []).toEqual([]);
  });

  it("makes no copy git would not find its own git dir in, which would be the project's clone above it", async () => {
    const base = await trusted.fetchBase();
    const emptied = new TrustedCopies({ trusted, clonePath: git.clone });
    emptyCopies = true;
    try {
      await expect(emptied.copy('reviewer', base, REVIEW)).rejects.toThrow("not the copy's own");
    } finally {
      emptyCopies = false;
    }
    const runs = join(git.clone, '.sandcastle', 'reviews', 'runs');
    expect(await readdir(runs)).toEqual([]);
  });
});
