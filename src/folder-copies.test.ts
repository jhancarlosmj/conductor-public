// removeFolder, which moves a folder out of every sandbox's path before it
// removes it (the adversarial review of jhancarlosmj/conductor#7).
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PINNED_CASES, unpinForCleanup } from '../test/pinned-folders.ts';
import { removeFolder } from './folder-copies.ts';

const run = promisify(execFile);

describe('removeFolder', () => {
  it('removes the folder with whatever flags an agent put on it, and leaves nothing beside it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-remove-'));
    const folder = join(dir, 'clone');
    await mkdir(join(folder, 'inner'), { recursive: true });
    await writeFile(join(folder, 'inner', 'locked.txt'), 'x\n');
    await run('chflags', ['uchg', join(folder, 'inner', 'locked.txt')]);

    await removeFolder(folder);

    expect(await readdir(dir)).toEqual([]);
  });

  it.each(PINNED_CASES)(
    'removes a folder with %s, and leaves nothing beside it (review of the patch for mattpocock/sandcastle#1915)',
    async (_, plant) => {
      const dir = await mkdtemp(join(tmpdir(), 'conductor-remove-'));
      try {
        const folder = join(dir, 'clone');
        await mkdir(folder);
        await plant(folder);

        await removeFolder(folder);

        expect(await readdir(dir)).toEqual([]);
      } finally {
        await unpinForCleanup(dir);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('does nothing for a folder that is not there', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-remove-'));

    await removeFolder(join(dir, 'clone'));

    expect(await readdir(dir)).toEqual([]);
  });
});
