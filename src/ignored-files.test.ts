// The files git ignores that each worktree gets a copy of
// (jhancarlosmj/conductor#4): only paths the commit's own .gitignore files
// ignore and the worktree lacks, so nothing copied covers a file of the
// commit or goes into one; never through a link, a FIFO, a socket or a
// device, so nothing outside those paths reaches the worktree.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV } from '../test/git-fixture.ts';
import { hostGit, ownClone } from './host-git.ts';
import { gitCommitTree, IgnoredFileError, ignoredFiles, type CommitTree } from './ignored-files.ts';

const run = promisify(execFile);

/**
 * A process left from an earlier run, racing the copy: once the folder at
 * `race.at` is made, it swaps it for a link to `race.to`.
 */
const race: { at?: string; to?: string } = {};
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdir: (async (path: string, options?: Parameters<typeof actual.mkdir>[1]) => {
      const made = await actual.mkdir(path, options);
      if (race.at && race.to && path === race.at) {
        await actual.rm(path, { recursive: true });
        await actual.symlink(race.to, path);
      }
      return made;
    }) as typeof actual.mkdir,
  };
});

/** A secret beside the source, which no copy may bring into a worktree. */
const SECRET = 'the partner PDF, which no worktree may get';

/** Every file under `dir`, relative to it, outside .git. */
const filesIn = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .filter((path) => !path.startsWith('.git/'))
    .sort();

/** Whether any file under `dir` holds the secret. */
const holdsSecret = async (dir: string): Promise<boolean> => {
  for (const path of await filesIn(dir)) {
    const content = await readFile(join(dir, path), 'utf8').catch(() => '');
    if (content.includes(SECRET)) return true;
  }
  return false;
};

/**
 * A worktree at a commit that holds `files`, and a source folder of the host
 * holding a prototype, with the secret beside it, outside any path to copy.
 */
const setUp = async (files: Record<string, string> = { '.gitignore': 'prototype/\n' }) => {
  // A short name: the socket a test plants in `from` must fit in 103 bytes,
  // inside the run's own temporary folder (vitest.temp-dir.ts).
  const dir = await mkdtemp(join(tmpdir(), 'conductor-ign-'));
  const worktree = join(dir, 'worktree');
  const from = join(dir, 'from');
  await run('git', ['init', '--quiet', worktree], { env: ENV });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(worktree, path, '..'), { recursive: true });
    await writeFile(join(worktree, path), content);
  }
  // Forced, so the commit holds every file it is given, an ignored one too.
  await git(worktree, 'add', '--force', '-A');
  await git(worktree, 'commit', '--quiet', '--allow-empty', '-m', 'Base');
  const sha = (await git(worktree, 'rev-parse', 'HEAD')).stdout.trim();
  const tree = treeOf(worktree);
  await mkdir(join(from, 'prototype', 'screens'), { recursive: true });
  await writeFile(join(from, 'prototype', 'index.html'), '<h1>Webapp</h1>');
  await writeFile(join(from, 'prototype', 'screens', 'home.html'), '<p>home</p>');
  await writeFile(join(from, 'specification.pdf'), SECRET);
  return { dir, worktree, from, sha, tree };
};

const git = (cwd: string, ...args: string[]) => run('git', args, { cwd, env: ENV });

/** The commits of the repository at `repo`, as the trusted clone reads them. */
const treeOf = (repo: string): CommitTree =>
  gitCommitTree((...args) => hostGit(ownClone(repo), args));

/** A tree for a check, which reads no commit. */
const NO_TREE: CommitTree = {
  files: async () => [],
  read: async () => '',
};

/** The error copyInto or check threw. */
const thrown = async (promise: Promise<unknown>): Promise<IgnoredFileError> => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(IgnoredFileError);
  return error as IgnoredFileError;
};

afterEach(() => {
  vi.unstubAllEnvs();
  delete race.at;
  delete race.to;
});

