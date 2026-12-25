// Builds the web panel (ADR 0022): src/panel.tsx, the same view Orca draws, bundled by
// esbuild with `orca` resolved to web/orca.ts, into a page that `conductor panel` serves,
// and beside it that server, web/server.ts with the panel's worker, bundled for Node into
// server.js (jhancarlosmj/conductor#73). `pnpm run build:web` writes both to dist/web-panel/
// when the package is packed, so the package carries them built and installs no bundler. `node orca-plugin/scripts/build-web.ts
// <dir>` writes it elsewhere.
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildOptions, Plugin } from 'esbuild';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The files the page is made of, in the folder the build writes. */
export const PAGE_FILES = ['index.html', 'panel.js', 'panel.css'] as const;

/** `orca` and its JSX runtimes are the web page's own modules. */
const orcaOnThePage: Plugin = {
  name: 'orca-on-the-page',
  setup(build) {
    build.onResolve({ filter: /^orca(\/jsx-runtime|\/jsx-dev-runtime)?$/ }, ({ path }) => ({
      path: here(path === 'orca' ? '../web/orca.ts' : '../web/jsx-runtime.ts'),
    }));
    build.onResolve({ filter: /^orca\// }, ({ path }) => ({
      errors: [{ text: `${path} has no web counterpart: the panel's view may import only orca` }],
    }));
  },
};

/** What esbuild is given, for the page and for the tests that run the same bundle. */
export const bundleOptions = (): BuildOptions => ({
  entryPoints: [here('../web/main.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'orca',
  plugins: [orcaOnThePage],
  minify: true,
  legalComments: 'none',
  logLevel: 'silent',
});

/**
 * The worker runs on Node with no `orca` module: it imports Orca's only as types, which the
 * bundle drops, and one it imported to run would stop the build.
 */
const noOrcaOnTheServer: Plugin = {
  name: 'no-orca-on-the-server',
  setup(build) {
    build.onResolve({ filter: /^orca(\/|$)/ }, ({ path, importer }) => ({
      errors: [{ text: `${importer} imports ${path}, which conductor panel cannot run` }],
    }));
  },
};

/**
 * What esbuild is given for the server: web/server.ts and the worker, for Node. The worker
 * loads the Conductor's code from its install at run time, so none of it is bundled.
 */
export const serverBundleOptions = (): BuildOptions => ({
  entryPoints: [here('../web/server.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  plugins: [noOrcaOnTheServer],
  legalComments: 'none',
  logLevel: 'silent',
});

/** Writes the page and its server into `outdir`. */
export async function buildWebPanel(outdir: string): Promise<void> {
  const { build } = await import('esbuild');
  await mkdir(outdir, { recursive: true });
  await build({ ...bundleOptions(), outfile: join(outdir, 'panel.js') });
  await build({ ...serverBundleOptions(), outfile: join(outdir, 'server.js') });
  await copyFile(here('../web/index.html'), join(outdir, 'index.html'));
  await copyFile(here('../web/panel.css'), join(outdir, 'panel.css'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outdir = process.argv[2] ?? here('../../dist/web-panel');
  try {
    await buildWebPanel(outdir);
    console.log(`El panel web está en ${outdir}.`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
