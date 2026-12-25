// Only the trusted clone runs git in itself and takes its own lock
// (jhancarlosmj/conductor#14). Every other module of src/ knows it by what it
// does: one that names the clone's lock, or finds where the clone lives, could
// run a read the lock does not cover, or one that skips the hashing fetch of a
// commit the clone lacks. The only path the clone hands on is its copy's
// source, from inside trusted-clone.ts.
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryLocks } from './lock.ts';
import { TrustedClone } from './trusted-clone.ts';

const SRC = import.meta.dirname;

/** What a module may not name, and the one module besides trusted-clone.ts that defines it. */
const RULES: readonly { readonly what: string; readonly pattern: RegExp; readonly home: string }[] =
  [
    { what: "the trusted clone's lock", pattern: /\bCLONE_LOCK\b/, home: 'lock.ts' },
    {
      what: "the trusted clone's lock by its name",
      pattern: /\b(?:hold|take)\(\s*['"`]clone['"`]/,
      home: 'lock.ts',
    },
    { what: "the trusted clone's folder", pattern: /\btrustedCloneDir\b/, home: 'host-files.ts' },
    {
      what: "the trusted clone's folder by its name",
      pattern: /['"`](?:[^'"`\n]*\/)?trusted(?:\/[^'"`\n]*)?['"`]/,
      home: 'host-files.ts',
    },
  ];

/** Every module of src/, its tests left out, as a path relative to src/. */
const modules = async (dir = SRC): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await modules(path)));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      found.push(relative(SRC, path));
    }
  }
  return found.sort();
};

/** What `source`, the module at `path`, names that only the trusted clone may. */
const breaches = (path: string, source: string): string[] =>
  path === 'trusted-clone.ts'
    ? []
    : RULES.filter(({ pattern, home }) => path !== home && pattern.test(source)).map(
        ({ what }) => `${path} names ${what}`,
      );

describe('the trusted clone keeps its git and its lock to itself (jhancarlosmj/conductor#14)', () => {
  it('finds every module of src/, and the trusted clone among them', async () => {
    const found = await modules();
    expect(found).toContain('trusted-clone.ts');
    expect(found).toContain('repository.ts');
    expect(found.some((path) => path.startsWith('trackers/'))).toBe(true);
    expect(found.some((path) => path.endsWith('.test.ts'))).toBe(false);
  });

  it('refuses a module that takes the lock, or finds the folder, itself', () => {
    expect(breaches('run-site.ts', "import { CLONE_LOCK } from './lock.ts';")).toEqual([
      "run-site.ts names the trusted clone's lock",
    ]);
    expect(breaches('run-site.ts', "await locks.hold('clone', use);")).toEqual([
      "run-site.ts names the trusted clone's lock by its name",
    ]);
    expect(
      breaches('pnpm-store.ts', 'hostGit(ownClone(trustedCloneDir(clonePath)), args)'),
    ).toEqual(["pnpm-store.ts names the trusted clone's folder"]);
    expect(breaches('pnpm-store.ts', "join(clonePath, '.sandcastle/trusted')")).toEqual([
      "pnpm-store.ts names the trusted clone's folder by its name",
    ]);
    expect(breaches('trusted-clone.ts', "import { CLONE_LOCK } from './lock.ts';")).toEqual([]);
    expect(breaches('run-site.ts', 'const { trusted } = options; // the trusted clone')).toEqual(
      [],
    );
  });

  it('holds for every module of src/ but trusted-clone.ts', async () => {
    const found: string[] = [];
    for (const path of await modules()) {
      found.push(...breaches(path, await readFile(join(SRC, path), 'utf8')));
    }
    expect(found).toEqual([]);
  });

  it('copies itself with its own routine, never one a caller hands it the path through', async () => {
    const clone = new TrustedClone({
      path: '/nonexistent/trusted',
      clonePath: '/nonexistent',
      baseBranch: 'main',
      locks: new MemoryLocks(),
    });
    const handed: string[] = [];
    const copier = async (from: string) => {
      handed.push(from);
    };

    // @ts-expect-error: copy takes no copier (#14 review).
    await expect(clone.copy('/nonexistent/to', copier)).rejects.toThrow('takes no copier');
    await expect(
      // @ts-expect-error: nor does a tx's copy.
      clone.exclusive((tx) => tx.copy('/nonexistent/to', copier)),
    ).rejects.toThrow('takes no copier');
    expect(handed).toEqual([]);
  });
});
