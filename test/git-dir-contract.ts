// Which git dirs a git command of the host may run in (ADR 0005, ADR 0006):
// the one list of what is refused and what is not. Two walks decide it,
// assertPlainGitDir (src/safe-git-dir.ts) and bin/git, and the same cases run
// against both, so a rule added to one of them fails here until the other has
// it. A walk that differs on purpose says where, and why, as it runs them.
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { foldPath } from '../src/path-fold.ts';
import type { CloneKind } from '../src/safe-git-dir.ts';
import { ENV } from './git-fixture.ts';

const run = promisify(execFile);

/** Walks `gitDir`, and gives what it says as it refuses it, or null when it does not. */
export type Walk = (gitDir: string, kind: CloneKind) => Promise<string | null>;

interface Case {
  readonly name: string;
  /** What is done to the git dir `git init` made. */
  readonly plant: (gitDir: string) => Promise<unknown>;
  /** The path refused, from the git dir, '' for the git dir itself; with none, the git dir is not refused. */
  readonly refused?: string;
  /** A run's clone unless it says the project's. */
  readonly kind?: CloneKind;
  /** The name of the folder the clone lies under. */
  readonly under?: string;
}

const file = (name: string, text = '') => ({
  plant: async (gitDir: string) => {
    await mkdir(join(gitDir, name, '..'), { recursive: true });
    await writeFile(join(gitDir, name), text);
  },
});
const folder = (name: string) => ({
  plant: (gitDir: string) => mkdir(join(gitDir, name), { recursive: true }),
});
const link = (name: string, to = '/nowhere') => ({
  plant: async (gitDir: string) => {
    await mkdir(join(gitDir, name, '..'), { recursive: true });
    await symlink(to, join(gitDir, name));
  },
});
/** A folder with a file in it, closed with chmod's own words for it. */
const closed = (name: string, ...close: string[]) => ({
  plant: async (gitDir: string) => {
    await mkdir(join(gitDir, name), { recursive: true });
    await writeFile(join(gitDir, name, 'inside'), '');
    await run('/bin/chmod', [...close, join(gitDir, name)]);
  },
});

const user = userInfo().username;

const REFUSED: Case[] = [
  { name: 'a link at the top', ...link('FETCH_HEAD'), refused: 'FETCH_HEAD' },
  { name: 'a link to a folder', ...link('objects/pack/x', '/tmp'), refused: 'objects/pack/x' },
  {
    name: 'a link in .git/worktrees',
    ...link('worktrees/evil', '/tmp'),
    refused: 'worktrees/evil',
  },
  { name: 'a link named hooks below the top', ...link('refs/hooks'), refused: 'refs/hooks' },
  {
    name: 'a FIFO',
    plant: (gitDir) => run('mkfifo', [join(gitDir, 'packed-refs')]),
    refused: 'packed-refs',
  },
  ...['alternates', 'http-alternates', 'Alternates', 'HTTP-alternates'].map((name) => ({
    name: `objects/info/${name}`,
    ...file(`objects/info/${name}`, '/tmp\n'),
    refused: `objects/info/${name}`,
  })),
  ...['..\n', '../\n', '\n', '', './objects\n', '/tmp\n', './\n\n', './\n..\n'].map((text) => ({
    name: `a commondir of ${JSON.stringify(text)}`,
    ...file('commondir', text),
    refused: 'commondir',
  })),
  { name: 'a CommonDir naming another folder', ...file('CommonDir', '..\n'), refused: 'commondir' },
  { name: 'a commondir that is a link', ...link('commondir'), refused: 'commondir' },
  { name: 'a commondir that is a folder', ...folder('commondir'), refused: 'commondir' },
  ...['modules', 'Modules', 'module\u017f', '\uff4dodules'].map((name) => ({
    name: `${name} in a run's clone`,
    ...folder(name),
    refused: 'modules',
  })),
  { name: "a file named modules in a run's clone", ...file('modules'), refused: 'modules' },
  ...[['0311'], ['0000'], ['0600'], ['+a', `${user} deny list`], ['+a', `${user} deny search`]].map(
    (close) => ({
      name: `a folder closed by ${close.at(-1)?.replace(user, 'an ACL to')}`,
      ...closed('refs/heads/x', ...close),
      refused: 'refs/heads/x',
    }),
  ),
  {
    name: 'a git dir that is itself closed',
    plant: (gitDir) => chmod(gitDir, 0o311),
    refused: '',
  },
  {
    name: 'a git dir that is a link',
    plant: async (gitDir) => {
      await rename(gitDir, `${gitDir}-moved`);
      await symlink(`${gitDir}-moved`, gitDir);
    },
    refused: '',
  },
  {
    name: 'a git dir that is a file naming another',
    plant: async (gitDir) => {
      await rename(gitDir, `${gitDir}-moved`);
      await writeFile(gitDir, `gitdir: ${gitDir}-moved\n`);
    },
    refused: '',
  },
  {
    name: "a link in a hooks folder that is not the clone's, below a path that reads as a pattern",
    ...link('refs/.sandcastle/runs/5/clone/.git/hooks/x'),
    under: 'a*',
    refused: 'refs/.sandcastle/runs/5/clone/.git/hooks/x',
  },
];

