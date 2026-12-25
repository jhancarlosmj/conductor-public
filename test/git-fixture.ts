// A real git origin and dedicated clone in a temporary directory, for tests
// that exercise what the Conductor reads from `origin/<base>` and pushes back.
// Commits are written with plumbing, so no checkout and no user hooks run.
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runCloneDir } from '../src/host-files.ts';

const run = promisify(execFile);

// Isolated from the user's git configuration (signing, hooks, default branch),
// and with no automatic maintenance, which git runs in the background after a
// fetch or a commit, and whose worktree prune would follow the links the tests
// plant in .git/worktrees while they run.
export const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_AUTHOR_NAME: 'Agent',
  GIT_AUTHOR_EMAIL: 'agent@example.com',
  GIT_COMMITTER_NAME: 'Agent',
  GIT_COMMITTER_EMAIL: 'agent@example.com',
};

export interface CommitOptions {
  readonly message?: string;
  readonly author?: { readonly name: string; readonly email: string };
}

/** A file's content, a symbolic link to `link`, or null to take the path out. */
export type FixtureFile = string | { readonly link: string } | null;

export class GitFixture {
  readonly origin: string;
  readonly clone: string;
  readonly base: string;

  private constructor(origin: string, clone: string, base: string) {
    this.origin = origin;
    this.clone = clone;
    this.base = base;
  }

  /** A bare origin whose `base` branch holds `files`, and a clone of it. */
  static async create(files: Record<string, string>, base = 'develop'): Promise<GitFixture> {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-git-'));
    const origin = join(dir, 'origin.git');
    const clone = join(dir, 'clone');
    await run('git', ['init', '--quiet', '--bare', `--initial-branch=${base}`, origin], {
      env: ENV,
    });
    // Every ref update origin accepts, as "<old> <new> <ref>" lines.
    const hook = join(origin, 'hooks', 'post-receive');
    await writeFile(hook, `#!/bin/sh\ncat >> "${join(origin, 'received.log')}"\n`);
    await chmod(hook, 0o755);
    await run('git', ['clone', '--quiet', origin, clone], { env: ENV });
    const fixture = new GitFixture(origin, clone, base);
    const sha = await fixture.commit(null, files, { message: 'Initial commit' });
    await fixture.git('push', '--quiet', 'origin', `${sha}:refs/heads/${base}`);
    await fixture.git('fetch', '--quiet', 'origin');
    return fixture;
  }

  /**
   * `ticket`'s own clone (ADR 0006), where its agent commits, as a fixture of
   * its own: made the first time, with origin's base fetched into it each
   * time, as the Conductor sends it before each run. Its objects are loose,
   * as an agent's own commits are.
   */
  async runClone(ticket: number): Promise<GitFixture> {
    const path = runCloneDir(this.clone, ticket);
    const made = await stat(path).catch(() => null);
    if (!made) {
      await run('git', ['init', '--quiet', `--initial-branch=${this.base}`, path], { env: ENV });
      await run('git', ['-C', path, 'remote', 'add', 'origin', this.origin], { env: ENV });
    }
    await run('git', ['-C', path, 'fetch', '--quiet', 'origin'], { env: ENV });
    return new GitFixture(this.origin, path, this.base);
  }

  async git(...args: string[]): Promise<string> {
    return (await run('git', ['-C', this.clone, ...args], { env: ENV })).stdout.trim();
  }

  /**
   * Commit `files` on top of `parent` (a ref or sha, null for a root commit)
   * without touching any checkout, and return the new sha.
   */
  async commit(
    parent: string | null,
    files: Record<string, FixtureFile>,
    { message = 'Change', author }: CommitOptions = {},
  ): Promise<string> {
    const index = join(this.clone, '.git', `fixture-index-${process.hrtime.bigint()}`);
    const env = {
      ...ENV,
      GIT_INDEX_FILE: index,
      ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email } : {}),
    };
    const git = async (...args: string[]) =>
      (await run('git', ['-C', this.clone, ...args], { env })).stdout.trim();
    if (parent) await git('read-tree', parent);
    for (const [path, file] of Object.entries(files)) {
      if (file === null) {
        await git('update-index', '--force-remove', path);
        continue;
      }
      const content = typeof file === 'string' ? file : file.link;
      const mode = typeof file === 'string' ? '100644' : '120000';
      const blob = (
        await new Promise<string>((resolve, reject) => {
          const child = execFile(
            'git',
            ['-C', this.clone, 'hash-object', '-w', '--stdin'],
            { env },
            (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
          );
          child.stdin?.end(content);
        })
      ).trim();
      await git('update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`);
    }
    const tree = await git('write-tree');
    const args = ['commit-tree', '--no-gpg-sign', tree, '-m', message];
    if (parent) args.push('-p', parent);
    const sha = await git(...args);
    await run('rm', ['-f', index]);
    return sha;
  }

  /** Commit on a local branch of the clone, as an agent does, and move the branch. */
  async commitOnBranch(
    branch: string,
    files: Record<string, FixtureFile>,
    options?: CommitOptions,
  ): Promise<string> {
    const tip = await this.tip(branch);
    const sha = await this.commit(tip ?? `origin/${this.base}`, files, options);
    await this.git('update-ref', `refs/heads/${branch}`, sha);
    return sha;
  }

  /** Advance the base branch on origin, as a merged change elsewhere does. */
  async commitOnBase(files: Record<string, string>): Promise<string> {
    const sha = await this.commit(`origin/${this.base}`, files, { message: 'Base change' });
    await this.git('push', '--quiet', 'origin', `${sha}:refs/heads/${this.base}`);
    return sha;
  }

  /**
   * Rewrite the loose object `sha` in the clone, in place, with the bytes of
   * the loose object `content`, as an agent can from its sandbox: git then
   * reads `content`'s object wherever it reads `sha`, without checking its hash.
   */
  async rewriteObject(sha: string, content: string): Promise<void> {
    const file = (oid: string) =>
      join(this.clone, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    await chmod(file(sha), 0o644);
    await copyFile(file(content), file(sha));
  }

  async tip(branch: string): Promise<string | null> {
    try {
      return await this.git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    } catch {
      return null;
    }
  }

  /** What was pushed to origin, oldest first, leaving out the base branch and deletions. */
  async pushes(): Promise<{ ref: string; sha: string }[]> {
    const log = await readFile(join(this.origin, 'received.log'), 'utf8').catch(() => '');
    return log
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' '))
      .filter(([, sha, ref]) => !/^0+$/.test(sha ?? '') && ref !== `refs/heads/${this.base}`)
      .map(([, sha = '', ref = '']) => ({ ref, sha }));
  }

  /** The sha of `branch` on origin, or null when origin has no such branch. */
  async originTip(branch: string): Promise<string | null> {
    const out = (
      await run(
        'git',
        ['-C', this.origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
        {
          env: ENV,
        },
      ).catch(() => ({ stdout: '' }))
    ).stdout.trim();
    return out || null;
  }
}
