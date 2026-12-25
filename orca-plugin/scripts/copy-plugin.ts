// Copies the Orca plugin into the package (ADR 0022, jhancarlosmj/conductor#74): its manifest
// and src/ as they are, since Orca loads .ts and .tsx without a build, but not the tests, the
// scenarios of `orca plugin check` or the demonstration project. `pnpm run build` writes it to
// dist/orca-plugin/, where `conductor panel install` finds it and where tsc leaves, as .js,
// the modules of src/ the panel's commands load. It leaves out tsconfig.json, which only
// editors and `tsc` read, and which extends the typings `orca plugin types` writes: Orca
// compiles the .tsx with options of its own, and draws the panel without it (Orca 1.4.321).
import { cp } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** What only the plugin's development runs. */
const DEVELOPMENT = /\.(test|check)\.tsx?$|^(demo|fixtures)\.ts$/;

const outdir = here('../../dist/orca-plugin');
await cp(here('../orca-plugin.json'), join(outdir, 'orca-plugin.json'));
await cp(here('../src'), join(outdir, 'src'), {
  recursive: true,
  filter: (path) => !DEVELOPMENT.test(basename(path)),
});
