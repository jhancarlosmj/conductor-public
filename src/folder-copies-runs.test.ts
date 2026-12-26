// FolderCopies.copy, the one way a run's copy is made, the pnpm store's
// (pnpm-store.ts) and the trusted clone's (site-copies.ts) alike: a copy
// that fails leaves nothing in runs/ (jhancarlosmj/conductor#84). A host
// test: each copy's owner file names the process by what `ps` says of it.
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FolderCopies } from './folder-copies.ts';

const root = () => mkdtemp(join(tmpdir(), 'conductor-copies-'));

describe('FolderCopies.copy', () => {
  it('gives what the fill made of the folder, and removes the folder and its owner after', async () => {
    const dir = await root();
    const copies = new FolderCopies(dir, 'test copy');

    const copy = await copies.copy(async (folder) => {
      await writeFile(join(folder, 'file.txt'), 'x\n');
      return { path: join(folder, 'file.txt') };
    });

    expect(await readFile(copy.path, 'utf8')).toBe('x\n');
    expect(await readdir(join(dir, 'runs'))).toHaveLength(2);
    await copy.remove();
    expect(await readdir(join(dir, 'runs'))).toEqual([]);
  });

  it('leaves nothing in runs/ when the fill fails midway, and gives the caller its error', async () => {
    const dir = await root();
    const copies = new FolderCopies(dir, 'test copy');

    await expect(
      copies.copy(async (folder) => {
        await mkdir(join(folder, 'half'));
        await writeFile(join(folder, 'half', 'written.txt'), 'x\n');
        throw new Error('copy failed midway');
      }),
    ).rejects.toThrow('copy failed midway');

    expect(await readdir(join(dir, 'runs'))).toEqual([]);
  });

  it('removes the copies a dead process left before it makes a new one', async () => {
    const dir = await root();
    await mkdir(join(dir, 'runs', 'dead'), { recursive: true });
    // A pid no process has: above the highest pid macOS gives.
    await writeFile(join(dir, 'runs', 'dead.owner'), '999999@Thu Jan  1 00:00:00 1970');
    const seen: string[][] = [];

    await new FolderCopies(dir, 'test copy').copy(async () => {
      seen.push(await readdir(join(dir, 'runs')));
      return {};
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain('dead');
    expect(seen[0]).not.toContain('dead.owner');
  });
});
