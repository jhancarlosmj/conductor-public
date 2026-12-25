// The fast suite in a checkout where Orca never ran (jhancarlosmj/conductor#75):
// orca-plugin/tsconfig.json extends orca-plugin/.orca/types/tsconfig.json,
// which only `orca plugin types` writes. src/panel-commands.test.ts loads the
// panel's modules themselves, which must still transform, so that the host
// tests pass in a fresh clone too. No file of the agent tests loads them, so
// `check:agent` passes there with or without this: src/panel.test.ts imports
// only a type of the panel, which the transform drops.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

it(
  "loads the panel's modules in a checkout where Orca never generated its types",
  { timeout: 120_000 },
  async () => {
    // The tracked files as they are now, as a fresh clone has them: no
    // orca-plugin/.orca/, which only `orca plugin types` writes.
    const copy = await mkdtemp(join(tmpdir(), 'conductor-no-orca-'));
    try {
      const { stdout } = await exec(
        'git',
        ['ls-files', '--cached', '--others', '--exclude-standard'],
        {
          cwd: ROOT,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      for (const path of stdout.split('\n').filter(Boolean)) {
        if (!existsSync(join(ROOT, path))) continue;
        await mkdir(dirname(join(copy, path)), { recursive: true });
        await copyFile(join(ROOT, path), join(copy, path));
      }
      await symlink(join(ROOT, 'node_modules'), join(copy, 'node_modules'));
      expect(existsSync(join(copy, 'orca-plugin', '.orca'))).toBe(false);

      const run = await exec(
        process.execPath,
        [join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'src/panel-commands.test.ts'],
        { cwd: copy, maxBuffer: 16 * 1024 * 1024 },
      ).then(
        () => ({ code: 0, output: '' }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({
          code: error.code ?? 1,
          output: `${error.stdout ?? ''}${error.stderr ?? ''}`,
        }),
      );
      expect(run.code, run.output.slice(-4000)).toBe(0);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  },
);
