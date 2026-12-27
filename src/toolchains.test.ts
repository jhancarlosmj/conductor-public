// What keeps a project's toolchain from being copied for a run
// (jhancarlosmj/conductor#82), which the doctor says and each copy checks
// before its run starts. The copies themselves, which FolderCopies makes and
// `ps` names the owner of, are in toolchain-copies.test.ts, a host test.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryLocks } from './lock.ts';
import {
  describeToolchainProblem,
  ProjectToolchains,
  ToolchainError,
  toolchainProblems,
} from './toolchains.ts';

/** A clone, and beside it a toolchain folder with a bin of its own. */
const place = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-toolchains-'));
  const clonePath = join(dir, 'clone');
  const folder = join(dir, 'flutter');
  await mkdir(clonePath);
  await mkdir(join(folder, 'bin'), { recursive: true });
  return { dir, clonePath, folder };
};

describe('toolchainProblems', () => {
  it('finds none in a folder with each folder of its path, on the volume of the clone', async () => {
    const { clonePath, folder } = await place();
    await mkdir(join(folder, 'libexec', 'bin'), { recursive: true });

    expect(await toolchainProblems([{ folder, path: ['bin', 'libexec/bin'] }], clonePath)).toEqual(
      [],
    );
  });

  it('follows a link to the folder, as Homebrew links its installations', async () => {
    const { dir, clonePath, folder } = await place();
    const link = join(dir, 'share-flutter');
    await symlink(folder, link);

    expect(await toolchainProblems([{ folder: link, path: ['bin'] }], clonePath)).toEqual([]);
  });

  it('says a folder is missing, or is a file', async () => {
    const { dir, clonePath } = await place();
    const file = join(dir, 'file');
    await writeFile(file, 'x');
    const missing = join(dir, 'missing');

    expect(
      await toolchainProblems(
        [
          { folder: missing, path: ['bin'] },
          { folder: file, path: ['bin'] },
        ],
        clonePath,
      ),
    ).toEqual([
      { kind: 'missing', folder: missing },
      { kind: 'not-a-folder', folder: file },
    ]);
  });

  it('says each folder of its path that is missing, a file, or a link out of it', async () => {
    const { dir, clonePath, folder } = await place();
    await writeFile(join(folder, 'file'), 'x');
    await mkdir(join(dir, 'outside'));
    await symlink(join(dir, 'outside'), join(folder, 'out'));

    expect(
      await toolchainProblems([{ folder, path: ['bin', 'sbin', 'file', 'out'] }], clonePath),
    ).toEqual([
      { kind: 'missing-path', folder, path: 'sbin' },
      { kind: 'missing-path', folder, path: 'file' },
      { kind: 'missing-path', folder, path: 'out' },
    ]);
  });

  it('says a folder is on another volume than the clone, which clonefile(2) cannot clone', async () => {
    const { clonePath } = await place();

    // /dev is devfs, a volume of its own on every Mac, with a folder fd.
    expect(await toolchainProblems([{ folder: '/dev', path: ['fd'] }], clonePath)).toEqual([
      { kind: 'other-volume', folder: '/dev', clonePath },
    ]);
  });

  it('leaves the volume to the check of the clones when the clone is not there yet', async () => {
    const { dir } = await place();

    expect(
      await toolchainProblems([{ folder: '/dev', path: ['fd'] }], join(dir, 'no-clone')),
    ).toEqual([]);
  });

  it('says each problem in words that name the folder', () => {
    expect(describeToolchainProblem({ kind: 'missing', folder: '/opt/f' })).toBe(
      'the toolchain /opt/f does not exist',
    );
    expect(describeToolchainProblem({ kind: 'missing-path', folder: '/opt/f', path: 'bin' })).toBe(
      'the toolchain /opt/f has no folder bin of its own',
    );
    expect(
      describeToolchainProblem({ kind: 'other-volume', folder: '/opt/f', clonePath: '/c' }),
    ).toMatch('another volume than /c');
  });
});

describe('ProjectToolchains', () => {
  it('refuses a toolchain it cannot copy before it makes anything, and says why', async () => {
    const { dir, clonePath } = await place();
    const root = join(dir, 'copies');
    const missing = join(dir, 'missing');
    let cloned = 0;
    const toolchains = new ProjectToolchains({
      toolchains: [{ folder: missing, path: ['bin'] }],
      clonePath,
      locks: new MemoryLocks(),
      root,
      cloneFolder: async () => void (cloned += 1),
    });

    await expect(toolchains.check()).rejects.toThrow(ToolchainError);
    await expect(toolchains.copy()).rejects.toThrow(
      `the toolchain ${missing} does not exist: run conductor doctor`,
    );

    expect(cloned).toBe(0);
    expect(existsSync(root)).toBe(false);
  });
});
