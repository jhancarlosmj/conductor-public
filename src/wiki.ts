// The wiki's dedicated clone. The agent cannot see the wiki, so its
// closing report carries a patch, which the Conductor applies after the merge
// in a commit that cites the ticket. The patch is applied to a private index
// on top of the fetched origin branch, never to a checkout, and only plain
// files under the project's wiki paths may change: the wiki also holds
// instructions that a person's sessions read.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import type { WikiConfig } from './config.ts';
import {
  hostGit,
  hostPush,
  ORIGIN_PUSH,
  ownClone,
  type HostGitOptions,
  type PushTo,
} from './host-git.ts';
import { baseFetchArgs, fetchedBase } from './shared-clone.ts';

export interface Wiki {
  /** Commit `patch` on the wiki's branch with `message`, push it, and return the new sha. */
  apply(patch: string, message: string): Promise<string>;
}

/** A patch that does not apply, or changes what it may not. */
export class WikiPatchError extends Error {
  override name = 'WikiPatchError';
}

const REGULAR_FILE = '100644';
const DELETED = '000000';

export class GitWiki implements Wiki {
  private readonly config: WikiConfig;
  private readonly env: NodeJS.ProcessEnv;
  private readonly pushTo: PushTo;

  /**
   * `pushTo` says where the push goes: as the Conductor's GitHub App in a
   * tick (ADR 0019), to the clone's origin when left out, as a test does.
   */
  constructor(
    config: WikiConfig,
    env: NodeJS.ProcessEnv = process.env,
    pushTo: PushTo = ORIGIN_PUSH,
  ) {
    this.config = config;
    this.env = env;
    this.pushTo = pushTo;
  }

  /** How each git command of the wiki runs: with its env, never tried again. */
  private options(extraEnv: NodeJS.ProcessEnv = {}, input?: string): HostGitOptions {
    return {
      env: { ...this.env, ...extraEnv },
      retry: false,
      ...(input === undefined ? {} : { input }),
    };
  }

  private git(args: string[], extraEnv: NodeJS.ProcessEnv = {}, input?: string): Promise<string> {
    return hostGit(ownClone(this.config.clonePath), args, this.options(extraEnv, input));
  }

  /** Push `refspec` to where the wiki's pushes go (hostPush). */
  private push(refspec: string): Promise<void> {
    return hostPush(ownClone(this.config.clonePath), this.pushTo, [], refspec, this.options());
  }

  async apply(patch: string, message: string): Promise<string> {
    const { branch } = this.config;
    // The sha the fetch itself reports, never FETCH_HEAD or another ref read after it.
    const base = fetchedBase(await this.git(baseFetchArgs(branch)), branch);

    const gitDir = (await this.git(['rev-parse', '--absolute-git-dir'])).trim();
    const index = join(gitDir, `conductor-wiki-index-${process.pid}-${Date.now()}`);
    const withIndex = { GIT_INDEX_FILE: index };
    try {
      await this.git(['read-tree', base], withIndex);
      try {
        await this.git(['apply', '--cached', '--whitespace=nowarn', '-'], withIndex, patch);
      } catch (error) {
        throw new WikiPatchError(
          `the patch does not apply to origin/${branch}: ${(error as Error).message}`,
        );
      }
      const tree = (await this.git(['write-tree'], withIndex)).trim();
      this.checkChanges(await this.git(['diff-tree', '-r', '--no-renames', '-z', base, tree]));

      const sha = (
        await this.git(['commit-tree', tree, '-p', base, '-F', '-'], {}, `${message}\n`)
      ).trim();
      // No force: a wiki that moved since the fetch refuses, and nothing is lost.
      await this.push(`${sha}:refs/heads/${branch}`);
      return sha;
    } finally {
      await rm(index, { force: true });
    }
  }

  /** Refuse a change outside the wiki paths, or to anything but a plain file. */
  private checkChanges(raw: string): void {
    // -z raw output: ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0", repeated.
    const fields = raw.split('\0').filter(Boolean);
    if (fields.length === 0) throw new WikiPatchError('the patch changes nothing');
    const refused: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [, newMode = ''] = (fields[i] ?? '').slice(1).split(' ');
      const path = fields[i + 1] ?? '';
      const inside = this.config.paths.some((glob) => matchesGlob(path, glob));
      if (!inside) refused.push(`${path} (outside ${this.config.paths.join(', ')})`);
      else if (newMode !== REGULAR_FILE && newMode !== DELETED) {
        refused.push(`${path} (mode ${newMode}, not a plain file)`);
      }
    }
    if (refused.length) {
      throw new WikiPatchError(`the patch changes what it may not: ${refused.join('; ')}`);
    }
  }
}
