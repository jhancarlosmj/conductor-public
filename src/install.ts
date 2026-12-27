// Where this Conductor runs from (jhancarlosmj/conductor#68): a checkout,
// which runs src/*.ts, or the installed package, which runs dist/src/*.js
// that tsc built from them (ADR 0021). Both keep src/ and bin/ side by side,
// so the same relative paths serve both.
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const own = fileURLToPath(import.meta.url);

/** The folder that holds src/ and bin/: the checkout, or dist/ of the package. */
export const conductorRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

/** The version of the package this install is, from the package.json beside src/, or beside dist/. */
export const ownVersion = (): string => {
  const beside = join(conductorRoot, 'package.json');
  const path = existsSync(beside) ? beside : join(conductorRoot, '..', 'package.json');
  return (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version;
};

/** The executable's own module, as this install runs it: cli.ts, or the cli.js built from it. */
export const cliPath = join(conductorRoot, 'src', `cli${extname(own)}`);

/**
 * The `conductor` of a checkout, bin/conductor, which runs its .ts files; the
 * package has none, since npm links its own.
 */
export const checkoutConductor = (): string | undefined => {
  const path = join(conductorRoot, 'bin', 'conductor');
  return existsSync(path) ? path : undefined;
};
