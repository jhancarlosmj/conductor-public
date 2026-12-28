// The trusted clone (ADR 0005), against a real origin and project's clone in
// a temporary directory, where a test rewrites objects in place as an agent
// can from its sandbox (jhancarlosmj/conductor#6).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { trustedCloneDir } from './host-files.ts';
import { guardedGitEnv, hostGit, ownClone } from './host-git.ts';
import { CLONE_LOCK, MemoryLocks, type Locks } from './lock.ts';
import { GitRepository } from './repository.ts';
import {
  GC_EVERY_HOURS,
  trustedClone,
  TrustedClone,
  type TrustedOperations,
} from './trusted-clone.ts';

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

/** A second TrustedClone of the same folder, as another process of the host would have. */
const anotherClone = (options: { timeoutMs?: number } = {}) =>
  new TrustedClone({
    path: trustedPath(),
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
    ...options,
  });

/**
 * Run `step` with a git first on PATH that runs `script`, sh, before the real git, with
 * the real git's path in $real and git's arguments in "$@".
 */
const withGitBefore = async <T>(script: string, step: () => Promise<T>): Promise<T> => {
  const bin = await mkdtemp(join(git.clone, '..', 'git-before-'));
  const real = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\nreal=${real}\n${script}\nexec "$real" "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  const path = process.env['PATH'];
  process.env['PATH'] = `${bin}:${path ?? ''}`;
  try {
    return await step();
  } finally {
    process.env['PATH'] = path;
  }
};

/** git in `repo`, with the fixture's isolated configuration. */
const gitIn = async (repo: string, ...args: string[]) =>
  (await run('git', ['-C', repo, ...args], { env: ENV })).stdout.trim();

/**
 * The git commands `step` runs, as GIT_TRACE logs each: every git of the
 * host passes this process's environment on.
 */
const gitCommands = async (step: () => Promise<unknown>): Promise<string[]> => {
  const log = join(git.clone, '..', `git-trace-${process.hrtime.bigint()}.log`);
  const before = process.env['GIT_TRACE'];
  process.env['GIT_TRACE'] = log;
  try {
    await step();
  } finally {
    if (before === undefined) delete process.env['GIT_TRACE'];
    else process.env['GIT_TRACE'] = before;
  }
  const lines = (await readFile(log, 'utf8').catch(() => '')).split('\n');
  return lines.flatMap((line) => /trace: built-in: (git .*)$/.exec(line)?.[1] ?? []);
};

/** The blob of AGENTS.md at the base, rewritten in `clone` with the agent's version. */
const soften = async (clone: GitFixture, base: string) => {
  const softened = await clone.commitOnBranch('agent/6-soft', { [AGENTS]: SOFTENED });
  await clone.rewriteObject(
    await clone.git('rev-parse', `${base}:${AGENTS}`),
    await clone.git('rev-parse', `${softened}:${AGENTS}`),
  );
  // The rewritten object does fool git in that clone.
  expect(await clone.git('show', `${base}:${AGENTS}`)).toBe(SOFTENED.trim());
};

/** Ticket 6's own clone (ADR 0006), where its agent commits, with origin's base fetched. */
const ownClone6 = () => git.runClone(6);

/**
 * A commit of ticket 6's agent on `branch`, made in its own clone and
 * received from there, the only way an agent's commit reaches the trusted
 * clone (jhancarlosmj/conductor#22).
 */
const agentCommit = async (branch: string, files: Record<string, string>) => {
  const own = await ownClone6();
  const sha = await own.commitOnBranch(branch, files);
  await trusted.receive(6, sha, own.clone);
  return sha;
};

