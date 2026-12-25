// The web build (ADR 0022): `node orca-plugin/scripts/build-web.ts <dir>` exits with 0 and
// writes a page that needs nothing else, and esbuild, which builds it, is a development
// dependency the package does not install.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assert, test } from 'orca/testing';

const repo = new URL('../../', import.meta.url).pathname;

test('the web build exits with 0 and writes the page, its script, its styles and its server', async () => {
  const outdir = await mkdtemp(join(tmpdir(), 'conductor-web-build-'));
  try {
    await checkBuild(outdir);
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});

/** Builds the page into `outdir` and checks what it wrote. */
async function checkBuild(outdir: string): Promise<void> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['orca-plugin/scripts/build-web.ts', outdir],
    { cwd: repo },
  );
  assert.match(stdout, /El panel web está en/);
  assert.deepEqual((await readdir(outdir)).sort(), [
    'index.html',
    'panel.css',
    'panel.js',
    'server.js',
  ]);
  const page = await readFile(join(outdir, 'index.html'), 'utf8');
  assert.match(page, /<script type="module" src="panel\.js"><\/script>/);
  assert.match(page, /<link rel="stylesheet" href="panel\.css"/);
  const script = await readFile(join(outdir, 'panel.js'), 'utf8');
  // Everything is in the bundle: no import is left for the browser to resolve.
  assert.equal(/\bimport\s*[\w{*][^;]*from\s*["']/.test(script), false);
  assert.match(script, /Leer de nuevo/, "the panel's view is in it");
  // The server of `conductor panel`, with the worker in it: it imports only Node's own
  // modules, so the package runs it with no .ts and no dependency (ADR 0021, #73).
  const server = await readFile(join(outdir, 'server.js'), 'utf8');
  const imported = [...server.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map(([, from]) => from);
  assert.ok(imported.length > 0);
  assert.deepEqual(
    imported.filter((from) => !from?.startsWith('node:')),
    [],
  );
  assert.match(server, /startPanelServer/);
  assert.match(server, /ticket\.handBack/, "the worker's handlers are in it");
  // Loaded by a Node of its own, as the package's conductor loads it.
  const { stdout: loaded } = await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '-e',
    'const m = await import(process.argv[1]); console.log(typeof m.startPanelServer);',
    join(outdir, 'server.js'),
  ]);
  assert.equal(loaded.trim(), 'function');
}

test('a build that fails exits with a code other than 0', async () => {
  const run = promisify(execFile)(
    process.execPath,
    ['orca-plugin/scripts/build-web.ts', '/dev/null/cannot-write-here'],
    { cwd: repo },
  );
  await assert.rejects(run);
});

test('esbuild is a development dependency, and the package builds the page when it is packed', async () => {
  const manifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  assert.equal(manifest.dependencies?.['esbuild'], undefined);
  assert.match(manifest.devDependencies?.['esbuild'] ?? '', /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.scripts?.['build:web'], 'node orca-plugin/scripts/build-web.ts');
  assert.match(manifest.scripts?.['prepack'] ?? '', /node --run build:web/);
});
