// Lays the package out in `.package/`, the folder `pnpm pack` and
// `pnpm publish` pack from (`publishConfig.directory`), as the last step of
// `prepack` (ADR 0021): dist/, LICENSE, README.md, package.json, and in
// node_modules/ the patched Sandcastle with every package it depends on, flat
// as npm expects. It leaves out every source map: Sandcastle's were 13 MB of
// the 18.7 MB of 0.1.1, pnpm packs all the files of a bundled package whatever
// `files` says, and Node reads no map unless asked to.
//
// The files are copies. pnpm hard-links node_modules/ to its store, so a map
// removed in place would go missing from the checkout, or from the store.
import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

interface Manifest {
  readonly version: string;
  readonly dependencies?: Record<string, string>;
  readonly bundleDependencies?: readonly string[];
  readonly publishConfig: { readonly directory: string };
}

const manifestOf = async (folder: string): Promise<Manifest> =>
  JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')) as Manifest;

/** The folder of package `name` as Node finds it from `from`, with its links followed. */
const find = async (name: string, from: string): Promise<string> => {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = await realpath(join(dir, 'node_modules', name)).catch(() => null);
    if (found !== null) return found;
    if (dirname(dir) === dir) throw new Error(`No encuentro ${name} desde ${from}.`);
  }
};

/** Each package of `names` and all they depend on, by name, with its folder. */
const closure = async (names: readonly string[]): Promise<Map<string, string>> => {
  const found = new Map<string, string>();
  const visit = async (name: string, from: string): Promise<void> => {
    const folder = await find(name, from);
    const known = found.get(name);
    if (known === folder) return;
    if (known !== undefined) {
      throw new Error(`Dos versiones de ${name} no caben en un node_modules/ plano.`);
    }
    found.set(name, folder);
    const { dependencies = {} } = await manifestOf(folder);
    for (const dependency of Object.keys(dependencies)) await visit(dependency, folder);
  };
  for (const name of names) await visit(name, ROOT);
  return found;
};

const copy = (from: string, to: string): Promise<void> =>
  cp(from, to, {
    recursive: true,
    filter: (path) => !path.endsWith('.map') && path !== join(from, 'node_modules'),
  });

const { publishConfig, bundleDependencies = [], ...rest } = await manifestOf(ROOT);
const { directory, ...published } = publishConfig;
const stage = join(ROOT, directory);

await rm(stage, { recursive: true, force: true });
await mkdir(stage);
for (const path of ['dist', 'LICENSE', 'README.md'])
  await copy(join(ROOT, path), join(stage, path));
for (const [name, folder] of await closure(bundleDependencies)) {
  await copy(folder, join(stage, 'node_modules', name));
}
// Without `directory`, which means nothing to whoever installs the package.
const manifest = { ...rest, bundleDependencies, publishConfig: published };
await writeFile(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
