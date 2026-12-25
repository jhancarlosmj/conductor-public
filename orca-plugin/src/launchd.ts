// The Conductor's launchd job, as the panel reads it (jhancarlosmj/conductor#47): whether
// launchd has it, how often it starts a tick, and whether it is an old job that no longer
// ticks (jhancarlosmj/conductor#78). Only `launchctl print` runs, and
// `plutil -extract` on the job's plist when launchctl prints no interval, or has no such
// job and the plist alone says what it would run. Both only read:
// the panel never loads or unloads the job. A person names the job's label in Settings;
// with none, the panel asks launchd nothing.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { Conductor } from './conductor.ts';
import type { LaunchdJob } from './protocol.ts';

/** What one run of `launchctl` gave: its exit code and what it printed. */
export interface LaunchctlResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunLaunchctl = (args: string[]) => Promise<LaunchctlResult>;

/** `launchctl` itself, with no shell; a launchctl that cannot start throws. */
export const runLaunchctl: RunLaunchctl = (args) =>
  new Promise((resolve, reject) => {
    execFile('/bin/launchctl', args, { timeout: 5_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });

/** Reads the StartInterval of the plist at `path`, in seconds; null when it has none. */
export type ReadPlistInterval = (path: string) => Promise<number | null>;

/** The plist's StartInterval through `plutil`, which only reads it. */
export const plistInterval: ReadPlistInterval = (path) =>
  new Promise((resolve) => {
    execFile(
      '/usr/bin/plutil',
      ['-extract', 'StartInterval', 'raw', '-o', '-', path],
      { timeout: 5_000 },
      (error, stdout) => {
        const seconds = Number(stdout.trim());
        resolve(!error && Number.isInteger(seconds) && seconds > 0 ? seconds : null);
      },
    );
  });

/** Reads the ProgramArguments of the plist at `path`; none when it cannot be read. */
export type ReadPlistProgram = (path: string) => Promise<readonly string[]>;

/** The plist's ProgramArguments through `plutil`, which only reads it. */
export const plistProgram: ReadPlistProgram = (path) =>
  new Promise((resolve) => {
    execFile(
      '/usr/bin/plutil',
      ['-extract', 'ProgramArguments', 'json', '-o', '-', path],
      { timeout: 5_000 },
      (error, stdout) => {
        try {
          const program: unknown = error ? [] : JSON.parse(stdout);
          resolve(Array.isArray(program) ? program.filter((arg) => typeof arg === 'string') : []);
        } catch {
          resolve([]);
        }
      },
    );
  });

/** A label as launchd names jobs: no slash, so it names one service of the user's domain. */
const LABEL = /^[\w.-]+$/u;

/** What launchctl says when the domain has no such service. */
const NOT_FOUND = /Could not find service/u;

/** The job's ProgramArguments, as `launchctl print` lists them, one a line. */
const argumentsIn = (printed: string): string[] => {
  const block = /^\s*arguments = \{\n([\s\S]*?)^\s*\}$/mu.exec(printed)?.[1] ?? '';
  return block
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
};

/**
 * The job `label` of user `uid`'s GUI domain, as `launchctl print` gives it; null when the
 * label is no job's name or launchctl fails for another reason, so the panel says nothing
 * of a job it could not read. Which jobs are old is the core's to say, so the
 * panel calls old the same ones the doctor does; one launchd does not have is read from the
 * plist `conductor init` writes for it.
 */
export const readLaunchdJob = async (
  label: string,
  uid: number,
  conductor: Pick<Conductor, 'isOldJob' | 'launchAgentsDir'>,
  run: RunLaunchctl = runLaunchctl,
  readInterval: ReadPlistInterval = plistInterval,
  readProgram: ReadPlistProgram = plistProgram,
): Promise<LaunchdJob | null> => {
  if (!LABEL.test(label)) return null;
  let result: LaunchctlResult;
  try {
    result = await run(['print', `gui/${uid}/${label}`]);
  } catch {
    return null;
  }
  if (result.code !== 0) {
    if (!NOT_FOUND.test(`${result.stderr}\n${result.stdout}`)) return null;
    const program = await readProgram(join(conductor.launchAgentsDir(), `${label}.plist`));
    return { label, loaded: false, intervalSeconds: null, oldJob: conductor.isOldJob(program) };
  }
  const oldJob = conductor.isOldJob(argumentsIn(result.stdout));
  const interval = /^\s*run interval = (\d+) seconds$/mu.exec(result.stdout);
  if (interval) return { label, loaded: true, intervalSeconds: Number(interval[1]), oldJob };
  // A launchctl that prints no interval still names the plist it loaded the job from.
  const plist = /^\s*path = (\/\S.*)$/mu.exec(result.stdout)?.[1];
  const fromPlist = plist ? await readInterval(plist).catch(() => null) : null;
  return { label, loaded: true, intervalSeconds: fromPlist, oldJob };
};

/**
 * `read`, asked again only once its last answer is `ttlMs` old: the live view is read every
 * second, and launchd changes only when a person loads or unloads the job.
 */
export const cachedLaunchd = (
  ttlMs: number,
  read: () => Promise<LaunchdJob | null>,
  now: () => number = Date.now,
): (() => Promise<LaunchdJob | null>) => {
  let last: { at: number; job: Promise<LaunchdJob | null> } | null = null;
  return () => {
    if (last === null || now() - last.at >= ttlMs) last = { at: now(), job: read() };
    return last.job;
  };
};