describe('TrustedClone', () => {
  it("fetches the base from origin and takes the agent's commit with the base's own objects", async () => {
    const base = await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-x', { 'a.txt': 'a\n' });
    await soften(own, base);

    await trusted.fetchCommit(sha, own.clone);

    expect(await trustedGit('show', `${sha}:${AGENTS}`)).toBe(REAL);
    expect(await trustedGit('show', `${sha}:a.txt`)).toBe('a\n');
  });

  it('shares no object file with an origin on a local path, so one rewritten there stays there', async () => {
    const base = await trusted.fetchBase();
    const blob = await gitIn(git.origin, 'rev-parse', `${base}:${AGENTS}`);
    const planted = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        'git',
        ['-C', git.origin, 'hash-object', '-w', '--stdin'],
        { env: ENV },
        (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
      );
      child.stdin?.end(SOFTENED);
    });
    const file = (oid: string) => join(git.origin, 'objects', oid.slice(0, 2), oid.slice(2));
    expect(existsSync(file(blob))).toBe(true);
    await chmod(file(blob), 0o644);
    await copyFile(file(planted), file(blob));

    expect(await trustedGit('show', `${base}:${AGENTS}`)).toBe(REAL);
  });

  it("refuses a commit whose objects the run's clone does not hold as they are", async () => {
    const base = await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-x', { 'a.txt': 'a\n' });
    // The agent's own blob rewritten, so the commit cannot come whole.
    await own.rewriteObject(
      await own.git('rev-parse', `${sha}:a.txt`),
      await own.git('rev-parse', `${base}:${AGENTS}`),
    );

    await expect(trusted.fetchCommit(sha, own.clone)).rejects.toThrow(
      `${sha} did not come intact from the run's clone`,
    );
    await expect(trustedGit('cat-file', '-e', `${sha}^{commit}`)).rejects.toThrow();
  });

  it('takes a commit again that an earlier fetch kept without all its objects', async () => {
    await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-x', { 'a.txt': 'a\n' });
    // The commit alone, as a fetch that failed late may leave it.
    const commit = await own.git('cat-file', 'commit', sha);
    const kept = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        'git',
        ['-C', trustedPath(), 'hash-object', '-w', '-t', 'commit', '--stdin'],
        { env: ENV },
        (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
      );
      child.stdin?.end(`${commit}\n`);
    });
    expect(kept).toBe(sha);
    await expect(trustedGit('show', `${sha}:a.txt`)).rejects.toThrow();

    await trusted.fetchCommit(sha, own.clone);

    expect(await trustedGit('show', `${sha}:a.txt`)).toBe('a\n');
  });

  it("makes itself again from origin once its git dir was emptied, and never reads the project's clone above it", async () => {
    const base = await trusted.fetchBase();
    await soften(git, base);
    // What git worktree prune did, following a link an agent left in .git/worktrees.
    await rm(join(trustedPath(), '.git'), { recursive: true });
    await mkdir(join(trustedPath(), '.git'));
    const repository = new GitRepository({
      clonePath: git.clone,
      baseBranch: git.base,
      trusted,
      locks: new MemoryLocks(),
    });

    expect(await repository.readFile(base, AGENTS)).toBe(REAL);
    expect(await trustedGit('rev-parse', '--absolute-git-dir')).toBe(
      `${await realpath(join(trustedPath(), '.git'))}\n`,
    );
  });

  it('walks a commit it found whole once, and checks neither it nor the clone again on each read (#25)', async () => {
    const base = await trusted.fetchBase();
    // A clone of the same folder that has not fetched the base itself.
    const other = anotherClone();

    const first = await gitCommands(() => other.readFile(base, AGENTS));
    const again = await gitCommands(() => other.readFile(base, AGENTS));

    expect(first).toEqual([
      `git rev-list --objects --quiet '${base}^{commit}' --not --all`,
      `git show ${base}:${AGENTS}`,
    ]);
    expect(again).toEqual([`git show ${base}:${AGENTS}`]);
  });

  it('fetches the base with no check of the clone before, and reads its tip with no walk (#29)', async () => {
    await trusted.fetchBase();
    const moved = await git.commitOnBase({ 'base.txt': 'moved\n' });

    const fetched = await gitCommands(async () => {
      expect(await trusted.fetchBase()).toBe(moved);
    });
    const read = await gitCommands(() => trusted.readFile(moved, AGENTS));

    // The fetch's own gits (upload-pack, index-pack) follow it.
    expect(fetched[0]).toMatch(/^git fetch --porcelain /);
    expect(fetched).not.toContain('git remote get-url origin');
    expect(read).toEqual([`git show ${moved}:${AGENTS}`]);
  });

  it('gives the base it last fetched with no check of the clone, and reads it with no walk (#29)', async () => {
    const base = await trusted.fetchBase();
    const other = anotherClone();

    const last = await gitCommands(async () => {
      expect(await other.lastBase()).toBe(base);
    });
    const read = await gitCommands(() => other.readFile(base, AGENTS));

    expect(last).toEqual([
      `git rev-parse --verify --quiet 'refs/remotes/origin/${git.base}^{commit}'`,
    ]);
    expect(read).toEqual([`git show ${base}:${AGENTS}`]);
  });

  it('makes itself again from origin as a fetch of the base finds it emptied or without its origin (#29)', async () => {
    await trusted.fetchBase();
    await rm(join(trustedPath(), '.git'), { recursive: true });
    await mkdir(join(trustedPath(), '.git'));
    const emptied = await git.commitOnBase({ 'base.txt': 'emptied\n' });

    expect(await trusted.fetchBase()).toBe(emptied);

    await trustedGit('remote', 'remove', 'origin');
    const unlinked = await git.commitOnBase({ 'base.txt': 'unlinked\n' });

    expect(await trusted.fetchBase()).toBe(unlinked);
    expect(await trustedGit('remote', 'get-url', 'origin')).toBe(`${git.origin}\n`);
    expect(await trustedGit('rev-parse', '--absolute-git-dir')).toBe(
      `${await realpath(join(trustedPath(), '.git'))}\n`,
    );
  });

  it('makes itself again from origin as lastBase finds its git dir emptied (#29)', async () => {
    await trusted.fetchBase();
    await rm(join(trustedPath(), '.git'), { recursive: true });
    await mkdir(join(trustedPath(), '.git'));
    const emptied = await git.commitOnBase({ 'base.txt': 'emptied\n' });

    expect(await trusted.lastBase()).toBe(emptied);
    expect(await trusted.readFile(emptied, 'base.txt')).toBe('emptied\n');
  });

  it('gives the error of a fetch of the base that fails in a clone that is whole (#29)', async () => {
    await trusted.fetchBase();
    await rm(git.origin, { recursive: true });

    await expect(trusted.fetchBase()).rejects.toThrow(/^git fetch failed: \S/);
    expect(await trustedGit('remote', 'get-url', 'origin')).toBe(`${git.origin}\n`);
  });

  it('keeps a clone whose check timed out after a failed fetch of the base, and says both (#29)', async () => {
    const base = await trusted.fetchBase();
    await trustedGit('update-ref', 'refs/conductor/tickets/7', base);
    await rm(git.origin, { recursive: true });
    const slow = anotherClone({ timeoutMs: 1_000 });

    await withGitBefore('case " $* " in *" remote get-url "*) sleep 5 ;; esac', async () => {
      await expect(slow.fetchBase()).rejects.toThrow(
        /^git fetch failed: \S.*; the trusted clone could not then be checked or made again: git remote took longer than 1 s/,
      );
    });

    expect(await trustedGit('rev-parse', 'refs/conductor/tickets/7')).toBe(`${base}\n`);
  });

  it('keeps a clone bin/git refuses to run in, and never makes it again (#86)', async () => {
    const base = await trusted.fetchBase();
    await trustedGit('update-ref', 'refs/conductor/tickets/7', base);
    const closed = join(trustedPath(), '.git', 'closed');
    await mkdir(closed);
    await chmod(closed, 0o311);
    const saved = process.env['PATH'];
    Object.assign(process.env, guardedGitEnv());
    try {
      await expect(trusted.fetchBase()).rejects.toThrow('a folder closed to the walk');
    } finally {
      process.env['PATH'] = saved;
      await chmod(closed, 0o755);
    }

    expect(await trustedGit('rev-parse', 'refs/conductor/tickets/7')).toBe(`${base}\n`);
  });

  it('says why the fetch of the base failed when the clone made again fails too (#29)', async () => {
    await trusted.fetchBase();
    await rm(join(trustedPath(), '.git'), { recursive: true });
    await mkdir(join(trustedPath(), '.git'));
    await rm(git.clone + '-missing', { recursive: true, force: true });
    const elsewhere = new TrustedClone({
      path: trustedPath(),
      clonePath: git.clone + '-missing',
      baseBranch: git.base,
      locks: new MemoryLocks(),
    });

    await expect(elsewhere.fetchBase()).rejects.toThrow(
      /^git fetch failed: \S.*; the trusted clone could not then be checked or made again: \S/,
    );
  });

  it('walks a commit again once its git dir was emptied and made again from origin (#25)', async () => {
    const base = await trusted.fetchBase();
    expect(await trusted.readFile(base, AGENTS)).toBe(REAL);
    await rm(join(trustedPath(), '.git'), { recursive: true });
    await mkdir(join(trustedPath(), '.git'));

    const read = await gitCommands(async () => {
      expect(await trusted.readFile(base, AGENTS)).toBe(REAL);
    });

    expect(read).toContain(`git rev-list --objects --quiet '${base}^{commit}' --not --all`);
    expect(read).toContain('git remote get-url origin');
    expect(await trustedGit('rev-parse', '--absolute-git-dir')).toBe(
      `${await realpath(join(trustedPath(), '.git'))}\n`,
    );
  });

  it('takes a commit again that the gc dropped after it was found whole (#25)', async () => {
    await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-gc', { 'a.txt': 'a\n' });
    await trusted.fetchCommit(sha, own.clone);
    expect(await trusted.readFile(sha, 'a.txt')).toBe('a\n');
    const longAgo = new Date(Date.now() - (GC_EVERY_HOURS + 1) * 3_600_000);
    await utimes(join(trustedPath(), '.git', 'conductor-gc'), longAgo, longAgo);
    await trusted.fetchBase();

    await expect(trusted.readFile(sha, 'a.txt')).rejects.toThrow(
      `${sha} is not in the trusted clone`,
    );
    await trusted.fetchCommit(sha, own.clone);
    expect(await trusted.readFile(sha, 'a.txt')).toBe('a\n');
  });

  it('lets go of a commit found whole when the gc drops it and then stops before its end (#25)', async () => {
    await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-gc', { 'a.txt': 'a\n' });
    await trusted.fetchCommit(sha, own.clone);
    expect(await trusted.readFile(sha, 'a.txt')).toBe('a\n');
    const longAgo = new Date(Date.now() - (GC_EVERY_HOURS + 1) * 3_600_000);
    await utimes(join(trustedPath(), '.git', 'conductor-gc'), longAgo, longAgo);
    // A git whose prune fails, once the repack has dropped what no ref reaches.
    await withGitBefore('for a in "$@"; do [ "$a" = prune ] && exit 1; done', () =>
      trusted.fetchBase().catch(() => undefined),
    );

    await expect(trusted.readFile(sha, 'a.txt')).rejects.toThrow(
      `${sha} is not in the trusted clone`,
    );
    // The gc stays due, since it did not end.
    expect((await stat(join(trustedPath(), '.git', 'conductor-gc'))).mtimeMs).toBeLessThan(
      longAgo.getTime(),
    );
  });

  it('walks a commit again in a clone made again elsewhere, though its gc stamp has the same time (#25)', async () => {
    const base = await trusted.fetchBase();
    const stamp = join(trustedPath(), '.git', 'conductor-gc');
    // A whole millisecond, which the stamp keeps exactly when set again.
    const mtime = new Date(Math.floor(Date.now() / 1000) * 1000);
    await utimes(stamp, mtime, mtime);
    expect(await trusted.readFile(base, AGENTS)).toBe(REAL);
    await rm(join(trustedPath(), '.git'), { recursive: true });
    await mkdir(join(trustedPath(), '.git'));
    const other = anotherClone();
    expect(await other.readFile(base, AGENTS)).toBe(REAL);
    await writeFile(stamp, '');
    await utimes(stamp, mtime, mtime);
    expect((await stat(stamp)).mtimeMs).toBe(mtime.getTime());

    const read = await gitCommands(() => trusted.readFile(base, AGENTS));

    expect(read).toContain(`git rev-list --objects --quiet '${base}^{commit}' --not --all`);
  });

  it("refuses at once a fetch an object turned into a FIFO would hold up, and frees the clone's lock", async () => {
    await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-fifo', { 'fifo.txt': 'never read\n' });
    const blob = await own.git('rev-parse', `${sha}:fifo.txt`);
    const file = join(own.clone, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    await rm(file, { force: true });
    await run('mkfifo', [file]);
    const locks = new MemoryLocks();
    const slow = new TrustedClone({
      path: trustedPath(),
      clonePath: git.clone,
      baseBranch: git.base,
      timeoutMs: 1500,
      locks,
    });
    const repository = new GitRepository({
      clonePath: git.clone,
      baseBranch: git.base,
      trusted: slow,
      locks,
    });

    const started = Date.now();
    const read = repository.receive(6, sha);
    await expect(read).rejects.toThrow('did not come intact');
    await expect(read).rejects.toMatchObject({ cause: { path: file, kind: 'fifo' } });
    expect(Date.now() - started).toBeLessThan(1500);
    const release = await locks.take(CLONE_LOCK);
    expect(release).not.toBeNull();
    await release?.();
  });

  it("drops the commits no ticket keeps once a day, and takes one again from its run's clone", async () => {
    await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-gc', { 'a.txt': 'a\n' });
    await trusted.fetchCommit(sha, own.clone);
    const stamp = join(trustedPath(), '.git', 'conductor-gc');
    const longAgo = new Date(Date.now() - (GC_EVERY_HOURS + 1) * 3_600_000);
    await utimes(stamp, longAgo, longAgo);

    await trusted.fetchBase();

    await expect(trustedGit('cat-file', '-e', `${sha}^{commit}`)).rejects.toThrow();
    expect((await stat(stamp)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    await trusted.fetchCommit(sha, own.clone);
    expect(await trustedGit('show', `${sha}:a.txt`)).toBe('a\n');
  });

  it("drops them with no worktree prune of git's own, which would follow a link", async () => {
    await trusted.fetchBase();
    const victim = join(git.clone, '..', 'victim');
    await mkdir(victim);
    await writeFile(join(victim, 'keep'), 'keep\n');
    await mkdir(join(trustedPath(), '.git', 'worktrees'));
    await symlink(victim, join(trustedPath(), '.git', 'worktrees', 'evil'));
    const longAgo = new Date(Date.now() - (GC_EVERY_HOURS + 1) * 3_600_000);
    await utimes(join(trustedPath(), '.git', 'conductor-gc'), longAgo, longAgo);

    await trusted.fetchBase();

    expect(await readFile(join(victim, 'keep'), 'utf8')).toBe('keep\n');
  });

  it('keeps its objects until a day has passed', async () => {
    await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-young', { 'a.txt': 'a\n' });
    await trusted.fetchCommit(sha, own.clone);

    await trusted.fetchBase();

    await trustedGit('cat-file', '-e', `${sha}^{commit}`);
  });

  it("is the one under the clone's .sandcastle, by the factory", () => {
    const sha = 'a'.repeat(40);
    expect(
      trustedClone({ clonePath: git.clone, baseBranch: git.base }, new MemoryLocks()).exportCommand(
        sha,
      ),
    ).toBe(`GIT_NO_REPLACE_OBJECTS=1 git -C ${trustedCloneDir(git.clone)} archive ${sha}`);
  });

  it('gives the commands a person runs to read a change and push it, refusing anything but a sha (jhancarlosmj/conductor#31)', () => {
    const at = trustedClone({ clonePath: git.clone, baseBranch: git.base }, new MemoryLocks());
    const [base, sha] = ['a'.repeat(40), 'b'.repeat(40)];
    const dir = trustedCloneDir(git.clone);

    expect(at.diffCommand(base, sha)).toBe(
      `GIT_NO_REPLACE_OBJECTS=1 git -C ${dir} diff ${base}...${sha}`,
    );
    expect(at.pushCommand('agent/5-saludo', sha)).toBe(
      `GIT_NO_REPLACE_OBJECTS=1 git -C ${dir} push origin ${sha}:refs/heads/agent/5-saludo`,
    );
    expect(() => at.diffCommand('--output=/tmp/x', sha)).toThrow('is not a sha');
    expect(() => at.pushCommand('agent/5-saludo', 'HEAD')).toThrow('is not a sha');
    // jhancarlosmj/conductor#31: the person runs the command, so a branch git would misread never reaches it.
    expect(() => at.pushCommand('--force', sha)).toThrow('is not a branch name');
    expect(() => at.pushCommand('agent/5..x', sha)).toThrow('is not a branch name');
  });

  it('refuses anything but a sha, so no option reaches the fetch', async () => {
    await expect(trusted.fetchCommit('--upload-pack=touch /tmp/x')).rejects.toThrow('is not a sha');
  });
});

describe('TrustedClone.commitFiles (jhancarlosmj/conductor#70)', () => {
  it('commits files on top of a commit of its own, with no index nor checkout of the clone touched, and push sends it', async () => {
    const base = await trusted.fetchBase();
    const status = await git.git('status', '--porcelain');

    const sha = await trusted.commitFiles(
      base,
      { '.conductor/policy.json': '{}\n', 'docs/new.md': 'new\n' },
      'chore(conductor): add the starter policy',
    );

    expect(await trustedGit('rev-parse', `${sha}^`)).toBe(`${base}\n`);
    expect(await trustedGit('show', `${sha}:.conductor/policy.json`)).toBe('{}\n');
    expect(await trustedGit('show', `${sha}:docs/new.md`)).toBe('new\n');
    expect(await trustedGit('show', `${sha}:${AGENTS}`)).toBe(REAL);
    expect(await trustedGit('log', '-1', '--format=%s', sha)).toBe(
      'chore(conductor): add the starter policy\n',
    );
    expect(await git.git('status', '--porcelain')).toBe(status);

    await trusted.push('conductor/starter-policy', sha);
    expect((await gitIn(git.origin, 'rev-parse', 'conductor/starter-policy')).trim()).toBe(sha);
  });

  it('refuses a parent it does not hold', async () => {
    await trusted.fetchBase();
    await expect(trusted.commitFiles('f'.repeat(40), { 'a.txt': 'a\n' }, 'x')).rejects.toThrow();
  });
});

describe('TrustedClone, by what it does (jhancarlosmj/conductor#14)', () => {
  it('runs no git command and gives no path for a caller to use', () => {
    // @ts-expect-error: the trusted clone's own git is its own (#14).
    expect(trusted.git).toBeUndefined();
    // @ts-expect-error: no caller reads where the trusted clone lives (#14).
    expect(trusted.path).toBeUndefined();
  });

  it("reads a received commit's files, whatever object an agent rewrote in its own clone", async () => {
    const base = await trusted.fetchBase();
    await soften(await ownClone6(), base);
    const sha = await agentCommit('agent/14-a', { 'a.txt': 'a\n', 'b.txt': 'b\n' });

    expect(await trusted.readFile(base, AGENTS)).toBe(REAL);
    expect(await trusted.readFile(sha, 'a.txt')).toBe('a\n');
    expect(await trusted.hasFile(sha, 'b.txt')).toBe(true);
    expect(await trusted.hasFile(sha, 'none.txt')).toBe(false);
    expect(await trusted.listFiles(sha)).toEqual([
      { mode: '100644', path: AGENTS },
      { mode: '100644', path: 'README.md' },
      { mode: '100644', path: 'a.txt' },
      { mode: '100644', path: 'b.txt' },
    ]);
    expect(await trusted.changedFiles(base, sha)).toEqual(['a.txt', 'b.txt']);
    expect(await trusted.touchedFiles(base, sha)).toEqual(['a.txt', 'b.txt']);
    expect((await trusted.commits(base, sha)).map((commit) => commit.sha)).toEqual([sha]);
    expect(await trusted.standing(sha, base)).toEqual({ place: 'on-top', base, fork: base });
  });

  it("gives origin's tip of a branch, pushes to it and deletes it", async () => {
    await trusted.fetchBase();
    const sha = await agentCommit('agent/14-b', { 'a.txt': 'a\n' });
    expect(await trusted.remoteTip('agent/14-b')).toBe('');

    await trusted.push('agent/14-b', sha);
    expect(await trusted.remoteTip('agent/14-b')).toBe(sha);

    await trusted.deleteRemoteBranch('agent/14-b');
    expect(await trusted.remoteTip('agent/14-b')).toBe('');
    await trusted.deleteRemoteBranch('agent/14-b');
  });

  it('fast-forwards the base, and says no once the base moved on', async () => {
    await trusted.fetchBase();
    const sha = await agentCommit('agent/14-c', { 'a.txt': 'a\n' });
    const next = await git.commitOnBase({ 'next.txt': 'next\n' });

    expect(await trusted.fastForwardBase(sha)).toBe(false);
    const fresh = await agentCommit('agent/14-d', { 'c.txt': 'c\n' });
    expect((await trusted.standing(fresh, next)).place).toBe('on-top');
    expect(await trusted.fastForwardBase(fresh)).toBe(true);
    expect(await git.originTip(git.base)).toBe(fresh);
  });

  it('copies itself to a new folder, and sends its base to a clone that asks', async () => {
    const base = await trusted.fetchBase();
    const to = join(git.clone, '..', 'copy-14');

    await trusted.copy(to);
    expect(await realpath(join(to, '.git'))).not.toBe(await realpath(join(trustedPath(), '.git')));
    expect(await gitIn(to, 'rev-parse', `refs/remotes/origin/${git.base}`)).toBe(base);

    const next = await git.commitOnBase({ 'next.txt': 'next\n' });
    expect(await trusted.fetchBase()).toBe(next);
    await trusted.sendBase(to);
    expect(await gitIn(to, 'rev-parse', `refs/remotes/origin/${git.base}`)).toBe(next);
  });

  it('reads the base it last fetched with no fetch, and none before the first (#87)', async () => {
    expect(await trusted.readBase()).toBeNull();
    expect(existsSync(trustedPath())).toBe(false);
    const base = await trusted.fetchBase();
    await git.commitOnBase({ 'next.txt': 'next\n' });

    expect(await trusted.readBase()).toBe(base);
  });

  it("finds a run's commit off the base until the base holds its patch, merged or rebased (#87)", async () => {
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-off', { 'a.txt': 'a\n' });
    const before = await trusted.fetchBase();
    expect(await trusted.offBase(own.clone, before, sha)).toBe(true);

    // A person rebases it onto a base that moved on: another sha, the same patch.
    await git.commitOnBase({ 'next.txt': 'next\n' });
    const rebased = await git.commit(`origin/${git.base}`, { 'a.txt': 'a\n' });
    await git.git('push', '--quiet', 'origin', `${rebased}:refs/heads/${git.base}`);
    const after = await trusted.fetchBase();
    expect(after).toBe(rebased);

    // The run's clone never fetched the new base: the trusted clone's objects stand in.
    expect(await gitIn(own.clone, 'cat-file', '-t', after).catch(() => 'missing')).toBe('missing');
    expect(await trusted.offBase(own.clone, after, sha)).toBe(false);
    expect(await gitIn(own.clone, 'cat-file', '-t', after).catch(() => 'missing')).toBe('missing');
  });

  it('gives a person the command that exports a commit of it', () => {
    expect(trusted.exportCommand('a'.repeat(40))).toBe(
      `GIT_NO_REPLACE_OBJECTS=1 git -C ${trustedPath()} archive ${'a'.repeat(40)}`,
    );
  });
});

/** Locks that count how often each name is asked for, and hold it as MemoryLocks do. */
const countingLocks = () => {
  const inner = new MemoryLocks();
  const held: string[] = [];
  const locks: Locks = {
    take: (name) => inner.take(name),
    hold: (name, use) => {
      held.push(name);
      return inner.hold(name, use);
    },
  };
  return { locks, held };
};

describe("TrustedClone's own lock (jhancarlosmj/conductor#14)", () => {
  /** What each operation is called with, on the clone or on a tx, once `ready` set the fixture up. */
  interface Case {
    readonly ready: () => Promise<{
      base: string;
      sha: string;
      run: { path: string; sha: string };
    }>;
    readonly call: (
      on: TrustedOperations,
      at: { base: string; sha: string; run: { path: string; sha: string } },
    ) => Promise<unknown>;
  }
  const copyTo = () => join(git.clone, '..', 'copy-lock');
  const ready = async () => {
    const base = await trusted.fetchBase();
    const sha = await agentCommit('agent/14-x', { 'a.txt': 'a\n' });
    return { base, sha, run: await runCloneWithCommit() };
  };
  const CASES: Record<string, Case> = {
    fetchBase: { ready, call: (on) => on.fetchBase() },
    lastBase: { ready, call: (on) => on.lastBase() },
    fetchCommit: { ready, call: (on, { sha }) => on.fetchCommit(sha) },
    receive: { ready, call: (on, { run }) => on.receive(7, run.sha, run.path) },
    forget: { ready, call: (on) => on.forget(7) },
    readFile: { ready, call: (on, { sha }) => on.readFile(sha, 'a.txt') },
    hasFile: { ready, call: (on, { sha }) => on.hasFile(sha, 'a.txt') },
    listFiles: { ready, call: (on, { sha }) => on.listFiles(sha) },
    changedFiles: { ready, call: (on, { base, sha }) => on.changedFiles(base, sha) },
    touchedFiles: { ready, call: (on, { base, sha }) => on.touchedFiles(base, sha) },
    commits: { ready, call: (on, { base, sha }) => on.commits(base, sha) },
    standing: { ready, call: (on, { sha }) => on.standing(sha) },
    remoteTip: { ready, call: (on) => on.remoteTip('agent/14-x') },
    commitFiles: {
      ready,
      call: (on, { base }) => on.commitFiles(base, { 'b.txt': 'b\n' }, 'Add b'),
    },
    push: { ready, call: (on, { sha }) => on.push('agent/14-x', sha) },
    fastForwardBase: { ready, call: (on, { sha }) => on.fastForwardBase(sha) },
    deleteRemoteBranch: {
      ready: async () => {
        const at = await ready();
        await trusted.push('agent/14-x', at.sha);
        return at;
      },
      call: (on) => on.deleteRemoteBranch('agent/14-x'),
    },
    copy: { ready, call: (on) => on.copy(copyTo()) },
    sendBase: {
      ready: async () => {
        const at = await ready();
        await trusted.copy(copyTo());
        return at;
      },
      call: (on) => on.sendBase(copyTo()),
    },
  };

  it('has a case for every operation the clone offers', () => {
    // The two reads the dry run makes take no lock, as it takes none (#87).
    const unlocked = ['readBase', 'offBase'];
    const offered = Object.getOwnPropertyNames(TrustedClone.prototype).filter(
      (name) =>
        ![
          'constructor',
          'exclusive',
          'exportCommand',
          'diffCommand',
          'pushCommand',
          ...unlocked,
        ].includes(name),
    );
    expect(offered.sort()).toEqual(Object.keys(CASES).sort());
  });

  it("reads the base it holds and judges a run's commit against it with no lock at all (#87)", async () => {
    const base = await trusted.fetchBase();
    const own = await ownClone6();
    const sha = await own.commitOnBranch('agent/6-lockless', { 'a.txt': 'a\n' });
    const { clone, held } = counted();

    expect(await clone.readBase()).toBe(base);
    expect(await clone.offBase(own.clone, base, sha)).toBe(true);
    expect(await clone.offBase(own.clone, base, base)).toBe(false);
    expect(held).toEqual([]);
  });

  /** A trusted clone at the fixture's path whose locks count each name asked for. */
  const counted = () => {
    const { locks, held } = countingLocks();
    const clone = new TrustedClone({
      path: trustedPath(),
      clonePath: git.clone,
      baseBranch: git.base,
      locks,
    });
    return { clone, held };
  };

  it.each(Object.entries(CASES))(
    "%s holds the clone's lock exactly once",
    async (_, { ready, call }) => {
      const at = await ready();
      const { clone, held } = counted();

      await call(clone, at);

      expect(held).toEqual([CLONE_LOCK]);
    },
  );

  it.each(Object.entries(CASES))(
    "%s on a tx never asks for the clone's lock again",
    async (_, { ready, call }) => {
      const at = await ready();
      const { clone, held } = counted();

      await clone.exclusive((tx) => call(tx, at).then(() => undefined));

      expect(held).toEqual([CLONE_LOCK]);
    },
  );

  it("waits for the clone's lock while another holds it", async () => {
    const locks = new MemoryLocks();
    const clone = new TrustedClone({
      path: trustedPath(),
      clonePath: git.clone,
      baseBranch: git.base,
      locks,
    });
    const release = await locks.take(CLONE_LOCK);
    let done = false;
    const fetch = clone.fetchBase().then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(done).toBe(false);

    await release?.();
    await fetch;
    expect(done).toBe(true);
  });
});

describe('TrustedClone.exclusive (jhancarlosmj/conductor#14)', () => {
  const counted = () => {
    const { locks, held } = countingLocks();
    const clone = new TrustedClone({
      path: trustedPath(),
      clonePath: git.clone,
      baseBranch: git.base,
      locks,
    });
    return { clone, held };
  };

  it("holds the clone's lock once for every step, and no step of tx asks for it again", async () => {
    const { clone, held } = counted();
    const to = join(git.clone, '..', 'copy-exclusive');

    const base = await clone.exclusive(async (tx) => {
      const fetched = await tx.fetchBase();
      expect(await tx.lastBase()).toBe(fetched);
      await tx.fetchCommit(fetched);
      expect(await tx.readFile(fetched, AGENTS)).toBe(REAL);
      await tx.copy(to);
      await tx.sendBase(to);
      return fetched;
    });

    expect(held).toEqual([CLONE_LOCK]);
    expect(await gitIn(to, 'rev-parse', `refs/remotes/origin/${git.base}`)).toBe(base);
  });

  it('frees the lock when a step throws', async () => {
    const { clone } = counted();
    const locks = new MemoryLocks();
    const failing = new TrustedClone({
      path: trustedPath(),
      clonePath: git.clone,
      baseBranch: git.base,
      locks,
    });

    await expect(
      failing.exclusive(async (tx) => {
        await tx.fetchBase();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const release = await locks.take(CLONE_LOCK);
    expect(release).not.toBeNull();
    await release?.();
    expect(await clone.lastBase()).toMatch(/^[0-9a-f]{40}$/);
  });

  it('keeps the lock until a step it was not told to wait for has ended, then throws', async () => {
    const locks = new MemoryLocks();
    const clone = new TrustedClone({
      path: trustedPath(),
      clonePath: git.clone,
      baseBranch: git.base,
      locks,
    });
    let finished = false;

    await expect(
      clone.exclusive(async (tx) => {
        void tx.fetchBase().then(() => {
          finished = true;
        });
      }),
    ).rejects.toThrow('1 step of an exclusive of the trusted clone was not awaited');

    expect(finished).toBe(true);
    const release = await locks.take(CLONE_LOCK);
    expect(release).not.toBeNull();
    await release?.();
  });

  it('gives the error of use itself before a step it was not told to wait for', async () => {
    const { clone } = counted();

    await expect(
      clone.exclusive(async (tx) => {
        void tx.fetchBase();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('refuses every use of tx once exclusive has returned', async () => {
    const { clone } = counted();
    let kept: TrustedOperations | undefined;
    await clone.exclusive(async (tx) => {
      kept = tx;
      await tx.fetchBase();
    });

    await expect(kept!.lastBase()).rejects.toThrow('used after its exclusive ended');
    await expect(kept!.readFile('a'.repeat(40), AGENTS)).rejects.toThrow(
      'used after its exclusive ended',
    );
  });
});

/** A clone of origin as an agent's run has one (ADR 0006), with a commit of the agent's on `branch`. */
const runCloneWithCommit = async (branch = 'agent/7-x') => {
  const path = join(git.clone, '..', `run-${branch.replaceAll('/', '-')}`);
  await run('git', ['clone', '--quiet', git.origin, path], { env: ENV });
  await gitIn(path, 'checkout', '--quiet', '-b', branch, `origin/${git.base}`);
  await writeFile(join(path, 'a.txt'), 'agent\n');
  await gitIn(path, 'add', 'a.txt');
  await gitIn(path, 'commit', '--quiet', '--no-verify', '-m', 'Agent');
  return { path, sha: await gitIn(path, 'rev-parse', 'HEAD') };
};

describe('TrustedClone.receive (jhancarlosmj/conductor#7)', () => {
  it("takes the agent's commit from its run's clone, which the project's clone never held", async () => {
    await trusted.fetchBase();
    const agent = await runCloneWithCommit();

    await expect(trusted.fetchCommit(agent.sha)).rejects.toThrow(
      `${agent.sha} is not in the trusted clone`,
    );
    await trusted.receive(7, agent.sha, agent.path);

    expect(await trustedGit('show', `${agent.sha}:a.txt`)).toBe('agent\n');
  });

  it("refuses a commit an object of whose the run's clone rewrote, and keeps nothing of it", async () => {
    await trusted.fetchBase();
    const agent = await runCloneWithCommit();
    const blob = await gitIn(agent.path, 'rev-parse', `${agent.sha}:a.txt`);
    await writeFile(join(agent.path, 'other.txt'), 'forged\n');
    const other = await gitIn(agent.path, 'hash-object', '-w', 'other.txt');
    const file = (oid: string) =>
      join(agent.path, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    // A loose object of the clone rewritten in place, as the agent can from its sandbox.
    await chmod(file(blob), 0o644);
    await copyFile(file(other), file(blob));

    await expect(trusted.receive(7, agent.sha, agent.path)).rejects.toThrow(
      `${agent.sha} did not come intact from the run's clone`,
    );
    await expect(trustedGit('cat-file', '-e', `${agent.sha}^{commit}`)).rejects.toThrow();
    await expect(
      trustedGit('rev-parse', '--verify', '--quiet', 'refs/conductor/tickets/7'),
    ).rejects.toThrow();
  });

  it('keeps a received commit through the daily gc, until the ticket is forgotten', async () => {
    await trusted.fetchBase();
    const agent = await runCloneWithCommit();
    await trusted.receive(7, agent.sha, agent.path);
    const stamp = join(trustedPath(), '.git', 'conductor-gc');
    const longAgo = () => new Date(Date.now() - (GC_EVERY_HOURS + 1) * 3_600_000);
    await utimes(stamp, longAgo(), longAgo());

    await trusted.fetchBase();
    expect(await trustedGit('show', `${agent.sha}:a.txt`)).toBe('agent\n');

    await trusted.forget(7);
    await utimes(stamp, longAgo(), longAgo());
    await trusted.fetchBase();
    await expect(trustedGit('cat-file', '-e', `${agent.sha}^{commit}`)).rejects.toThrow();
  });

  it('refuses anything but a sha and a ticket number, so no option reaches the fetch or a ref', async () => {
    await expect(trusted.receive(7, '--upload-pack=touch /tmp/x', git.clone)).rejects.toThrow(
      'is not a sha',
    );
    await expect(trusted.receive(Number.NaN, 'a'.repeat(40), git.clone)).rejects.toThrow(
      'is not a ticket',
    );
  });
});
