// A relative path to a project's JSON is read from the folder the command runs
// in, as any CLI reads it, by the tick and the doctor alike: the same path names
// the same file in both, wherever they run (jhancarlosmj/conductor#69).
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const run = (command: string, args: readonly string[], cwd: string) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), command, ...args], {
      cwd,
      env: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', () => resolve(output));
  });

describe('a relative path to the JSON (#69)', () => {
  it('names the same file in the tick and the doctor, from whichever folder they run', async () => {
    // Two folders: the path follows the folder, never the checkout.
    for (let folder = 0; folder < 2; folder++) {
      const cwd = await realpath(await mkdtemp(join(tmpdir(), 'conductor-cwd-')));
      made.push(cwd);
      const expected = join(cwd, 'sub', 'demo.json');

      const tick = await run('tick', ['sub/demo.json', '--dry-run'], cwd);
      const doctor = await run(
        'doctor',
        ['sub/demo.json', '--projects-dir', join(cwd, 'projects')],
        cwd,
      );

      expect(tick).toContain(`cannot read ${expected}`);
      expect(doctor).toContain(`No existe ${expected}.`);
    }
  });
});
