// The one executable, `conductor init|doctor|tick` (jhancarlosmj/conductor#68) and the
// panel's commands (#71) and `conductor panel` (#73), as the checkout runs it: through src/cli.ts, through the checkout's own
// bin/conductor, which init names when no conductor is installed, and through
// `pnpm run init|doctor|tick`, which go on working in the checkout.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PANEL_COMMANDS } from './panel-command-names.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const COMMANDS = ['init', 'doctor', 'tick'] as const;
/** The panel as a page (#73), which `pnpm run` does not name. */
const PAGE_COMMANDS = ['panel'] as const;

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (command: string, args: readonly string[], cwd = ROOT) =>
  new Promise<Run>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

const cli = (...args: string[]) => run(process.execPath, [join(ROOT, 'src/cli.ts'), ...args]);

describe('conductor (#68)', () => {
  it('without a command, or with one it does not know, exits with 2 and names them all', async () => {
    for (const args of [[], ['frobnicate']]) {
      const result = await cli(...args);

      expect(result.code, args.join(' ')).toBe(2);
      expect(result.stderr).toContain(
        'uso: conductor <init | doctor | tick | status | answer | hand-back | triage | panel>',
      );
    }
  });

  it('with --help alone, prints every command and exits with 0', async () => {
    const result = await cli('--help');

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      'uso: conductor <init | doctor | tick | status | answer | hand-back | triage | panel>',
    );
  });

  it.each(['--version', '-v'])('with %s, prints the version and exits with 0', async (flag) => {
    const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));

    expect(await cli(flag)).toEqual({ code: 0, stdout: `${version}\n`, stderr: '' });
  });

  it.each([...COMMANDS, ...PANEL_COMMANDS, ...PAGE_COMMANDS])(
    '%s --help prints its usage and exits with 0',
    async (command) => {
      const result = await cli(command, '--help');

      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(new RegExp(`^uso: conductor ${command} `));
    },
  );

  it.each([...COMMANDS, ...PANEL_COMMANDS, ...PAGE_COMMANDS])(
    '%s with an option it does not know exits with 2 and its usage',
    async (command) => {
      const result = await cli(command, '--frobnicate');

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`uso: conductor ${command} `);
    },
  );

  it("runs as the checkout's own bin/conductor, from another folder, as launchd runs it", async () => {
    const result = await run(join(ROOT, 'bin', 'conductor'), ['tick', '--help'], '/');

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^uso: conductor tick /);
  });

  it.each(COMMANDS)('pnpm run %s still runs it in the checkout', async (command) => {
    // `node --run` runs the script as pnpm does, without needing pnpm on PATH.
    const result = await run(process.execPath, ['--run', command, '--', '--help']);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^uso: conductor ${command} `));
  });
});
