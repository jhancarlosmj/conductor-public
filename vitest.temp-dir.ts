// Each vitest run's own temporary folder (jhancarlosmj/conductor#91). The
// tests make their folders with mkdtemp in tmpdir() and many never remove
// them, so the host's TMPDIR kept hundreds of thousands of them. Every vitest
// config names this file as its globalSetup: before any worker starts, it
// makes a folder of the run's own in the host's temporary folder and points
// TMPDIR at it, which every worker and every process a test starts inherits;
// once the run ends, passed or failed, it removes that folder whole. A new
// test is covered without removing what it makes.
//
// Two runs at once each get a folder of their own from mkdtemp, and each
// removes only its own. The removal follows no link a test planted, and undoes
// a mode or a flag a test left on what it made (removeFolder). A folder that
// will not go fails the run, with its path.
//
// The name is short on purpose: a Unix socket's path holds at most 103 bytes
// on macOS, and the host tests listen on sockets inside the folders they make
// (vitest.host-tests.ts).
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeFolder } from './src/folder-copies.ts';

/** This file, as each config names it: by its whole path, whatever the run's root. */
export const RUN_TEMP_SETUP = fileURLToPath(import.meta.url);

/** The start of the name of each run's folder in the host's temporary folder. */
export const RUN_TEMP_PREFIX = 'vt-';

/** Makes the run's folder, points TMPDIR at it, and returns what removes it. */
export default async function setup(): Promise<() => Promise<void>> {
  const before = process.env['TMPDIR'];
  const folder = await mkdtemp(join(tmpdir(), RUN_TEMP_PREFIX));
  process.env['TMPDIR'] = folder;
  return async () => {
    if (before === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = before;
    try {
      await removeFolder(folder);
    } catch (error) {
      throw new Error(`the run's temporary folder ${folder} could not be removed: ${error}`, {
        cause: error,
      });
    }
  };
}
