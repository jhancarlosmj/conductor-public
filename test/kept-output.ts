// The whole output of a command a test ran, kept for a person to read once the
// run has ended. A vitest run removes its temporary folder, passed or failed
// (vitest.temp-dir.ts), so a file a failure message names cannot live there.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Writes `output` under the `node_modules` of the checkout at `root`, which
 * git, eslint and prettier ignore, and returns the file's path. The next run
 * writes over the file of the same `name`, so the files do not pile up.
 */
export const keepOutput = async (root: string, name: string, output: string): Promise<string> => {
  const dir = join(root, 'node_modules', '.kept-output');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${name}.log`);
  await writeFile(path, output);
  return path;
};
