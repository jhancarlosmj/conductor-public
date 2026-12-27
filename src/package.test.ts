// The package npm publishes, @jhancarlosmj/conductor (ADR 0021,
// jhancarlosmj/conductor#68): `pnpm pack` of this checkout, which builds dist/
// first and carries the patched Sandcastle in node_modules/ (ADR 0007),
// installed in a folder of its own as a person's npm installs it. The install
// is offline, with an empty npm cache, so it can take nothing but the tarball:
// no test reaches the registry and nothing is installed globally.
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { place, removePlaces, TOKEN } from '../test/init-place.ts';
import { standInOrca } from '../test/orca-stand-in.ts';
import { PANEL_COMMANDS } from './panel-command-names.ts';
import { body } from '../test/sandcastle-dist.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

/** A build, a pack and an install, each a few seconds. */
const SETUP_TIMEOUT_MS = 180_000;
/** A whole init, its doctor's dry run among its node processes, as in project-init.test.ts. */
const INIT_TIMEOUT_MS = 30_000;

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string) =>
  new Promise<Run>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

/**
 * Sandcastle and every package it depends on, by name and version, as the
 * checkout installed them: each found as Node finds it, in the nearest
 * node_modules/ above the package that needs it.
 */
const sandcastleClosure = async (): Promise<Map<string, string>> => {
  const found = new Map<string, string>();
  const visit = async (name: string, from: string): Promise<void> => {
    let dir = from;
    for (;;) {
      const candidate = join(dir, 'node_modules', name);
      const manifest = await readFile(join(candidate, 'package.json'), 'utf8').catch(() => null);
      if (manifest !== null) {
        const { version, dependencies = {} } = JSON.parse(manifest) as {
          version: string;
          dependencies?: Record<string, string>;
        };
        if (found.has(name)) return;
        found.set(name, version);
        const real = await realpath(candidate);
        for (const dependency of Object.keys(dependencies)) await visit(dependency, real);
        return;
      }
      if (dirname(dir) === dir) throw new Error(`no ${name} above ${from}`);
      dir = dirname(dir);
    }
  };
  await visit('@ai-hero/sandcastle', ROOT);
  return found;
};

let root = '';
/** The paths in the tarball, as `pnpm pack` lists them. */
let files: string[] = [];
/** The folder npm installs into, where the package is installed, and its `conductor`. */
let at = '';
let installed = '';
let conductor = '';
/**
 * This process's environment without the `npm_*` variables of whatever runs
 * the test: pnpm tells its scripts its own config that way, and `npx` passes
 * the person's `~/.npmrc`, whose `allow-scripts` npm refuses in a project's
 * install. The npm this test runs reads only its own flags, as a person's would.
 */
const personEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));

/** A PATH with node and the system's commands, and no conductor on it. */
const PATH = [dirname(process.execPath), '/usr/bin', '/bin'].join(':');

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'conductor-package-'));
  // prepack builds dist/ from src/ now. The JSON follows what the build prints.
  const { stdout } = await exec('pnpm', ['pack', '--json', '--pack-destination', root], {
    cwd: ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  const packed = JSON.parse(stdout.slice(stdout.indexOf('\n{') + 1)) as {
    filename: string;
    files: { path: string }[];
  };
  files = packed.files.map((file) => file.path).sort();

  at = join(root, 'install');
  await mkdir(at);
  await writeFile(join(at, 'package.json'), '{}\n');
  await exec(
    'npm',
    [
      'install',
      '--offline',
      '--cache',
      join(root, 'npm-cache'),
      '--no-audit',
      '--no-fund',
      packed.filename,
    ],
    { cwd: at, env: personEnv() },
  );
  installed = join(at, 'node_modules', '@jhancarlosmj', 'conductor');
  conductor = join(at, 'node_modules', '.bin', 'conductor');
}, SETUP_TIMEOUT_MS);

