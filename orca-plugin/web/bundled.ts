// A view as the web page runs it, for the tests: bundled by esbuild with `orca` resolved to
// web/orca.ts and minified, with the options scripts/build-web.ts builds the page with, together
// with the test harness, so both share one web runtime. Orca's test runtime imports no package,
// so a plain `node` bundles it.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PageOptions, TestPage } from './testing.ts';

export type Bundled = { start(options: PageOptions): Promise<TestPage> };

const BUILD = `
import { build } from 'esbuild';
import { bundleOptions } from ${JSON.stringify(new URL('../scripts/build-web.ts', import.meta.url).href)};
const [contents, outfile] = process.argv.slice(1);
await build({
  ...bundleOptions(),
  entryPoints: undefined,
  stdin: { contents, resolveDir: ${JSON.stringify(new URL('.', import.meta.url).pathname)}, loader: 'tsx' },
  platform: 'node',
  outfile,
});
`;

/**
 * Bundles `contents`, a module in web/ that exports `start(options)`, and imports it. The
 * bundle's folder is removed once it is imported.
 */
export async function bundle(contents: string): Promise<Bundled> {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-web-panel-'));
  try {
    const file = join(dir, 'bundle.mjs');
    await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', BUILD, contents, file],
      {
        cwd: new URL('..', import.meta.url).pathname,
      },
    );
    // Imported from a data address, so nothing is left to read from the folder.
    const source = await readFile(file, 'utf8');
    return (await import(`data:text/javascript,${encodeURIComponent(source)}`)) as Bundled;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

let panel: Promise<Bundled> | null = null;

/** src/panel.tsx as the page runs it, built once per test file. */
export function bundledPanel(): Promise<Bundled> {
  panel ??= bundle(
    [
      "import * as panel from '../src/panel.tsx';",
      "import { startPage } from './testing.ts';",
      'export const start = async (options) => startPage(panel, options);',
    ].join('\n'),
  );
  return panel;
}