describe('ignoredFiles().copyInto', () => {
  it('copies each folder and file the commit ignores into the worktree, as the source has them', async () => {
    const { worktree, from, sha, tree } = await setUp({ '.gitignore': 'prototype/\nnotes.md\n' });
    await writeFile(join(from, 'notes.md'), 'notes');

    await ignoredFiles({ paths: ['prototype', 'notes.md'], from, tree }).copyInto(worktree, sha);

    expect(await filesIn(worktree)).toEqual([
      '.gitignore',
      'notes.md',
      'prototype/index.html',
      'prototype/screens/home.html',
    ]);
    expect(await readFile(join(worktree, 'prototype', 'screens', 'home.html'), 'utf8')).toBe(
      '<p>home</p>',
    );
    expect(await holdsSecret(worktree)).toBe(false);
  });

  it('copies a path deep in the repository, making the folders above it', async () => {
    const { worktree, from, sha, tree } = await setUp({ '.gitignore': '/docs/private/\n' });
    await mkdir(join(from, 'docs', 'private'), { recursive: true });
    await writeFile(join(from, 'docs', 'private', 'plan.md'), 'plan');

    await ignoredFiles({ paths: ['docs/private'], from, tree }).copyInto(worktree, sha);

    expect(await readFile(join(worktree, 'docs', 'private', 'plan.md'), 'utf8')).toBe('plan');
  });

  it('copies two paths that share the folders above them', async () => {
    const { worktree, from, sha, tree } = await setUp({ '.gitignore': '/docs/a/\n/docs/b/\n' });
    for (const name of ['a', 'b']) {
      await mkdir(join(from, 'docs', name), { recursive: true });
      await writeFile(join(from, 'docs', name, 'x.md'), name);
    }

    await ignoredFiles({ paths: ['docs/a', 'docs/b'], from, tree }).copyInto(worktree, sha);

    expect(await filesIn(worktree)).toEqual(['.gitignore', 'docs/a/x.md', 'docs/b/x.md']);
  });

  it('keeps a file runnable when the source has it so', async () => {
    const { worktree, from, sha, tree } = await setUp();
    await writeFile(join(from, 'prototype', 'serve.sh'), '#!/bin/sh\n', { mode: 0o755 });

    await ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha);

    expect((await stat(join(worktree, 'prototype', 'serve.sh'))).mode & 0o111).toBe(0o111);
  });

  it.each([
    ['.GITIGNORE', { '.GITIGNORE': 'prototype/\n' }],
    ['.GitIgnore, in a folder above it', { 'docs/.GitIgnore': 'private/\n' }],
  ])(
    'reads a %s the commit holds, which git on APFS reads as .gitignore (third adversarial review of #8)',
    async (name, files) => {
      const { worktree, from, sha, tree } = await setUp(files);
      await mkdir(join(from, 'docs', 'private'), { recursive: true });
      await writeFile(join(from, 'docs', 'private', 'notes.md'), 'private');
      const path = name.startsWith('.GitIgnore') ? 'docs/private' : 'prototype';

      await ignoredFiles({ paths: [path], from, tree }).copyInto(worktree, sha);

      expect(existsSync(join(worktree, path))).toBe(true);
    },
  );

  it.each([
    ['no .gitignore names it', { '.gitignore': 'dist/\n' }],
    ['a later pattern takes it back', { '.gitignore': 'prototype/\n!prototype/\n' }],
    ['only its files are ignored, not the folder', { '.gitignore': 'prototype/*\n' }],
  ])('refuses a path git does not ignore, when %s, and copies nothing', async (_, files) => {
    const { worktree, from, sha, tree } = await setUp(files);

    const error = await thrown(
      ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
    );

    expect(error).toMatchObject({ path: 'prototype', problem: 'not-ignored' });
    expect(await filesIn(worktree)).toEqual(['.gitignore']);
  });

  it("reads only the commit's .gitignore files, not the clone's info/exclude nor the host's excludes", async () => {
    const { dir, worktree, from, sha, tree } = await setUp({ '.gitignore': 'dist/\n' });
    await writeFile(join(worktree, '.git', 'info', 'exclude'), 'prototype/\n');
    const excludes = join(dir, 'excludes');
    await writeFile(excludes, 'prototype/\n');
    const config = join(dir, 'gitconfig');
    await writeFile(config, `[core]\n\texcludesFile = ${excludes}\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);

    const error = await thrown(
      ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
    );

    expect(error.problem).toBe('not-ignored');
  });

  it('reads the .gitignore files of the commit, not one left uncommitted in the worktree', async () => {
    const { worktree, from, sha, tree } = await setUp({ '.gitignore': 'dist/\n' });
    await writeFile(join(worktree, '.gitignore'), 'dist/\nprototype/\n');

    const error = await thrown(
      ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
    );

    expect(error).toMatchObject({ path: 'prototype', problem: 'not-ignored' });
    expect(existsSync(join(worktree, 'prototype'))).toBe(false);
  });

  it('reads a nested .gitignore of the commit', async () => {
    const { worktree, from, sha, tree } = await setUp({ 'docs/.gitignore': 'private/\n' });
    await mkdir(join(from, 'docs', 'private'), { recursive: true });
    await writeFile(join(from, 'docs', 'private', 'plan.md'), 'plan');

    await ignoredFiles({ paths: ['docs/private'], from, tree }).copyInto(worktree, sha);

    expect(await readFile(join(worktree, 'docs', 'private', 'plan.md'), 'utf8')).toBe('plan');
  });

  it('refuses a path the commit holds, so no copy covers a file of the commit', async () => {
    const { worktree, from, sha, tree } = await setUp({
      '.gitignore': 'prototype/\n',
      'prototype/index.html': 'versioned',
    });

    const error = await thrown(
      ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
    );

    expect(error).toMatchObject({ path: 'prototype', problem: 'in-commit' });
    expect(await readFile(join(worktree, 'prototype', 'index.html'), 'utf8')).toBe('versioned');
  });

  it('refuses a path the commit holds in other letters, which macOS takes for the same', async () => {
    const { worktree, from, sha, tree } = await setUp({
      '.gitignore': 'prototype/\n',
      'Prototype/index.html': 'versioned',
    });

    const error = await thrown(
      ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
    );

    expect(error).toMatchObject({ path: 'prototype', problem: 'in-commit' });
    expect(await readFile(join(worktree, 'Prototype', 'index.html'), 'utf8')).toBe('versioned');
  });

  it.each([
    ['the long s', 'doc\u017F/private/index.html'],
    ['upper case and a zero-width space', 'DOCS/pri\u200Bvate/index.html'],
  ])(
    'refuses a path the commit holds spelt with %s, which the file system may open as the ignored one (second adversarial review of #8)',
    async (_, path) => {
      const { worktree, from, sha, tree } = await setUp({
        '.gitignore': 'docs/private/\n',
        [path]: 'versioned',
      });
      await mkdir(join(from, 'docs', 'private'), { recursive: true });
      await writeFile(join(from, 'docs', 'private', 'notes.md'), 'private');

      const error = await thrown(
        ignoredFiles({ paths: ['docs/private'], from, tree }).copyInto(worktree, sha),
      );

      expect(error).toMatchObject({ path: 'docs/private', problem: 'in-commit' });
    },
  );

  it('refuses a path under a link the commit holds, and writes nothing through it', async () => {
    const { dir, worktree, from, sha, tree } = await setUp({ '.gitignore': 'docs/private/\n' });
    const outside = join(dir, 'outside');
    await mkdir(outside);
    await symlink(outside, join(worktree, 'docs'));
    await mkdir(join(from, 'docs', 'private'), { recursive: true });
    await writeFile(join(from, 'docs', 'private', 'plan.md'), 'plan');

    const error = await thrown(
      ignoredFiles({ paths: ['docs/private'], from, tree }).copyInto(worktree, sha),
    );

    expect(error).toMatchObject({ path: 'docs/private', problem: 'clone-link' });
    expect(await readdir(outside)).toEqual([]);
  });

  it('copies again into a worktree kept from an earlier run, over what that run left', async () => {
    const { worktree, from, sha, tree } = await setUp();
    const copy = ignoredFiles({ paths: ['prototype'], from, tree });
    await copy.copyInto(worktree, sha);
    await writeFile(join(worktree, 'prototype', 'index.html'), 'changed by the agent');
    await writeFile(join(worktree, 'prototype', 'planted.html'), 'planted');

    await copy.copyInto(worktree, sha);

    expect(await readFile(join(worktree, 'prototype', 'index.html'), 'utf8')).toBe(
      '<h1>Webapp</h1>',
    );
    expect(existsSync(join(worktree, 'prototype', 'planted.html'))).toBe(false);
  });

  it('removes a link an earlier run left at the path, never what it points at', async () => {
    const { dir, worktree, from, sha, tree } = await setUp();
    const outside = join(dir, 'outside');
    await mkdir(join(outside, 'inner'), { recursive: true });
    await writeFile(join(outside, 'keep.txt'), 'keep');
    await symlink(outside, join(worktree, 'prototype'));

    await ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha);

    expect((await lstat(join(worktree, 'prototype'))).isDirectory()).toBe(true);
    expect(await readFile(join(worktree, 'prototype', 'index.html'), 'utf8')).toBe(
      '<h1>Webapp</h1>',
    );
    expect((await readdir(outside)).sort()).toEqual(['inner', 'keep.txt']);
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('removes a link an earlier run left inside the path, never what it points at', async () => {
    const { dir, worktree, from, sha, tree } = await setUp();
    const outside = join(dir, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'keep.txt'), 'keep');
    await mkdir(join(worktree, 'prototype'));
    await symlink(outside, join(worktree, 'prototype', 'screens'));
    // Read-only, so a removal that followed the link to unlock it would show.
    await chmod(outside, 0o500);

    await ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha);

    expect(await readFile(join(worktree, 'prototype', 'screens', 'home.html'), 'utf8')).toBe(
      '<p>home</p>',
    );
    expect(await readdir(outside)).toEqual(['keep.txt']);
    expect((await stat(outside)).mode & 0o777).toBe(0o500);
  });

  it('replaces a file an earlier run left where a folder goes', async () => {
    const { worktree, from, sha, tree } = await setUp();
    await writeFile(join(worktree, 'prototype'), 'a file');

    await ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha);

    expect(await readFile(join(worktree, 'prototype', 'index.html'), 'utf8')).toBe(
      '<h1>Webapp</h1>',
    );
  });

  it('makes the folders of the copy where no sandbox may write, then moves each path into the clone whole', async () => {
    const { dir, worktree, from, sha, tree } = await setUp();
    const outside = join(dir, 'outside');
    await mkdir(outside);
    // No folder of the copy is made in the clone any more, where an agent's process could swap it.
    race.at = join(worktree, 'prototype', 'screens');
    race.to = outside;

    await ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha);

    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(join(worktree, 'prototype', 'screens'))).toEqual(['home.html']);
    // Nothing is left of the folder the copy was made in.
    expect(
      (await readdir(join(worktree, '..'))).filter((name) => name.startsWith('.ignored-')),
    ).toEqual([]);
  });

  it.each([['a folder above the path', 'docs']])(
    'writes nothing through a link that replaces %s right after it is made',
    async (_, at) => {
      const { dir, worktree, from, sha, tree } = await setUp({
        '.gitignore': 'prototype/\n/docs/private/\n',
      });
      const outside = join(dir, 'outside');
      await mkdir(outside);
      await mkdir(join(from, 'docs', 'private'), { recursive: true });
      await writeFile(join(from, 'docs', 'private', 'plan.md'), 'plan');
      race.at = join(worktree, at);
      race.to = outside;

      const error = await thrown(
        ignoredFiles({ paths: ['prototype', 'docs/private'], from, tree }).copyInto(worktree, sha),
      );

      expect(error.problem).toBe('clone-link');
      expect(await readdir(outside)).toEqual([]);
    },
  );

  it('puts nothing it copied into a commit of the agent', async () => {
    const { worktree, from, sha, tree } = await setUp();

    await ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha);
    await writeFile(join(worktree, 'feature.ts'), 'export {};\n');
    await git(worktree, 'add', '-A');
    await git(worktree, 'commit', '--quiet', '-m', 'Add the feature');

    const { stdout } = await git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD');
    expect(stdout.split('\n').filter(Boolean)).toEqual(['.gitignore', 'feature.ts']);
  });
});

describe('ignoredFiles refuses what the source holds besides plain files and folders', () => {
  it('a symbolic link to a file outside the path, and copies nothing from outside it', async () => {
    const { worktree, from, sha, tree } = await setUp();
    await symlink(join(from, 'specification.pdf'), join(from, 'prototype', 'brief.pdf'));

    const copy = ignoredFiles({ paths: ['prototype'], from, tree });
    const error = await thrown(copy.copyInto(worktree, sha));

    expect(error).toMatchObject({ path: 'prototype/brief.pdf', problem: 'link' });
    expect(await thrown(copy.check())).toMatchObject({ problem: 'link' });
    expect(await holdsSecret(worktree)).toBe(false);
    expect(await filesIn(worktree)).toEqual(['.gitignore']);
  });

  it('a symbolic link to a folder outside the path', async () => {
    const { worktree, from, sha, tree } = await setUp();
    await mkdir(join(from, 'elsewhere'));
    await writeFile(join(from, 'elsewhere', 'brief.txt'), SECRET);
    await symlink(join(from, 'elsewhere'), join(from, 'prototype', 'docs'));

    const error = await thrown(
      ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
    );

    expect(error).toMatchObject({ path: 'prototype/docs', problem: 'link' });
    expect(await holdsSecret(worktree)).toBe(false);
  });

  it('a path that is itself a link, or lies under one', async () => {
    const { worktree, from, sha, tree } = await setUp({ '.gitignore': 'prototype/\nlinked/\n' });
    await symlink(join(from, 'prototype'), join(from, 'linked'));

    for (const path of ['linked', 'linked/screens']) {
      const error = await thrown(
        ignoredFiles({ paths: [path], from, tree }).copyInto(worktree, sha),
      );
      expect(error).toMatchObject({ path: 'linked', problem: 'link' });
    }
    expect(await filesIn(worktree)).toEqual(['.gitignore']);
  });

  it('a FIFO, without waiting on it', async () => {
    const { worktree, from, sha, tree } = await setUp();
    await run('mkfifo', [join(from, 'prototype', 'pipe')]);

    const error = await thrown(
      ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
    );

    expect(error).toMatchObject({ path: 'prototype/pipe', problem: 'fifo' });
  });

  it('a socket', async () => {
    const { worktree, from, sha, tree } = await setUp();
    const server = createServer();
    server.listen(join(from, 'prototype', 's'));
    await once(server, 'listening');
    try {
      const error = await thrown(
        ignoredFiles({ paths: ['prototype'], from, tree }).copyInto(worktree, sha),
      );
      expect(error).toMatchObject({ path: 'prototype/s', problem: 'socket' });
    } finally {
      server.close();
    }
  });

  it('a device', async () => {
    const error = await thrown(
      ignoredFiles({ paths: ['null'], from: '/dev', tree: NO_TREE }).check(),
    );

    expect(error).toMatchObject({ path: 'null', problem: 'device' });
  });
});

describe('ignoredFiles().check', () => {
  it('passes when every path is in the source', async () => {
    const { from, tree } = await setUp();
    await expect(
      ignoredFiles({ paths: ['prototype'], from, tree }).check(),
    ).resolves.toBeUndefined();
  });

  it('names a path missing from the source', async () => {
    const { from, tree } = await setUp();

    const error = await thrown(
      ignoredFiles({ paths: ['prototype', 'design'], from, tree }).check(),
    );

    expect(error).toMatchObject({ path: 'design', problem: 'missing' });
    expect(error.message).toContain('design');
  });

  it('names the source itself when it is missing', async () => {
    const { dir, tree } = await setUp();
    const from = join(dir, 'nowhere');

    const error = await thrown(ignoredFiles({ paths: ['prototype'], from, tree }).check());

    expect(error).toMatchObject({ path: from, problem: 'missing' });
  });
});
