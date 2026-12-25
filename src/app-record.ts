// When a project's Conductor started to write as its GitHub App, and as which App
// (ADR 0019, jhancarlosmj/conductor#63). The first tick that gets a token keeps the
// time in ~/.conductor/app-writes/<project>.json, once: from then on a comment with
// the Conductor's mark is the Conductor's only when an App wrote it, on every issue
// of the project. A tick under a new App adds its login and keeps the time. The
// tick, its dry run and the panel read the record (panel-reads.ts), so they tell the
// Conductor's comments apart the same way; only a tick writes it.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectConfig } from './config.ts';
import { appWritesDir } from './host-files.ts';
import type { ConductorAuthors } from './trackers/github-issues.ts';

/** Since when a project's ticks write as its App, and the logins of each App they wrote as. */
export interface AppRecord {
  readonly since: string;
  readonly apps: readonly string[];
}

/** The record of `project` on the host whose folder is `hostDir`. */
export const appRecordPath = (hostDir: string, project: string) =>
  join(appWritesDir(hostDir), `${project}.json`);

const isRecord = (value: unknown): value is AppRecord => {
  if (typeof value !== 'object' || value === null) return false;
  const { since, apps } = value as Record<string, unknown>;
  return (
    typeof since === 'string' &&
    !Number.isNaN(Date.parse(since)) &&
    Array.isArray(apps) &&
    apps.every((app) => typeof app === 'string')
  );
};

/** The record of `project`, or null when no tick of it has written as an App yet. */
export const readAppRecord = async (
  hostDir: string,
  project: string,
): Promise<AppRecord | null> => {
  const path = appRecordPath(hostDir, project);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${path} is not a record of the App's writes`);
  return { since: parsed.since, apps: parsed.apps };
};

/**
 * Keep that `project` ticks as the App `login`: the time `now` only the first
 * time, and the login when it is new. The file is written whole, through a
 * temporary beside it, so a reader never finds half of it.
 */
export const recordApp = async (
  hostDir: string,
  project: string,
  login: string,
  now: Date,
): Promise<AppRecord> => {
  const found = await readAppRecord(hostDir, project);
  if (found?.apps.includes(login)) return found;
  const record: AppRecord = found
    ? { since: found.since, apps: [...found.apps, login] }
    : { since: now.toISOString(), apps: [login] };
  const path = appRecordPath(hostDir, project);
  await mkdir(appWritesDir(hostDir), { recursive: true });
  const written = `${path}.${process.pid}.tmp`;
  await writeFile(written, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rename(written, path);
  return record;
};

/** Who the Conductor's comments are by in a project, from its record. */
export const conductorAuthors = (
  record: AppRecord | null,
  trustedAuthors: readonly string[],
): ConductorAuthors => ({
  apps: record?.apps ?? [],
  people: [...trustedAuthors],
  since: record?.since ?? null,
});

/** Who the Conductor's comments are by in the project `config`, as the host records it. */
export const readConductorAuthors = async (
  hostDir: string,
  config: Pick<ProjectConfig, 'name' | 'trustedAuthors'>,
): Promise<ConductorAuthors> =>
  conductorAuthors(await readAppRecord(hostDir, config.name), config.trustedAuthors);
