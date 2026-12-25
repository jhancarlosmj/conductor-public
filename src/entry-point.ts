// What a command's module does when Node runs it as its entry point
// (jhancarlosmj/conductor#78). `conductor` loads it and calls its `main`, so
// the module alone does nothing: a launchd job from before ADR 0021 that still
// runs `node src/main.ts` would end with 0, with no tick and no word. It fails
// instead, with one line that says what to run and how to fix the job.
import { existsSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The exit code of a module run directly, that of any command called wrong. */
const NOT_AN_ENTRY_EXIT = 2;

/**
 * Whether the module at `url` is the script Node was given. Not
 * `import.meta.main`, which the first releases of Node 24 lack: there an old
 * job would go silent again.
 */
const isEntryPoint = (url: string): boolean => {
  const script = process.argv[1];
  return script !== undefined && existsSync(script) && realpathSync(script) === fileURLToPath(url);
};

/**
 * Fail when the module at `url` is the entry point, saying to run `command`
 * instead; nothing when `conductor` or a test imports it.
 */
export const refuseAsEntryPoint = (url: string, command: string): void => {
  if (!isEntryPoint(url)) return;
  process.stderr.write(
    `src/${basename(fileURLToPath(url))} no se ejecuta directamente: ejecuta ${command}. Un job de launchd debe ejecutar conductor tick <proyecto>; conductor doctor <proyecto> dice cómo arreglarlo.\n`,
  );
  process.exitCode = NOT_AN_ENTRY_EXIT;
};
