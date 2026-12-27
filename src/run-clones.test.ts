// Each ticket's agent works in a clone of its own (ADR 0006,
// jhancarlosmj/conductor#7), against a real origin, project's clone and
// trusted clone in a temporary directory.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it } from 'vitest';
import { ENV, GitFixture, type FixtureFile } from '../test/git-fixture.ts';
import { PLANT_SUBMODULE } from '../test/plant-submodule.ts';
import { runCloneDir, runExposedDir } from './host-files.ts';
import { UnsafeGitDirError } from './safe-git-dir.ts';
import { CLONE_LOCK, MemoryLocks, type Locks } from './lock.ts';
import { ProjectAgentClones, RunClones } from './run-clones.ts';
import { TrustedClone } from './trusted-clone.ts';

const run = promisify(execFile);
const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN=abc\n';

let git: GitFixture;
let trusted: TrustedClone;
let clones: RunClones;

/** Where the trusted clone lives in the fixture. */
const trustedPath = () => join(git.clone, '.sandcastle', 'trusted');

beforeEach(async () => {
  git = await GitFixture.create({ 'README.md': 'demo\n' });
  await mkdir(join(git.clone, '.sandcastle'), { recursive: true });
  await writeFile(join(git.clone, '.sandcastle', '.env'), TOKEN);
  await writeFile(join(git.clone, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
  await chmod(join(git.clone, '.git', 'hooks', 'pre-commit'), 0o755);
  trusted = new TrustedClone({
    path: join(git.clone, '.sandcastle', 'trusted'),
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
  });
  clones = new RunClones({ clonePath: git.clone, baseBranch: git.base });
});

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

/** `ticket`'s clone opened as the agent's site opens it, in one exclusive of the trusted clone. */
const openClone = (ticket: number, branch: string, base: string) =>
  trusted.exclusive((tx) => clones.open(ticket, branch, base, tx));

/** git in `repo`, with the fixture's isolated configuration. */
const gitIn = async (repo: string, ...args: string[]) =>
  (await run('git', ['-C', repo, ...args], { env: ENV })).stdout.trim();

/**
 * Commit `files` in the clone at `path`, on the branch it has checked out,
 * with each file in its checkout too, as an agent does in its sandbox.
 */
const agentCommitsIn = async (path: string, files: Record<string, FixtureFile>) => {
  for (const [name, file] of Object.entries(files)) {
    const at = join(path, name);
    await run('rm', ['-rf', at]);
    if (file === null) continue;
    await mkdir(dirname(at), { recursive: true });
    if (typeof file === 'string') await writeFile(at, file);
    else await symlink(file.link, at);
  }
  await gitIn(path, 'add', '--all', '--force', '--', ...Object.keys(files));
  await gitIn(path, 'commit', '--quiet', '--no-verify', '-m', 'Agent');
  return gitIn(path, 'rev-parse', 'HEAD');
};

describe('RunClones.open', () => {
  it('runs no hook of a submodule the agent planted in its clone, as it brings the base in (adversarial review of #7)', async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);
    const mark = join(git.clone, '..', 'HOOK-RAN');
    await run('/bin/sh', ['-c', PLANT_SUBMODULE, 'plant', mark], { cwd: path, env: ENV });
    const next = await git.commitOnBase({ 'b.txt': 'b\n' });
    await trusted.fetchBase();

    await expect(openClone(5, 'agent/5-x', next)).rejects.toMatchObject({
      kind: 'modules',
    });
    expect(existsSync(mark)).toBe(false);
  });

  it("makes the ticket's clone from the trusted clone, on its branch at the base, set up as a run needs", async () => {
    const base = await trusted.fetchBase();

    const path = await openClone(5, 'agent/5-x', base);

    expect(path).toBe(runCloneDir(git.clone, 5));
    expect(await gitIn(path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/agent/5-x');
    expect(await gitIn(path, 'rev-parse', 'HEAD')).toBe(base);
    expect(await gitIn(path, 'rev-parse', `refs/remotes/origin/${git.base}`)).toBe(base);
    expect(await readFile(join(path, 'README.md'), 'utf8')).toBe('demo\n');
    // The project's hooks and token, as Sandcastle and the agent's commits read them.
    expect(await readFile(join(path, '.git', 'hooks', 'pre-commit'), 'utf8')).toContain('exit 0');
    expect(await readFile(join(path, '.sandcastle', '.env'), 'utf8')).toBe(TOKEN);
    // No commit takes the token, and logs, read-only to the sandbox, is never written.
    expect(await gitIn(path, 'status', '--porcelain')).toBe('');
    expect(await gitIn(path, 'config', 'core.logAllRefUpdates')).toBe('false');
    expect(await gitIn(path, 'rev-parse', '--absolute-git-dir')).toBe(
      join(await gitIn(path, 'rev-parse', '--show-toplevel'), '.git'),
    );
  });

  it('keeps what the agent left between runs, work not committed and a rebase half done, and brings the new base', async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);
    await writeFile(join(path, 'dirty.txt'), 'not committed\n');
    await gitIn(path, 'checkout', '--quiet', '--detach');
    const newBase = await git.commitOnBase({ 'next.txt': 'next\n' });

    const again = await openClone(5, 'agent/5-x', await trusted.fetchBase());

    expect(again).toBe(path);
    expect(await readFile(join(path, 'dirty.txt'), 'utf8')).toBe('not committed\n');
    await expect(gitIn(path, 'symbolic-ref', '-q', 'HEAD')).rejects.toThrow();
    expect(await gitIn(path, 'rev-parse', `refs/remotes/origin/${git.base}`)).toBe(newBase);
    expect(await gitIn(path, 'cat-file', '-t', newBase)).toBe('commit');
  });

  it("starts a new clone's branch at the base, whatever the project's clone has on that branch (jhancarlosmj/conductor#18)", async () => {
    const base = await trusted.fetchBase();
    await git.commitOnBranch('agent/5-x', { 'a.txt': 'agent\n' });

    const path = await openClone(5, 'agent/5-x', base);

    expect(await gitIn(path, 'rev-parse', 'HEAD')).toBe(base);
    expect(await gitIn(path, 'rev-parse', 'refs/heads/agent/5-x')).toBe(base);
    expect(existsSync(join(path, 'a.txt'))).toBe(false);
  });

  it("gives no agent another ticket's commits that the trusted clone keeps", async () => {
    const base = await trusted.fetchBase();
    const other = await git.commitOnBranch('agent/4-y', { 'y.txt': 'y\n' });
    await trusted.receive(4, other, git.clone);

    const path = await openClone(5, 'agent/5-x', base);

    expect(await gitIn(path, 'for-each-ref', 'refs/conductor')).toBe('');
  });

  it('refuses a kept clone with a link in its git dir, and fetches nothing into it', async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);
    const victim = join(git.clone, '..', 'victim');
    await mkdir(victim);
    await symlink(victim, join(path, '.git', 'objects', 'pack', 'evil'));

    await expect(openClone(5, 'agent/5-x', base)).rejects.toThrow(UnsafeGitDirError);
  });

  it.each<[string, (outside: string) => Record<string, FixtureFile>]>([
    ['a key with no value', () => ({ '.sandcastle/.env': 'SSH_AUTH_SOCK=\n' })],
    ['a link to a file outside', (outside) => ({ '.sandcastle/.env': { link: outside } })],
    [
      'the folder as a link outside',
      (outside) => ({ '.sandcastle': { link: join(outside, '..') } }),
    ],
  ])(
    'gives a kept clone the token as a plain file of its own, over %s its agent committed and checked out (adversarial review of #8)',
    async (_, files) => {
      const base = await trusted.fetchBase();
      const outside = join(git.clone, '..', 'secrets');
      await writeFile(outside, 'CONDUCTOR_PROBE_LINKED=outside-secret\n');
      const path = await openClone(5, 'agent/5-x', base);
      const tip = await agentCommitsIn(path, files(outside));

      await openClone(5, 'agent/5-x', base);

      expect(await gitIn(path, 'rev-parse', 'HEAD')).toBe(tip);
      expect((await lstat(join(path, '.sandcastle'))).isDirectory()).toBe(true);
      const env = join(path, '.sandcastle', '.env');
      expect((await lstat(env)).isFile()).toBe(true);
      expect(await readFile(env, 'utf8')).toBe(TOKEN);
    },
  );

  it.each(['.\u017Fandcastle', '.sandca\uFB06le', '.SANDCASTLE'])(
    'gives a kept clone whose checkout holds %j an empty .sandcastle of its own but the token (second adversarial review of #8)',
    async (name) => {
      const base = await trusted.fetchBase();
      const path = await openClone(5, 'agent/5-x', base);
      // What the agent's own checkout holds once it ran: a link to a folder outside.
      const outside = join(git.clone, '..', 'victim');
      await mkdir(join(outside, 'keep'), { recursive: true });
      await run('rm', ['-rf', join(path, '.sandcastle')]);
      await mkdir(join(path, name));
      await symlink(outside, join(path, name, 'worktrees'));

      await openClone(5, 'agent/5-x', base);

      expect(await readdir(join(path, '.sandcastle'))).toEqual(['.env']);
      expect(existsSync(join(outside, 'keep'))).toBe(true);
    },
  );

  it('writes the token again without following a link the agent left in its place', async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);
    const victim = join(git.clone, '..', 'victim.txt');
    await writeFile(victim, 'keep\n');
    const env = join(path, '.sandcastle', '.env');
    await run('rm', ['-f', env]);
    await symlink(victim, env);

    await openClone(5, 'agent/5-x', base);

    expect(await readFile(victim, 'utf8')).toBe('keep\n');
    expect(await readFile(env, 'utf8')).toBe(TOKEN);
    await expect(readlink(env)).rejects.toThrow();
  });
});

