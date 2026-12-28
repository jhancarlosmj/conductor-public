// The private names (ADR 0023): the search over a tree, and the check that no
// versioned file of this repository carries a name of its `.private-names`.
// A worktree is held to the main checkout's list; a clone without one, as an
// agent's is, skips the check and says so.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  describeHit,
  findPrivateNames,
  parsePrivateNames,
  privateNamesFor,
  readPrivateNames,
} from '../scripts/private-names.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tree = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'conductor-names-'));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
};

describe('parsePrivateNames', () => {
  it('reads one name per line, trimmed, with blank lines left out', () => {
    expect(parsePrivateNames('acme\n\n  globex \r\nInitech\n')).toEqual([
      'acme',
      'globex',
      'Initech',
    ]);
  });
});

describe('readPrivateNames', () => {
  it("reads the root's .private-names, and gives null when there is none", async () => {
    expect(await readPrivateNames(await tree({ '.private-names': 'acme\nglobex\n' }))).toEqual([
      'acme',
      'globex',
    ]);
    expect(await readPrivateNames(await tree({}))).toBeNull();
  });
});

describe('privateNamesFor', () => {
  it("gives a linked worktree the main checkout's names, and a clone with none null (#85)", async () => {
    const root = await tree({ 'main/a.md': 'a\n', 'main/.gitignore': '.private-names\n' });
    const main = join(root, 'main');
    const git = (...args: string[]) =>
      exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: main });
    await git('init', '--quiet');
    await git('add', '-A');
    await git('commit', '--quiet', '-m', 'first');
    await git('worktree', 'add', '--quiet', '--detach', join(root, 'linked'));
    await git('clone', '--quiet', main, join(root, 'clone'));
    await writeFile(join(main, '.private-names'), 'acme\n');

    expect(await privateNamesFor(main)).toEqual(['acme']);
    expect(await privateNamesFor(join(root, 'linked'))).toEqual(['acme']);
    expect(await privateNamesFor(join(root, 'clone'))).toBeNull();
  });
});

describe('findPrivateNames', () => {
  it('names each file and line that carries a name, whatever its case', async () => {
    const root = await tree({
      'README.md': '# Tool\n\nFirst used on ACME.\nNothing here.\nSee acme/globex#3.\n',
      'src/clean.ts': 'export const x = 1;\n',
      'docs/a.md': 'made for Globex\n',
    });
    expect(await findPrivateNames(root, ['acme', 'globex'])).toEqual([
      { file: 'docs/a.md', line: 1, names: ['globex'] },
      { file: 'README.md', line: 3, names: ['acme'] },
      { file: 'README.md', line: 5, names: ['acme', 'globex'] },
    ]);
  });

  it("names a file whose path carries a name, and a link's target, never what it points at", async () => {
    const root = await tree({ 'docs/Acme-notes.md': 'clean\n', 'outside/x.md': 'globex\n' });
    await symlink('../outside/x.md', join(root, 'docs', 'to-globex'));
    await symlink('../outside/x.md', join(root, 'docs', 'plain'));
    const hits = await findPrivateNames(
      root,
      ['acme', 'globex'],
      ['docs/Acme-notes.md', 'docs/plain', 'docs/to-globex'],
    );
    expect(hits).toEqual([
      { file: 'docs/Acme-notes.md', line: null, names: ['acme'] },
      { file: 'docs/to-globex', line: null, names: ['globex'] },
    ]);
  });

  it('searches only the files it is given, and skips one the checkout no longer has', async () => {
    const root = await tree({ 'a.md': 'acme\n', 'b.md': 'acme\n' });
    expect(await findPrivateNames(root, ['acme'], ['b.md', 'gone.md'])).toEqual([
      { file: 'b.md', line: 1, names: ['acme'] },
    ]);
  });

  it('leaves .git out of a tree it walks, and finds nothing with no names', async () => {
    const root = await tree({ '.git/config': 'acme\n', 'a.md': 'acme\n' });
    expect(await findPrivateNames(root, ['acme'])).toEqual([
      { file: 'a.md', line: 1, names: ['acme'] },
    ]);
    expect(await findPrivateNames(root, [])).toEqual([]);
  });

  it('says where, as a person reads it', () => {
    expect(describeHit({ file: 'a.md', line: 3, names: ['acme', 'globex'] })).toBe(
      'a.md:3: acme, globex',
    );
    expect(describeHit({ file: 'acme.md', line: null, names: ['acme'] })).toBe(
      'acme.md (en el nombre del fichero): acme',
    );
  });
});

const names = await privateNamesFor(ROOT);
if (names === null) {
  console.warn(
    'test/private-names.test.ts: no .private-names at the root, so the versioned files are not checked',
  );
}

describe.skipIf(names === null)(
  names === null
    ? 'the versioned files (skipped: no .private-names at the root)'
    : 'the versioned files',
  () => {
    it('carry no name of .private-names, in their text or their paths', async () => {
      const { stdout } = await exec('git', ['ls-files', '-z'], {
        cwd: ROOT,
        maxBuffer: 16 * 1024 * 1024,
      });
      const files = stdout.split('\0').filter(Boolean);
      const hits = await findPrivateNames(ROOT, names ?? [], files);
      expect(hits.map(describeHit)).toEqual([]);
    });
  },
);
