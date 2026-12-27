// The git dir of the clone a sandbox runs in (jhancarlosmj/conductor#6, ADR
// 0005, ADR 0006). seatbelt() lets a sandbox write the whole git dir of the
// clone it runs on, but its config, hooks and info, and a link an agent
// leaves in it makes the host write through it. A link is refused before
// every command of the host (host-git.ts), but an agent running beside it
// could put one back in between. So what an agent's commit never needs is
// read-only to every sandbox: the files git opens and writes through a link,
// and the folders the fetches of the host write to. No commit needs them: the
// clone's config, which no sandbox may write, starts no reflog. Each must
// exist for seatbelt() to protect it, so they are made first. What an agent
// must write, its branch's ref and the loose objects of its commits, the host
// walks before each command, and no fetch of the host writes there. Its
// .git/worktrees is the run's own: no other run and no command of the host
// reads it (ADR 0006); a sandbox that works on the clone's own checkout never
// needs it, so it is read-only to that one, as Sandcastle's setup reads it. A sandbox that works on the clone's own checkout, as
// the agent's and the reviewers' do, writes HEAD and ORIG_HEAD too, to
// switch branches and rebase: the host writes neither once a sandbox has seen
// the clone, and walks the git dir before each command.
import type { MountConfig } from '@ai-hero/sandcastle';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertPlainGitDir } from './safe-git-dir.ts';

/**
 * The files of the git dir no sandbox may write: those git opens and writes,
 * or appends to, through a link, and HEAD and packed-refs, which every command
 * reads and an agent could turn into a FIFO.
 */
const PROTECTED_FILES = ['FETCH_HEAD', 'ORIG_HEAD', 'HEAD', 'packed-refs'] as const;

/**
 * The folders of the git dir no sandbox may write: the reflogs, where the
 * fetches of the host write their packs and their refs, and objects/info,
 * whose alternates would let a read take objects from any repository.
 * Protecting them also keeps refs and objects from being moved aside.
 */
const PROTECTED_FOLDERS = [
  'logs',
  join('objects', 'pack'),
  join('objects', 'info'),
  join('refs', 'remotes'),
  join('refs', 'tags'),
] as const;

/** The files a checkout writes as it moves: the clone's own, for a sandbox that works on it. */
const CHECKOUT_FILES: readonly string[] = ['HEAD', 'ORIG_HEAD'];

/**
 * The folders no sandbox that works on the clone's own checkout needs, made
 * empty first: Sandcastle's own setup reads every entry of .git/worktrees,
 * and writes in each, following a link a process an agent left behind could
 * put there (second review of jhancarlosmj/conductor#7). A sandbox that
 * makes a worktree of its own needs it.
 */
const OWN_CHECKOUT_FOLDERS: readonly string[] = ['worktrees'];

export interface ProtectedGitPathsOptions {
  /** For a sandbox that works on the clone's own checkout: HEAD and ORIG_HEAD stay writable. */
  readonly ownCheckout?: boolean;
  /**
   * The git dir as the sandbox will find it, when the clone moves there only
   * as its sandbox starts (run-clones.ts); `gitDir` by default.
   */
  readonly mountedAt?: string;
}

/**
 * Make the paths of `gitDir` no sandbox may write, those missing, and give
 * them as read-only mounts for seatbelt(), at `mountedAt`; with
 * `ownCheckout`, but HEAD and ORIG_HEAD, and with .git/worktrees. Refuses a git dir with anything but
 * plain files and folders in it, which would be written through.
 */
export const protectedGitPaths = async (
  gitDir: string,
  { ownCheckout = false, mountedAt = gitDir }: ProtectedGitPathsOptions = {},
): Promise<MountConfig[]> => {
  // A sandbox mounts only a clone the host made, a run's or a copy of the trusted one.
  await assertPlainGitDir(gitDir, 'run');
  const files = PROTECTED_FILES.filter((file) => !ownCheckout || !CHECKOUT_FILES.includes(file));
  for (const file of files) {
    await writeFile(join(gitDir, file), '', { flag: 'a' });
  }
  const folders = [...PROTECTED_FOLDERS, ...(ownCheckout ? OWN_CHECKOUT_FOLDERS : [])];
  for (const folder of folders) await mkdir(join(gitDir, folder), { recursive: true });
  return [...files, ...folders]
    .map((name) => join(mountedAt, name))
    .map((path) => ({ hostPath: path, sandboxPath: path, readonly: true }));
};
