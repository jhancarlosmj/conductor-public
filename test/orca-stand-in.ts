// Orca's CLI for the tests of `conductor panel install` (jhancarlosmj/conductor#74), the one
// command that calls it: no test reaches the host's Orca.
import { join } from 'node:path';
import { lines, script } from './init-place.ts';

/** It keeps the arguments of each call beside itself, says FAKE_ORCA_SAYS and exits with FAKE_ORCA_EXIT. */
const FAKE_ORCA = `
require('node:fs').appendFileSync(
  require('node:path').join(__dirname, 'orca-calls'), JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(process.env.FAKE_ORCA_SAYS ?? 'orca stand-in');
process.exitCode = Number(process.env.FAKE_ORCA_EXIT ?? 0);
`;

/** Puts the stand-in in `bin`, a folder on the PATH, and gives what reads its calls. */
export const standInOrca = async (bin: string): Promise<() => Promise<string[][]>> => {
  await script(bin, 'orca', FAKE_ORCA);
  return () => lines(join(bin, 'orca-calls'));
};