afterEach(removePlaces);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe('the package npm publishes (#68)', () => {
  it('holds dist/, LICENSE, README.md and package.json, and no projects/ nor any .ts of its own but the Orca plugin’s', () => {
    const own = files.filter((path) => !path.startsWith('node_modules/'));
    const top = new Set(files.map((path) => path.split('/')[0]));

    expect([...top].sort()).toEqual([
      'LICENSE',
      'README.md',
      'dist',
      'node_modules',
      'package.json',
    ]);
    // Orca loads the plugin's .ts and .tsx as they are (#74); Node would load none here.
    expect(
      own.filter((path) => /\.tsx?$/.test(path) && !path.startsWith('dist/orca-plugin/src/')),
    ).toEqual([]);
    expect(own.filter((path) => path.includes('projects/'))).toEqual([]);
    expect(own.filter((path) => path.includes('.test.'))).toEqual([]);
    expect(files).toContain('dist/src/cli.js');
  });

  it('holds in node_modules/ Sandcastle and its dependencies, as the checkout installed them, and nothing else', async () => {
    const shipped = new Map<string, string>();
    for (const path of files.filter((path) =>
      /^node_modules\/(@[^/]+\/)?[^/]+\/package\.json$/.test(path),
    )) {
      const { name, version } = JSON.parse(await readFile(join(installed, path), 'utf8'));
      shipped.set(name, version);
    }

    expect([...shipped].sort()).toEqual([...(await sandcastleClosure())].sort());
  });

  // Sandcastle's source maps were 13 of the 18.7 MB of 0.1.1, and Node reads none of them.
  it('holds no source map, and every other file of Sandcastle and its dependencies as the checkout has it', async () => {
    expect(files.filter((path) => path.endsWith('.map'))).toEqual([]);

    const checkout = join(ROOT, 'node_modules', '@ai-hero', 'sandcastle');
    const bundled = join(installed, 'node_modules', '@ai-hero', 'sandcastle');
    const listed = (await readdir(join(checkout, 'dist'), { recursive: true })).sort();
    // The checkout keeps its own maps: what is packed is a copy, never pnpm's hard links.
    expect(listed).toContain('index.js.map');
    expect((await readdir(join(bundled, 'dist'), { recursive: true })).sort()).toEqual(
      listed.filter((path) => !path.endsWith('.map')),
    );
    for (const path of listed.filter((path) => /\.(js|ts)$/.test(path))) {
      expect(await readFile(join(bundled, 'dist', path), 'utf8')).toBe(
        await readFile(join(checkout, 'dist', path), 'utf8'),
      );
    }
  });

  it('runs with source maps turned on and warns of none missing', async () => {
    const result = await run(
      process.execPath,
      [
        '--enable-source-maps',
        '--input-type=module',
        '-e',
        "await import('@ai-hero/sandcastle/sandboxes/seatbelt'); await import('./cli.js');",
        '--',
        'conductor',
        'tick',
        '--help',
      ],
      { PATH, HOME: root },
      join(installed, 'dist', 'src'),
    );

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^uso: conductor tick /);
  });

  it('carries the patched Sandcastle, the one the Conductor imports, and npm fetches no other (ADR 0007)', async () => {
    const own = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    const bundled = await realpath(join(installed, 'node_modules', '@ai-hero', 'sandcastle'));
    const { stdout } = await exec(
      process.execPath,
      ['--input-type=module', '-e', "console.log(import.meta.resolve('@ai-hero/sandcastle'))"],
      { cwd: join(installed, 'dist', 'src') },
    );

    expect((await realpath(fileURLToPath(stdout.trim()))).startsWith(bundled + sep)).toBe(true);
    expect(JSON.parse(await readFile(join(bundled, 'package.json'), 'utf8')).version).toBe(
      own.dependencies['@ai-hero/sandcastle'],
    );
    for (const file of ['unpin-tree.js', 'read-env-file.js']) {
      await expect(access(join(bundled, 'dist', file))).resolves.toBe(undefined);
    }
    const index = await readFile(join(bundled, 'dist', 'index.js'), 'utf8');
    expect(index).toContain("import { ENV_FILE_KEYS, readEnvFile } from './read-env-file.js';");
    expect(body(index, 'var resolveEnv =')).toContain('readEnvFile(repoDir)');
    // The one Sandcastle of the install is the bundled one.
    await expect(access(join(at, 'node_modules', '@ai-hero'))).rejects.toThrow();
    const lock = JSON.parse(await readFile(join(at, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { inBundle?: boolean }>;
    };
    expect(
      lock.packages['node_modules/@jhancarlosmj/conductor/node_modules/@ai-hero/sandcastle'],
    ).toMatchObject({ inBundle: true });
  });

  it('resolves every dependency of the bundled Sandcastle within the install, and loads it', async () => {
    const listed = await run(
      'npm',
      ['ls', '--all', '--offline', '--json'],
      { PATH, HOME: root },
      at,
    );
    const { stdout } = await exec(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "const { createSandbox } = await import('@ai-hero/sandcastle');",
          "const { seatbelt } = await import('@ai-hero/sandcastle/sandboxes/seatbelt');",
          "const { noSandbox } = await import('@ai-hero/sandcastle/sandboxes/no-sandbox');",
          'console.log(typeof createSandbox, typeof seatbelt, typeof noSandbox);',
        ].join(' '),
      ],
      { cwd: join(installed, 'dist', 'src') },
    );

    expect(listed.stderr).toBe('');
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).not.toHaveProperty('problems');
    expect(stdout.trim()).toBe('function function function');
  });

  it('refuses to pack with npm, which bundles the pnpm-linked Sandcastle without its dependencies', async () => {
    const destination = join(root, 'npm-pack');
    await mkdir(destination);

    const result = await run(
      'npm',
      ['pack', '--ignore-scripts=false', '--pack-destination', destination],
      // A person's shell, without what the pnpm running this test tells its scripts.
      personEnv(),
      ROOT,
    );

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('pnpm pack');
    expect(await readdir(destination)).toEqual([]);
  });

  it("carries the web panel's built page and its server (ADR 0022)", () => {
    for (const file of ['index.html', 'panel.js', 'panel.css', 'server.js']) {
      expect(files).toContain(`dist/web-panel/${file}`);
    }
  });

  it('carries the Orca plugin whole, without its tests, and conductor panel install gives Orca its folder (#74)', async () => {
    const plugin = join(await realpath(installed), 'dist', 'orca-plugin');
    const manifest = JSON.parse(await readFile(join(plugin, 'orca-plugin.json'), 'utf8')) as {
      main: string;
      contributes: { panels: { entry: string }[] };
    };
    // Every module the worker and the panel load, or take a type from, is in the folder.
    const pending = [manifest.main, ...manifest.contributes.panels.map(({ entry }) => entry)];
    const seen = new Set(pending);
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      const code = await readFile(join(plugin, path), 'utf8');
      expect(code).toBe(await readFile(join(ROOT, 'orca-plugin', path), 'utf8'));
      for (const [, specifier = ''] of code.matchAll(/from '(\.[^']+)'/g)) {
        const next = join(dirname(path), specifier);
        if (!seen.has(next)) pending.push(next);
        seen.add(next);
      }
    }
    expect(seen).toContain('src/protocol.ts');
    expect(
      files.filter((path) => /^dist\/orca-plugin\/.*(\.check\.|demo|fixtures)/.test(path)),
    ).toEqual([]);

    const bin = join(root, 'orca-bin');
    await mkdir(bin);
    const orcaCalls = await standInOrca(bin);
    const env = { PATH: `${bin}:${PATH}`, HOME: root };
    const result = await run(conductor, ['panel', 'install'], env, root);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await orcaCalls()).toEqual([['plugin', 'install', plugin]]);
    // The folder the plugin's worker reads the Conductor's code from.
    expect(result.stdout).toContain(`${dirname(plugin)}\n`);
  });

  it("carries the starter policy's templates, as the checkout keeps them (#70)", async () => {
    for (const name of ['policy.json', 'release-reviewer.md']) {
      expect(files).toContain(`dist/templates/starter-policy/${name}`);
      expect(
        await readFile(join(installed, 'dist', 'templates', 'starter-policy', name), 'utf8'),
      ).toBe(await readFile(join(ROOT, 'templates', 'starter-policy', name), 'utf8'));
    }
  });

  it('conductor panel serves the page from the installed package, its worker reading with the package’s own code (#73)', async () => {
    const child = spawn(conductor, ['panel', '--no-open'], {
      cwd: root,
      env: { PATH, HOME: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    try {
      const address = await new Promise<URL>((resolve, reject) => {
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
          const found = /El panel está en (\S+)/.exec(stdout);
          if (found?.[1]) resolve(new URL(found[1]));
        });
        child.on('close', () => reject(new Error(`conductor panel exited: ${stderr}`)));
      });
      expect(address.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const token = address.searchParams.get('token') ?? '';
      expect(token).not.toBe('');

      const page = await fetch(address);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<script type="module" src="panel.js"></script>');
      expect((await fetch(new URL('panel.js', address))).status).toBe(200);
      // The listing loads the Conductor's code, here the package's dist/src/panel-reads.js,
      // and lists the empty ~/.conductor/projects/ of the test's home.
      const listing = await fetch(new URL('request', address), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conductor-token': token },
        body: JSON.stringify({ name: 'projects.list', input: null, project: '' }),
      });
      expect(await listing.json()).toMatchObject({ ok: true, output: { ok: true } });
      expect((await fetch(new URL('request', address), { method: 'POST' })).status).toBe(403);
    } finally {
      child.kill('SIGINT');
    }
    expect(await exited).toBe(0);
    expect(stderr).toBe('');
  });

  it("carries the GitHub App's wizard, executable, where the doctor names it (#62)", async () => {
    expect(files).toContain('dist/scripts/create-github-app.sh');
    const shipped = join(installed, 'dist', 'scripts', 'create-github-app.sh');
    await expect(access(shipped, constants.X_OK)).resolves.toBe(undefined);
    expect(await readFile(shipped, 'utf8')).toBe(
      await readFile(join(ROOT, 'scripts', 'create-github-app.sh'), 'utf8'),
    );
  });

  it("carries bin/git, executable, where the host's git commands find it (ADR 0005)", async () => {
    expect(files).toContain('dist/bin/git');
    await expect(access(join(installed, 'dist', 'bin', 'git'), constants.X_OK)).resolves.toBe(
      undefined,
    );
    // host-git.ts puts ../bin of its own folder first on PATH.
    expect(await readdir(join(installed, 'dist', 'src'))).toContain('host-git.js');
  });

  it('names itself, its executable and its licence as ADR 0021 says, and the checkout its node', async () => {
    const own = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    const shipped = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));

    expect(shipped).toMatchObject({
      name: '@jhancarlosmj/conductor',
      license: 'MIT',
      bin: { conductor: 'dist/src/cli.js' },
      engines: own.engines,
    });
    expect(shipped).not.toHaveProperty('private');
    expect(await readFile(join(installed, 'LICENSE'), 'utf8')).toContain('MIT License');
  });

  it('conductor --version prints the version of the package', async () => {
    const { version } = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));

    expect(await run(conductor, ['--version'], { PATH, HOME: root }, root)).toMatchObject({
      code: 0,
      stdout: `${version}\n`,
    });
  });

  // The panel's commands load the panel's own modules, which the package carries built (#71).
  it.each(['tick', 'init', 'doctor', ...PANEL_COMMANDS, 'panel'])(
    'conductor %s --help exits with 0',
    async (command) => {
      const result = await run(conductor, [command, '--help'], { PATH, HOME: root }, root);

      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(new RegExp(`^uso: conductor ${command} `));
    },
  );

  it('init with no conductor on PATH says how to install it and writes nothing (#69)', async () => {
    const projects = join(root, 'projects');
    const agents = join(root, 'LaunchAgents');

    const result = await run(
      process.execPath,
      [
        join(installed, 'dist', 'src', 'cli.js'),
        'init',
        'owner/demo',
        '--projects-dir',
        projects,
        '--launch-agents',
        agents,
      ],
      { PATH, HOME: root },
      root,
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('npm i -g @jhancarlosmj/conductor');
    await expect(access(projects)).rejects.toThrow();
    await expect(access(agents)).rejects.toThrow();
  });

  it(
    'init makes a project from the installed package, its doctor passing, with the job naming the installed conductor',
    async () => {
      const at = await place({
        cli: join(installed, 'dist', 'src', 'cli.js'),
        conductor,
        cwd: root,
      });

      const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      const plist = await readFile(
        join(at.agents, `com.${userInfo().username}.conductor.demo.plist`),
        'utf8',
      );
      expect(plist).toContain(
        `    <string>${await realpath(join(installed, 'dist', 'src', 'cli.js'))}</string>\n    <string>tick</string>`,
      );
      expect(plist).not.toContain(ROOT);
      const doctor = result.stdout.slice(result.stdout.indexOf('- Ejecuto el doctor.'));
      expect(doctor).toContain('✓ Un tick en seco termina.');
      expect(doctor).toContain('demo (owner/demo): tick en seco, no escribe nada.');
      expect(doctor).toContain('Todo en orden.');
    },
    INIT_TIMEOUT_MS,
  );

  it(
    'init from the installed package proposes the starter policy from its own templates (#70)',
    async () => {
      const at = await place({
        cli: join(installed, 'dist', 'src', 'cli.js'),
        conductor,
        cwd: root,
        policy: false,
      });

      const result = await at.run(['owner/demo'], `sí\nsí\n${TOKEN}\n`);

      expect(result.stderr).toBe('');
      expect((await at.ghState()).pulls).toEqual([
        expect.objectContaining({ headRefName: 'conductor/starter-policy', baseRefName: 'main' }),
      ]);
      const shown = await exec(
        'git',
        ['--git-dir', at.fixture.origin, 'show', 'conductor/starter-policy:.conductor/policy.json'],
        { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
      );
      expect(shown.stdout).toBe(
        await readFile(
          join(installed, 'dist', 'templates', 'starter-policy', 'policy.json'),
          'utf8',
        ),
      );
      expect(result.stdout).toContain('✗ owner/demo no tiene política');
    },
    INIT_TIMEOUT_MS,
  );
});
