// The copy of the project's toolchains each run gets (jhancarlosmj/conductor#82):
// made with clonefile(2) under the clone's .sandcastle/toolchains, its own to
// write, removed when the run ends, or by a later copy when its tick died. A
// host test: each copy's owner file names the process by what `ps` says of it.
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolchainsDir } from './host-files.ts';
import { MemoryLocks, type Locks } from './lock.ts';
import { ProjectToolchains, TOOLCHAIN_LOCK } from './toolchains.ts';

/** A clone and, beside it, two toolchains, the first with a file its tool writes. */
const place = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-toolchain-copies-'));
  const clonePath = join(dir, 'clone');
  await mkdir(clonePath);
  const flutter = join(dir, 'share', 'flutter');
  const other = join(dir, 'other');
  await mkdir(join(flutter, 'bin', 'cache'), { recursive: true });
  await writeFile(join(flutter, 'bin', 'cache', 'engine.stamp'), 'host\n');
  await mkdir(join(other, 'bin'), { recursive: true });
  await mkdir(join(other, 'libexec', 'bin'), { recursive: true });
  const toolchains = [
    { folder: flutter, path: ['bin'] },
    { folder: other, path: ['libexec/bin', 'bin'] },
  ];
  return { clonePath, flutter, toolchains };
};

describe('ProjectToolchains.copy', () => {
  it("copies every toolchain under the clone's .sandcastle/toolchains, with its path first in order", async () => {
    const { clonePath, toolchains } = await place();
    const copy = await new ProjectToolchains({
      toolchains,
      clonePath,
      locks: new MemoryLocks(),
    }).copy();

    expect(copy.folder.startsWith(join(toolchainsDir(clonePath), 'runs'))).toBe(true);
    expect(copy.path).toEqual([
      join(copy.folder, '0', 'flutter', 'bin'),
      join(copy.folder, '1', 'other', 'libexec', 'bin'),
      join(copy.folder, '1', 'other', 'bin'),
    ]);
    expect(await readFile(join(copy.path[0] ?? '', 'cache', 'engine.stamp'), 'utf8')).toBe(
      'host\n',
    );
    await copy.remove();
  });

  it("keeps what a run writes in its copy out of the host's folder and out of another run's copy", async () => {
    const { clonePath, flutter, toolchains } = await place();
    const project = new ProjectToolchains({ toolchains, clonePath, locks: new MemoryLocks() });
    const first = await project.copy();
    const second = await project.copy();
    const stamp = (bin: string | undefined) => join(bin ?? '', 'cache', 'engine.stamp');

    await writeFile(stamp(first.path[0]), 'run one\n');
    await writeFile(join(first.path[0] ?? '', 'new-file'), 'x\n');

    expect(await readFile(stamp(join(flutter, 'bin')), 'utf8')).toBe('host\n');
    expect(await readFile(stamp(second.path[0]), 'utf8')).toBe('host\n');
    expect(await readdir(join(flutter, 'bin'))).toEqual(['cache']);
    expect(await readdir(second.path[0] ?? '')).toEqual(['cache']);
    await first.remove();
    await second.remove();
  });

  it('removes the copy and its owner when the run ends', async () => {
    const { clonePath, toolchains } = await place();
    const copy = await new ProjectToolchains({
      toolchains,
      clonePath,
      locks: new MemoryLocks(),
    }).copy();

    expect(await readdir(join(toolchainsDir(clonePath), 'runs'))).toHaveLength(2);
    await copy.remove();

    expect(await readdir(join(toolchainsDir(clonePath), 'runs'))).toEqual([]);
  });

  it('removes the copy a dead tick left before it makes the next one', async () => {
    const { clonePath, toolchains } = await place();
    const runs = join(toolchainsDir(clonePath), 'runs');
    await mkdir(join(runs, 'dead', '0', 'flutter'), { recursive: true });
    // A pid no process has: above the highest pid macOS gives.
    await writeFile(join(runs, 'dead.owner'), '999999@Thu Jan  1 00:00:00 1970');

    const copy = await new ProjectToolchains({
      toolchains,
      clonePath,
      locks: new MemoryLocks(),
    }).copy();

    const left = await readdir(runs);
    expect(left).not.toContain('dead');
    expect(left).not.toContain('dead.owner');
    await copy.remove();
  });

  it('makes each copy holding the toolchains lock, so no other tick removes it midway', async () => {
    const { clonePath, toolchains } = await place();
    const held: string[] = [];
    const memory = new MemoryLocks();
    const locks: Locks = {
      take: (name) => memory.take(name),
      hold: (name, use) => {
        held.push(name);
        return memory.hold(name, use);
      },
    };

    const copy = await new ProjectToolchains({ toolchains, clonePath, locks }).copy();

    expect(held).toEqual([TOOLCHAIN_LOCK]);
    await copy.remove();
  });
});