describe('RunClones.remove', () => {
  it("removes the ticket's clone, whatever the agent did to it", async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);
    await writeFile(join(path, 'locked.txt'), 'x\n');
    await run('chflags', ['uchg', join(path, 'locked.txt')]);

    await clones.remove(5);

    expect(existsSync(path)).toBe(false);
  });

  it('removes nothing when the ticket has no clone', async () => {
    await clones.remove(5);
  });
});

describe('RunClones.expose and withdraw (adversarial review of #7)', () => {
  /** Run `use` with `ticket`'s clone exposed, and withdraw it whatever happens, as a run site does. */
  const whileExposed = async <T>(ticket: number, use: (path: string) => Promise<T>) => {
    const at = await clones.expose(ticket);
    try {
      return await use(at);
    } finally {
      await clones.withdraw(ticket);
    }
  };

  it('keeps the clone where no sandbox may write, and moves it to its sandbox path only while the sandbox runs', async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);
    const exposed = clones.exposedPath(5);
    expect(exposed).toBe(runExposedDir(git.clone, 5));
    expect(existsSync(exposed)).toBe(false);

    const seen = await whileExposed(5, async (at) => {
      expect(existsSync(path)).toBe(false);
      return readFile(join(at, 'README.md'), 'utf8');
    });

    expect(seen).toBe('demo\n');
    expect(existsSync(exposed)).toBe(false);
    expect(await gitIn(path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/agent/5-x');
  });

  it('moves the clone back when the run fails', async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);

    await expect(
      whileExposed(5, async () => {
        throw new Error('seatbelt failed');
      }),
    ).rejects.toThrow('seatbelt failed');

    expect(existsSync(path)).toBe(true);
    expect(existsSync(clones.exposedPath(5))).toBe(false);
  });

  it.each([
    ['made immutable', ['/usr/bin/chflags', 'uchg']],
    ['listed so that it may not be deleted', ['/bin/chmod', '+a', 'everyone deny delete']],
    ['closed to its owner', ['/bin/chmod', '000']],
  ])(
    'moves the clone back when its agent left its folder %s, and opens it again',
    async (_, [command, ...args]) => {
      const base = await trusted.fetchBase();
      const path = await openClone(5, 'agent/5-x', base);

      await whileExposed(5, async (at) => {
        await run(command!, [...args, at]);
      });

      expect(existsSync(clones.exposedPath(5))).toBe(false);
      expect(await openClone(5, 'agent/5-x', base)).toBe(path);
      const again = await whileExposed(5, async (at) => readFile(join(at, 'README.md'), 'utf8'));
      expect(again).toBe('demo\n');
    },
  );

  it('brings back a clone a tick that died left where its sandbox ran, with the work in it', async () => {
    const base = await trusted.fetchBase();
    const path = await openClone(5, 'agent/5-x', base);
    await writeFile(join(path, 'wip.txt'), 'not committed\n');
    await rename(path, clones.exposedPath(5));

    expect(await openClone(5, 'agent/5-x', base)).toBe(path);

    expect(await readFile(join(path, 'wip.txt'), 'utf8')).toBe('not committed\n');
    expect(existsSync(clones.exposedPath(5))).toBe(false);
  });

  it('refuses a clone where it stays and another where its sandbox ran: neither is taken for the other', async () => {
    const base = await trusted.fetchBase();
    await openClone(5, 'agent/5-x', base);
    await mkdir(clones.exposedPath(5));

    await expect(openClone(5, 'agent/5-x', base)).rejects.toThrow(
      /not a clone the Conductor moved/,
    );
  });
});

