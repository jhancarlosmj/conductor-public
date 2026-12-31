// Each vitest run's own temporary folder, removed once the run ends
// (vitest.temp-dir.ts, jhancarlosmj/conductor#91). Each test starts a vitest
// run of its own with one of the repository's configs, on a root that holds
// only a fixture test, and a TMPDIR no one else writes: the fixture makes a
// folder there with mkdtemp, as the suite's tests do, plants a link out of it
// and a folder closed to its owner, and never removes any of it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeFolder } from '../src/folder-copies.ts';
import { HOST_TESTS } from '../vitest.host-tests.ts';
import { RUN_TEMP_PREFIX } from '../vitest.temp-dir.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TIMEOUT_MS = 120_000;

/** The repository's vitest configs, by file name: one per script that runs vitest. */
const CONFIGS = (await readdir(ROOT)).filter((name) => /^vitest(\..+)?\.config\.ts$/.test(name));

/** A fixture test that leaves in tmpdir() what the suite's tests leave. */
const FIXTURE = `
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { it } from 'vitest';

const env = process.env;

it('leaves a folder in the temporary folder', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'conductor-git-'));
  writeFileSync(join(dir, 'file'), '');
  symlinkSync(env.OUTSIDE, join(dir, 'outside'));
  mkdirSync(join(dir, 'closed', 'inner'), { recursive: true });
  writeFileSync(join(dir, 'closed', 'inner', 'file'), '');
  chmodSync(join(dir, 'closed'), 0o500);
  writeFileSync(join(env.MARKS, basename(dirname(dir)) + '-' + basename(dir)), '');
  if (env.WAIT_FOR) {
    while (!existsSync(env.WAIT_FOR)) await delay(100);
    if (!existsSync(join(dir, 'file'))) throw new Error('another run removed this folder');
  }
  if (env.CLOSE_TEMP) chmodSync(dirname(tmpdir()), 0o555);
  if (env.FAIL) throw new Error('a failing test');
});
`;

/** A fixture test that fails naming a file, as test/agent-check.seatbelt.test.ts does. */
const NAMES_A_FILE = `
import { it } from 'vitest';
import { keepOutput } from ${JSON.stringify(join(ROOT, 'test', 'kept-output.ts'))};

it('names the whole output', async () => {
  const log = await keepOutput(process.cwd(), 'fixture', 'the whole output');
  throw new Error('Whole output: ' + log);
});
`;

/** Where each config finds the fixture: a path its include takes and the others' may not. */
const FIXTURE_PATHS = [
  'test/leaves.test.ts',
  HOST_TESTS[0] ?? 'src/host.test.ts',
  'src/leaves.github.test.ts',
  'src/leaves.docker.test.ts',
  'test/leaves.seatbelt.test.ts',
];

interface Place {
  /** The root of the vitest runs: the fixture and the link to vitest. */
  readonly root: string;
  /** The TMPDIR the runs start with, empty but for what they leave. */
  readonly temp: string;
  /** A folder outside the temporary folder, which the fixture links to. */
  readonly outside: string;
  /** One file per fixture test that ran, named `<run folder>-<its folder>`. */
  readonly marks: string;
}

const place = async (): Promise<Place> => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-run-temp-'));
  const at = {
    root: join(dir, 'root'),
    temp: join(dir, 'temp'),
    outside: join(dir, 'outside'),
    marks: join(dir, 'marks'),
  };
  for (const folder of Object.values(at)) await mkdir(folder);
  await writeFile(join(at.outside, 'kept'), 'kept');
  await mkdir(join(at.root, 'node_modules'));
  await symlink(join(ROOT, 'node_modules', 'vitest'), join(at.root, 'node_modules', 'vitest'));
  await writeFile(join(at.root, 'tsconfig.json'), '{}\n');
  for (const path of FIXTURE_PATHS) {
    await mkdir(dirname(join(at.root, path)), { recursive: true });
    await writeFile(join(at.root, path), FIXTURE);
  }
  return at;
};

interface Run {
  readonly code: number | null;
  readonly output: string;
}

/** A vitest run of `config` on the fixture, with `env` on top of this process's. */
const vitest = (at: Place, config: string, env: Record<string, string> = {}): Promise<Run> => {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
  );
  const child = spawn(
    process.execPath,
    [join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--config', join(ROOT, config)],
    {
      cwd: at.root,
      env: { ...inherited, TMPDIR: at.temp, OUTSIDE: at.outside, MARKS: at.marks, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output }));
  });
};

