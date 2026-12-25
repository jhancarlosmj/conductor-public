// `pnpm run build` (ADR 0021): what it emits is checked for types first, by the build itself,
// since tsconfig.build.json only emits (jhancarlosmj/conductor#71).
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

/** Two whole `tsc` programs, under a second alone but far longer on a busy host. */
const TSC_TIMEOUT_MS = 60_000;

/** The `tsc` the build runs, on `project`, with `--listFiles` and no output. */
const filesOf = async (project: string): Promise<string[]> => {
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  const { stdout } = await exec(process.execPath, [tsc, '--project', project, '--listFilesOnly'], {
    cwd: ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout
    .split('\n')
    .filter((path) => path.startsWith(ROOT) && !path.includes('/node_modules/'))
    .map((path) => path.slice(ROOT.length))
    .sort();
};

describe('the build (#71)', () => {
  it('checks types before it emits', async () => {
    const { scripts } = JSON.parse(await readFile(`${ROOT}package.json`, 'utf8')) as {
      scripts: Record<string, string>;
    };
    const steps = (scripts['build'] ?? '').split('&&').map((step) => step.trim());

    expect(steps.indexOf('node --run typecheck')).toBeGreaterThan(-1);
    expect(steps.indexOf('node --run typecheck')).toBeLessThan(
      steps.indexOf('tsc --project tsconfig.build.json'),
    );
  });

  // Orca's CLI is on a person's host alone, so the check of the panel does it, not a test (#74).
  it('check:panel has Orca validate the plugin as the package carries it, built just before', async () => {
    const { scripts } = JSON.parse(await readFile(`${ROOT}package.json`, 'utf8')) as {
      scripts: Record<string, string>;
    };
    const steps = (scripts['check:panel'] ?? '').split('&&').map((step) => step.trim());

    expect(steps.indexOf('node --run build')).toBeGreaterThan(-1);
    expect(steps.indexOf('node --run build')).toBeLessThan(
      steps.indexOf('orca plugin validate dist/orca-plugin'),
    );
  });

  it(
    'typecheck checks every file the build emits',
    async () => {
      const checked = new Set(await filesOf('tsconfig.json'));
      const emitted = await filesOf('tsconfig.build.json');

      expect(emitted).toContain('orca-plugin/src/requests.ts');
      expect(emitted.filter((path) => !checked.has(path))).toEqual([]);
    },
    TSC_TIMEOUT_MS,
  );
});