describe('ProjectAgentClones', () => {
  const agentClones = (locks?: Locks) =>
    new ProjectAgentClones({
      trusted: locks
        ? new TrustedClone({
            path: trustedPath(),
            clonePath: git.clone,
            baseBranch: git.base,
            locks,
          })
        : trusted,
      clones,
    });

  it("opens the ticket's clone under the clone's lock, at the base origin gave", async () => {
    const events: string[] = [];
    const base = await git.git('rev-parse', `origin/${git.base}`);

    const clone = await agentClones(recordingLocks(events)).open(5, 'agent/5-x');

    expect(clone).toMatchObject({ path: runCloneDir(git.clone, 5), base, tip: base, start: base });
    expect(events).toEqual([`hold ${CLONE_LOCK}`, `free ${CLONE_LOCK}`]);
  });

  it("gives the commits on the ticket's branch since the run started, oldest first, though HEAD was detached", async () => {
    const opened = await agentClones().open(5, 'agent/5-x');
    await writeFile(join(opened.path, 'a.txt'), 'a\n');
    await gitIn(opened.path, 'add', 'a.txt');
    await gitIn(opened.path, 'commit', '--quiet', '--no-verify', '-m', 'A');
    const a = await gitIn(opened.path, 'rev-parse', 'HEAD');
    await gitIn(opened.path, 'checkout', '--quiet', '--detach');
    const again = await agentClones().open(5, 'agent/5-x');
    // The agent finishes what it left half done, back on its branch.
    await gitIn(again.path, 'checkout', '--quiet', 'agent/5-x');
    await writeFile(join(again.path, 'b.txt'), 'b\n');
    await gitIn(again.path, 'add', 'b.txt');
    await gitIn(again.path, 'commit', '--quiet', '--no-verify', '-m', 'B');

    expect(again).toMatchObject({ tip: a, start: a });
    expect(await again.commits()).toEqual([await gitIn(again.path, 'rev-parse', 'HEAD')]);
  });

  it("takes the branch's tip into the trusted clone before the run, so the ignored files are judged at it", async () => {
    const opened = await agentClones().open(5, 'agent/5-x');
    await writeFile(join(opened.path, 'a.txt'), 'a\n');
    await gitIn(opened.path, 'add', 'a.txt');
    await gitIn(opened.path, 'commit', '--quiet', '--no-verify', '-m', 'A');
    const a = await gitIn(opened.path, 'rev-parse', 'HEAD');

    await agentClones().open(5, 'agent/5-x');

    expect(await trusted.readFile(a, 'a.txt')).toBe('a\n');
  });

  it('refuses a clone with a link in its git dir, rather than read no branch there', async () => {
    const opened = await agentClones().open(5, 'agent/5-x');
    await symlink(join(git.clone, '..'), join(opened.path, '.git', 'refs', 'heads', 'evil'));

    await expect(agentClones().open(5, 'agent/5-x')).rejects.toThrow(UnsafeGitDirError);
  });

  it('refuses a clone with a folder it cannot enter, rather than read no branch there (#86)', async () => {
    const opened = await agentClones().open(5, 'agent/5-x');
    const closed = join(opened.path, '.git', 'refs', 'heads', 'closed');
    await mkdir(closed);
    await writeFile(join(closed, 'a'), '');
    await chmod(closed, 0o600);
    try {
      await expect(opened.commits()).rejects.toThrow(UnsafeGitDirError);
    } finally {
      await chmod(closed, 0o755);
    }
  });
});
