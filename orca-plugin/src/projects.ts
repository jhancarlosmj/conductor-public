// The projects the panel's picker offers (jhancarlosmj/conductor#48): the JSON files of
// `~/.conductor/projects/`, where every project lives (jhancarlosmj/conductor#69), never a
// checkout's `projects/`, and `example.json` left out, the template `conductor init` and
// docs/configuration.md point to. Each is loaded with the Conductor's own `loadConfig` to say whether it is
// valid and what it is named. For a valid one, the picker also says whether it is stopped
// or silent, so the listing reads its tick log, its clone's sandbox run declarations and
// what launchd says of its job, as the live view does for the project shown. Nothing is
// read from GitHub.
import { readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { ProjectConfig } from '#conductor/panel-reads.ts';
import type { Conductor } from './conductor.ts';
import { tickStateOf } from './live.ts';
import type { LaunchdJob, ProjectChoice, ProjectListing } from './protocol.ts';

/** The template, never a project of its own. */
const EXAMPLE = 'example.json';

/** Where each project's tick log is, and what launchd says of its job. */
export interface ProjectSources {
  /** The tick log of the project whose configuration is at `path`. */
  readonly tickLogOf: (path: string, config: ProjectConfig) => string;
  /** What launchd says of its job; null with no job to ask about. */
  readonly launchdOf: (path: string, config: ProjectConfig) => Promise<LaunchdJob | null>;
}

/**
 * The JSON files of `dir`, by name; none when it does not exist. A link counts only when
 * what it points to is a file of `dir` too, so no project is read from elsewhere.
 * `conductor panel` answers only for these (web/server.ts).
 */
export const projectFiles = async (dir: string): Promise<string[]> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const real = await realpath(dir);
  const inside = async (name: string) =>
    (await realpath(join(dir, name)).catch(() => '')).startsWith(real + sep);
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.json') || entry.name === EXAMPLE) continue;
    if (entry.isFile() || (entry.isSymbolicLink() && (await inside(entry.name)))) {
      files.push(entry.name);
    }
  }
  return files.sort();
};

/** What the picker says of the project in `dir/file`, or why it does not load. */
const choiceOf = async (
  conductor: Conductor,
  dir: string,
  file: string,
  sources: ProjectSources,
): Promise<ProjectChoice> => {
  const path = join(dir, file);
  let config: ProjectConfig;
  try {
    config = await conductor.loadConfig(path);
  } catch (error) {
    const problem = (error as Error).message;
    return { path, file, name: null, problem, lastTick: null, launchd: null };
  }
  const tickLogPath = sources.tickLogOf(path, config);
  const [lastTick, launchd] = await Promise.all([
    // A clone or a tick log that cannot be read leaves the project without a notice.
    tickStateOf({ conductor, config, tickLogPath }).catch(() => null),
    sources.launchdOf(path, config).catch(() => null),
  ]);
  return { path, file, name: config.name, problem: null, lastTick, launchd };
};

/** The projects in `dir`, each with what the picker says of it. */
export const listProjects = async (
  conductor: Conductor,
  dir: string,
  sources: ProjectSources,
): Promise<ProjectListing> => {
  const files = await projectFiles(dir);
  return {
    folder: dir,
    projects: await Promise.all(files.map((file) => choiceOf(conductor, dir, file, sources))),
  };
};
