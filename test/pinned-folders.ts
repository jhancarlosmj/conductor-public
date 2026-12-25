// What an agent can leave in a folder so that a removal which clears flags,
// access lists and modes in separate passes cannot go into it: each pass
// stops at a folder the next pass would open (the review of the patch for
// mattpocock/sandcastle#1915). Used by the tests of removeFolder and of the
// patch's own removal.
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Each case: a name, and what it plants inside the folder at its path. */
export const PINNED_CASES: readonly (readonly [string, (folder: string) => Promise<void>])[] = [
  [
    'a file flagged immutable in a folder closed to its owner',
    async (folder) => {
      await mkdir(join(folder, 'd'), { recursive: true });
      await writeFile(join(folder, 'd', 'f'), 'x');
      await run('/usr/bin/chflags', ['uchg', join(folder, 'd', 'f')]);
      await run('/bin/chmod', ['000', join(folder, 'd')]);
    },
  ],
  [
    'a folder flagged append-only, with a file listed so that it may not be deleted, in a folder closed to its owner',
    async (folder) => {
      await mkdir(join(folder, 'a', 'b'), { recursive: true });
      await writeFile(join(folder, 'a', 'b', 'f'), 'x');
      await run('/bin/chmod', ['+a', 'everyone deny delete', join(folder, 'a', 'b', 'f')]);
      await run('/usr/bin/chflags', ['uappnd', join(folder, 'a', 'b')]);
      await run('/bin/chmod', ['000', join(folder, 'a')]);
    },
  ],
];

/** Undo every case under `path`, so a test can remove what a failed removal left. */
export const unpinForCleanup = async (path: string): Promise<void> => {
  for (let pass = 0; pass < 4; pass++) {
    await run('/bin/chmod', ['-R', 'u+rwx', path]).catch(() => undefined);
    await run('/usr/bin/chflags', ['-R', '0', path]).catch(() => undefined);
    await run('/bin/chmod', ['-R', '-N', path]).catch(() => undefined);
  }
};