const PASSED: Case[] = [
  { name: 'what git init makes', plant: async () => undefined },
  ...['./\n', '.\n', '.'].map((text) => ({
    name: `a commondir of ${JSON.stringify(text)}, as Sandcastle writes it`,
    ...file('commondir', text),
  })),
  { name: "a link in the person's hooks", ...link('hooks/pre-push') },
  { name: "the person's hooks, closed", ...closed('hooks', '0000') },
  {
    name: 'a link in the hooks below a path that reads as a pattern',
    ...link('hooks/x'),
    under: 'a[b]*',
  },
  {
    name: 'the commondir of an entry of .git/worktrees',
    ...file('worktrees/x/commondir', '../..\n'),
  },
  { name: "another git's lock", ...file('refs/heads/x.lock') },
  { name: 'branches named modules and alternates', ...file('refs/heads/modules/alternates') },
  { name: "submodules in the project's clone", ...folder('modules/x'), kind: 'project' },
];

/**
 * Runs every case against `walk`. `differs` names the cases it answers the
 * other way, each with the reason, so that a difference is never silent: one
 * that is gone fails here too.
 */
export const gitDirContract = (
  who: string,
  walk: Walk,
  differs: Readonly<Record<string, string>> = {},
): void => {
  describe(`what git dir is safe, as ${who} tells it`, () => {
    const cases = [...REFUSED, ...PASSED];

    it('names only cases of the list as different', () => {
      const names = cases.map(({ name }) => name);
      expect(Object.keys(differs).filter((name) => !names.includes(name))).toEqual([]);
    });

    it.each(cases)('$name', async ({ name, plant, refused, kind = 'run', under = 'project' }) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'conductor-git-dir-')));
      const clone = join(
        root,
        under,
        ...(kind === 'run' ? ['.sandcastle', 'runs', '5'] : []),
        'clone',
      );
      const gitDir = join(clone, '.git');
      await run('git', ['init', '--quiet', clone], { env: ENV });
      await mkdir(join(gitDir, 'hooks'), { recursive: true });
      await plant(gitDir);
      try {
        const said = await walk(gitDir, kind);
        if ((refused === undefined) !== name in differs) expect(said).toBeNull();
        else
          expect(foldPath(said ?? 'not refused')).toContain(foldPath(join(gitDir, refused ?? '')));
      } finally {
        await run('/bin/chmod', ['-R', '-N', root]).catch(() => undefined);
        await run('/bin/chmod', ['-R', 'u+rwX', root]).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    });
  });
};
