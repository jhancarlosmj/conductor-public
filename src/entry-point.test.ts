// The modules of `conductor init`, `doctor` and `tick` run as an entry point
// (jhancarlosmj/conductor#78): an old launchd job that runs src/main.ts must
// fail and say so, where it ended with 0, no tick and no word.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** `node <args>` from the checkout, as an old job's WorkingDirectory had it. */
const node = (...args: readonly string[]) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

const ENTRIES = [
  { file: 'src/main.ts', args: ['projects/example.json'], runs: 'conductor tick <proyecto>' },
  { file: 'src/init.ts', args: ['owner/demo'], runs: 'conductor init <owner/repo>' },
  { file: 'src/doctor.ts', args: ['projects/example.json'], runs: 'conductor doctor <proyecto>' },
];

describe('a command module run as an entry point (#78)', () => {
  it.each(ENTRIES)(
    'node $file fails with one line that says to run $runs, and how to fix a job',
    async ({ file, args, runs }) => {
      const { code, stdout, stderr } = await node(file, ...args);

      expect(code).toBe(2);
      expect(stdout).toBe('');
      expect(stderr).toMatch(/^[^\n]+\n$/);
      expect(stderr).toContain(`${file} no se ejecuta directamente: ejecuta ${runs}.`);
      expect(stderr).toContain('conductor tick <proyecto>');
      expect(stderr).toContain('conductor doctor <proyecto>');
    },
  );

  it('fails too with a flag, and through a link to the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-entry-'));
    made.push(dir);
    const link = join(dir, 'main.ts');
    await symlink(join(ROOT, 'src', 'main.ts'), link);

    for (const file of ['src/main.ts', link]) {
      const { code, stderr } = await node(file, 'projects/example.json', '--dry-run');
      expect(code).toBe(2);
      expect(stderr).toContain('conductor tick <proyecto>');
    }
  });

  it.each(ENTRIES)('importing $file says nothing and does nothing', async ({ file }) => {
    const url = pathToFileURL(join(ROOT, file)).href;

    expect(await node('--input-type=module', '--eval', `await import('${url}')`)).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });
  });
});
