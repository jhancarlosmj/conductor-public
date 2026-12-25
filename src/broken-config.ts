// A broken configuration: a project's JSON that a tick cannot load, because
// it is missing or invalid (jhancarlosmj/conductor#79). The tick, and the
// tick in a dry run, say in one line and with no stack trace what is wrong
// and the command that fixes it, the doctor's, and exit with
// INVALID_CONFIG_EXIT. The first tick of each broken configuration also tells
// a person by a notification of macOS, since launchd's job writes only to its
// log; what was told is kept in ~/.conductor/broken-configs/, so the ticks
// after it stay quiet while it stays the same, and a tick that loads forgets
// it. A dry run tells no one and writes nothing.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { ConfigError, isObject, loadConfig, type ProjectConfig } from './config.ts';
import { brokenConfigsDir, hostFolder } from './host-files.ts';

/** EX_CONFIG of sysexits(3): the tick's configuration does not load. */
export const INVALID_CONFIG_EXIT = 78;

/** The doctor's fix for a project's JSON that is missing: init makes it. */
export const MISSING_CONFIG_FIX = 'conductor init <owner/repo>';

/** The doctor's fix for the JSON at `configPath` that does not load, `target` as the tick was run. */
export const unloadableConfigFix = (configPath: string, target: string): string =>
  `corrige ${configPath} y vuelve a ejecutar conductor doctor ${target}`;

/** The one line a tick writes when the configuration of `project` does not load. */
export const brokenConfigLine = (project: string, why: string, fix: string): string =>
  `El proyecto ${project} no carga su configuración: ${why.replace(/\s+/g, ' ').trim()}. Arreglo: ${fix}`;

/** How a person is told, outside the tick log. */
export interface Notifier {
  notify(title: string, message: string): Promise<void>;
}

/** By its path, as the system has it: the tick puts the package's bin/ first on PATH. */
export const OSASCRIPT = '/usr/bin/osascript';

/**
 * A notification of macOS, through osascript. The text goes as arguments,
 * never inside the script, so no quote in it can change what the script does.
 */
export const macNotifier: Notifier = {
  notify: (title, message) =>
    new Promise((done, fail) => {
      const child = spawn(
        OSASCRIPT,
        [
          '-e',
          'on run argv',
          '-e',
          'display notification (item 2 of argv) with title (item 1 of argv)',
          '-e',
          'end run',
          title,
          message,
        ],
        { stdio: 'ignore', timeout: 10_000 },
      );
      child.on('error', fail);
      child.on('close', (code) =>
        code === 0 ? done() : fail(new Error(`osascript exited with ${code}`)),
      );
    }),
};

/** The project's `name` when its JSON still gives one, otherwise its file's name. */
const projectName = async (configPath: string): Promise<string> => {
  const raw: unknown = await readFile(configPath, 'utf8')
    .then((text) => JSON.parse(text) as unknown)
    .catch(() => null);
  const name = isObject(raw) ? raw['name'] : undefined;
  return typeof name === 'string' && name.trim() ? name : basename(configPath, '.json');
};

export type ProjectLoad =
  | { readonly ok: true; readonly config: ProjectConfig }
  | { readonly ok: false; readonly project: string; readonly line: string };

/**
 * The configuration at `configPath`, which `target` named, or, when it does
 * not load, the project's name and the line that says why. It writes nothing,
 * so the dry run loads through it too.
 */
export const loadProject = async (
  configPath: string,
  target: string,
  home: string = homedir(),
): Promise<ProjectLoad> => {
  try {
    return { ok: true, config: await loadConfig(configPath, home) };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const project = await projectName(configPath);
    const fix = existsSync(configPath)
      ? unloadableConfigFix(configPath, target)
      : MISSING_CONFIG_FIX;
    return { ok: false, project, line: brokenConfigLine(project, error.message, fix) };
  }
};

/** The file that keeps what was last told of the JSON at `configPath`. */
const toldFile = (home: string, configPath: string) =>
  join(
    brokenConfigsDir(hostFolder(home)),
    createHash('sha256').update(resolve(configPath)).digest('hex').slice(0, 16),
  );

/**
 * loadProject for a tick: a person is told of a broken configuration the
 * first time it shows, and what was told is forgotten once it loads. What was
 * told is kept before telling, so a record that cannot be written tells no
 * one rather than everyone on every tick; a notification that could not be
 * sent takes its record back, so the next tick tries again. Neither fails the
 * tick: its line says it all the same.
 */
export const loadTickConfig = async (
  configPath: string,
  target: string,
  { home = homedir(), notifier = macNotifier }: { home?: string; notifier?: Notifier } = {},
): Promise<ProjectLoad> => {
  const loaded = await loadProject(configPath, target, home);
  const file = toldFile(home, configPath);
  if (loaded.ok) {
    await rm(file, { force: true }).catch(() => {});
    return loaded;
  }
  if ((await readFile(file, 'utf8').catch(() => null)) === loaded.line) return loaded;
  try {
    await mkdir(brokenConfigsDir(hostFolder(home)), { recursive: true });
    await writeFile(file, loaded.line);
  } catch {
    return loaded;
  }
  await notifier
    .notify(`Conductor: ${loaded.project}`, loaded.line)
    .catch(() => rm(file, { force: true }).catch(() => {}));
  return loaded;
};