/** The run folders of the fixture tests that ran, one for each run. */
const runFolders = async (at: Place): Promise<string[]> => [
  ...new Set((await readdir(at.marks)).map((mark) => mark.split('-conductor-git-')[0] ?? '')),
];

describe('a vitest run of the suite', () => {
  it('is one of these configs, in every script that runs vitest', async () => {
    const scripts = Object.values(
      (
        JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as {
          scripts: Record<string, string>;
        }
      ).scripts,
    );
    const named = scripts
      .filter((script) => /\bvitest run\b/.test(script))
      .map((script) => /--config (\S+)/.exec(script)?.[1] ?? 'vitest.config.ts');
    expect(new Set(named)).toEqual(new Set(CONFIGS));
  });

  it.each(CONFIGS)(
    'with %s leaves nothing new in TMPDIR when a test fails, and follows no link out',
    { timeout: TIMEOUT_MS },
    async (config) => {
      const at = await place();
      try {
        const run = await vitest(at, config, { FAIL: '1' });

        expect(run.output).toContain('a failing test');
        expect(run.code, run.output).toBe(1);
        const [folder, ...others] = await runFolders(at);
        expect(others).toEqual([]);
        expect(folder?.startsWith(RUN_TEMP_PREFIX)).toBe(true);
        expect(await readdir(at.temp)).toEqual([]);
        expect(await readFile(join(at.outside, 'kept'), 'utf8')).toBe('kept');
      } finally {
        await removeFolder(dirname(at.root));
      }
    },
  );

  it('leaves nothing new in TMPDIR when every test passes', { timeout: TIMEOUT_MS }, async () => {
    const at = await place();
    try {
      const run = await vitest(at, 'vitest.config.ts');

      expect(run.code, run.output).toBe(0);
      expect(await runFolders(at)).toHaveLength(1);
      expect(await readdir(at.temp)).toEqual([]);
    } finally {
      await removeFolder(dirname(at.root));
    }
  });

  it('leaves the whole output a failure names', { timeout: TIMEOUT_MS }, async () => {
    const at = await place();
    try {
      await writeFile(join(at.root, 'test', 'names-a-file.test.ts'), NAMES_A_FILE);
      const run = await vitest(at, 'vitest.config.ts');

      expect(run.code, run.output).toBe(1);
      // Up to the extension: a run with colors puts an escape code after the path.
      const log = /Whole output: (\S+?\.log)/.exec(run.output)?.[1] ?? '';
      expect(await readFile(log, 'utf8')).toBe('the whole output');
      expect(await readdir(at.temp)).toEqual([]);
    } finally {
      await removeFolder(dirname(at.root));
    }
  });

  it(
    "removes only its own folder while another run's tests still run",
    {
      timeout: TIMEOUT_MS,
    },
    async () => {
      const at = await place();
      const signal = join(dirname(at.root), 'go-on');
      try {
        let ended = false;
        const first = vitest(at, 'vitest.seatbelt.config.ts', { WAIT_FOR: signal }).finally(() => {
          ended = true;
        });
        while (!ended && (await readdir(at.marks)).length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const second = await vitest(at, 'vitest.seatbelt.config.ts');
        await writeFile(signal, '');
        const firstRun = await first;

        expect(second.code, second.output).toBe(0);
        expect(firstRun.code, firstRun.output).toBe(0);
        expect(await runFolders(at)).toHaveLength(2);
        expect(await readdir(at.temp)).toEqual([]);
      } finally {
        await writeFile(signal, '');
        await removeFolder(dirname(at.root));
      }
    },
  );

  it('fails, naming the folder, when the folder will not go', { timeout: TIMEOUT_MS }, async () => {
    const at = await place();
    try {
      const run = await vitest(at, 'vitest.seatbelt.config.ts', { CLOSE_TEMP: '1' });

      const [folder] = await runFolders(at);
      expect(run.output).toContain(
        `the run's temporary folder ${join(at.temp, folder ?? '')} could not be removed`,
      );
      expect(run.code, run.output).not.toBe(0);
    } finally {
      await chmod(at.temp, 0o755);
      await removeFolder(dirname(at.root));
    }
  });
});

describe('the host temporary folder', () => {
  it("is this run's own, as the shared setup made it", () => {
    expect(tmpdir().split('/').at(-1)?.startsWith(RUN_TEMP_PREFIX)).toBe(true);
    expect(existsSync(tmpdir())).toBe(true);
  });
});
