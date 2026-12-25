// What changes while the Conductor panel (jhancarlosmj/conductor#3) watches, read from
// the clone and the tick log alone, so the panel can follow it every second without
// asking the tracker. Which sandbox runs are going on is the Conductor's to say: each
// run site declares its run as it opens and withdraws it as it closes, and the core's
// readSandboxRuns gives those whose process lives, with the slots and tickets a live tick holds
// (ADR 0010). The panel only shapes what it returns, and reads the end of a run's log to
// show it.
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import type { ProjectConfig } from '#conductor/panel-reads.ts';
import { filesIn, journalReader, readEnd, type FileStamp, type StatOf } from './clone.ts';
import { codeChanged, type Conductor } from './conductor.ts';
import type { SandboxRun, LastTick, LaunchdJob, Live, RunText } from './protocol.ts';
import { readTickLog } from './tick-log.ts';

/** How much of a log's end is read to find its latest run. */
const LOG_READ_BYTES = 256 * 1024;
/**
 * How much of the end of a run's notes is read for its latest run (jhancarlosmj/conductor#38):
 * as much as of its log, since the notes hold only part of what the log does, so a run whose
 * opening line is in the end read of its log has it in the end read of its notes too.
 */
const NOTES_READ_BYTES = LOG_READ_BYTES;
/** How much of the latest run the panel shows. */
const TAIL_CHARS = 12 * 1024;
/** How much of the tick log's end is read for the last tick. */
const TICK_LOG_READ_BYTES = 64 * 1024;
/** How far back the tick log is read, at most, for the line that ends the latest tick. */
const TICK_LOG_MAX_READ_BYTES = 4 * 1024 * 1024;

export interface LiveSources {
  readonly conductor: Conductor;
  readonly config: ProjectConfig;
  readonly tickLogPath: string;
  /**
   * The host's folder, `~/.conductor` unless Settings names another, whose host.json and
   * locks give the host's slots (jhancarlosmj/conductor#51). Left out, the panel reads none.
   */
  readonly hostDir?: string;
  /** How each file is stat'ed; `stat` unless a test counts the calls. */
  readonly stat?: StatOf;
  /**
   * What launchd says of the Conductor's job, when Settings names it
   * (jhancarlosmj/conductor#47). Left out, the panel asks launchd nothing.
   */
  readonly launchd?: () => Promise<LaunchdJob | null>;
}

/**
 * The latest run in the end of a log or of its notes: the line that opened it, null when
 * none is in that end, and what it printed after. Each holds every run of its branch and
 * name, each opened with a line of its own.
 */
const latestRun = (conductor: Conductor, raw: string): { start: string | null; body: string } => {
  // A log written with CRLF still has its runs told apart (jhancarlosmj/conductor#37).
  const end = raw.replaceAll('\r\n', '\n');
  const starts = [...end.matchAll(new RegExp(conductor.RUN_STARTED.source, 'gm'))];
  const last = starts.at(-1);
  if (!last) return { start: null, body: end };
  return {
    start: last[0],
    body: end.slice((last.index ?? 0) + last[0].length).replace(/^\n/, ''),
  };
};

/**
 * The end of `body` the panel shows: at most TAIL_CHARS, from a line's start when one
 * falls inside them, so a long line with no break is still cut (jhancarlosmj/conductor#37).
 */
const tailOf = (body: string) => {
  if (body.length <= TAIL_CHARS) return body;
  const from = body.length - TAIL_CHARS;
  const line = body.indexOf('\n', from);
  return body.slice(line === -1 ? from : line + 1);
};

/** The notes the host writes beside the run log at `path` (jhancarlosmj/conductor#38). */
export const notesPathOf = (conductor: Conductor, path: string): string =>
  conductor.runNotesPath(path);

/**
 * The notes of the log's latest run, `log`, from the notes beside the log at `path`; null
 * when that run has none. They are that run's only when their latest part opens with the
 * line that opened it in the log: a run from before the notes, or whose notes could not
 * start, leaves the notes at an earlier run. When the log's run started before the end
 * read of it, neither end read has an opening line, and its notes are taken as they are:
 * only notes that could not start in such a long run would be another run's. A run whose notes stopped part way says so in its log,
 * and its notes would leave out the rest. A link, or anything but a file of its own, is
 * never read: the log still shows.
 */
const notesOf = async (
  conductor: Conductor,
  path: string,
  log: { start: string | null; body: string },
): Promise<string | null> => {
  if (log.body.includes(conductor.RUN_NOTES_STOPPED)) return null;
  let raw: string;
  try {
    raw = await readEnd(notesPathOf(conductor, path), NOTES_READ_BYTES, { plain: true });
  } catch {
    return null;
  }
  const notes = latestRun(conductor, raw);
  if (log.start !== null && notes.start !== log.start) return null;
  return tailOf(notes.body);
};

/** What the latest run of the log at `path` printed, and its notes, cut to what the panel shows. */
export const latestRunOf = async (conductor: Conductor, path: string): Promise<RunText> => {
  const log = latestRun(conductor, await readEnd(path, LOG_READ_BYTES, { plain: true }));
  return { log: tailOf(log.body), notes: await notesOf(conductor, path, log) };
};

/** What a run with no log to read shows. */
const NO_TEXT: RunText = { log: '', notes: null };

const stampOf = (files: readonly FileStamp[]) =>
  files.map((file) => `${file.name}:${file.size}:${file.mtimeMs}`).join('|');

const fileStamp = async (path: string, statOf: StatOf): Promise<FileStamp | null> => {
  try {
    const found = await statOf(path);
    return { name: path, path, size: found.size, mtimeMs: found.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

/**
 * `log` resolved, when it is one of the clone's run logs: a declaration names its log by
 * path, and the panel reads no file anywhere else.
 */
export const runLogOf = (
  conductor: Conductor,
  clonePath: string,
  log: string | null,
): string | null => {
  if (log === null) return null;
  const path = resolve(log);
  return dirname(path) === resolve(conductor.logsDir(clonePath)) ? path : null;
};

/** The size and time of every file the live view reads, each read once per poll. */
interface LiveStamps {
  /**
   * The run logs the declarations name, and their notes (jhancarlosmj/conductor#38): those
   * of past runs cost nothing (jhancarlosmj/conductor#35).
   */
  readonly logs: readonly FileStamp[];
  readonly locks: readonly FileStamp[];
  /** The host's locks and its host.json, when the panel reads the host's slots. */
  readonly host: readonly FileStamp[];
  readonly runs: readonly FileStamp[];
  readonly journal: readonly FileStamp[];
  readonly tickLog: FileStamp | null;
}

/** The stat the sources give, which a test may count, or the file system's. */
const statOf = (sources: LiveSources) => sources.stat ?? stat;

/** The ticket a journal file is for: its name is the number and `.json`. */
const journalTicket = (file: FileStamp) => Number(file.name.slice(0, -'.json'.length));

/** What changes when a journal file changes, for telling one ticket's journal moved. */
const journalStamp = (file: FileStamp) => `${file.size}:${file.mtimeMs}`;

const stampsOf = async (sources: LiveSources): Promise<LiveStamps> => {
  const { conductor, config, tickLogPath } = sources;
  const stat = statOf(sources);
  const { clonePath } = config;
  const { journalDir, locksDir, sandboxRunsDir } = conductor;
  const declaredLogs = async () => {
    // Each log and the notes beside it, which change as the agent tells something.
    const paths = (await conductor.readDeclaredLogs(clonePath)).flatMap((log) => {
      const path = runLogOf(conductor, clonePath, log);
      return path === null ? [] : [path, notesPathOf(conductor, path)];
    });
    const found = await Promise.all([...new Set(paths)].map((path) => fileStamp(path, stat)));
    return found.filter((stamp) => stamp !== null);
  };
  const { hostDir } = sources;
  const hostFiles = async () => {
    if (hostDir === undefined) return [];
    const [locks, config] = await Promise.all([
      filesIn(conductor.hostLocksDir(hostDir), /./, stat),
      fileStamp(conductor.hostConfigFile(hostDir), stat),
    ]);
    return config ? [...locks, config] : locks;
  };
  const [logs, locks, host, runs, journal, tickLog] = await Promise.all([
    declaredLogs(),
    filesIn(locksDir(clonePath), /./, stat),
    hostFiles(),
    filesIn(sandboxRunsDir(clonePath), /./, stat),
    filesIn(journalDir(clonePath), /^\d+\.json$/, stat),
    fileStamp(tickLogPath, stat),
  ]);
  const byName = (files: FileStamp[]) => files.sort((a, b) => a.name.localeCompare(b.name));
  return {
    logs: byName(logs),
    locks: byName(locks),
    host: byName(host),
    runs: byName(runs),
    journal: byName(journal),
    tickLog,
  };
};

/** Equal stamps, equal views. */
const versionOf = ({ logs, locks, host, runs, journal, tickLog }: LiveStamps): string =>
  createHash('sha1')
    .update([logs, locks, host, runs, journal, tickLog ? [tickLog] : []].map(stampOf).join('\n'))
    .digest('hex');

/**
 * A cheap fingerprint of everything the live view reads: names, sizes and times of the
 * logs the declared runs name, the declarations, the locks, the journal and the tick log.
 * It grows with what is live, never with the logs every past run left.
 */
export const liveVersion = async (sources: LiveSources): Promise<string> =>
  versionOf(await stampsOf(sources));

export const readLive = async (sources: LiveSources): Promise<Live> => {
  const { conductor, config } = sources;
  // One pass over the files gives the version and everything the view says of them.
  const stamps = await stampsOf(sources);
  const cap = conductor.slotsOf(config);
  const declared = await conductor.readSandboxRuns({
    clonePath: config.clonePath,
    slots: cap,
    ...(sources.hostDir === undefined ? {} : { hostDir: sources.hostDir }),
  });

  const journal = journalReader(conductor, config.clonePath);
  const logStamps = new Map(stamps.logs.map((stamp) => [stamp.path, stamp]));
  const runs: SandboxRun[] = [];
  for (const run of declared.runs) {
    const path = runLogOf(conductor, config.clonePath, run.log);
    // A run declared after the stamps were read has its log stat'ed here.
    const stamp =
      path === null ? null : (logStamps.get(path) ?? (await fileStamp(path, statOf(sources))));
    // A log swapped for a link, or gone since the stamp, shows nothing rather than stop the view.
    const text =
      path === null || stamp === null
        ? NO_TEXT
        : await latestRunOf(conductor, path).catch(() => NO_TEXT);
    const sessionId =
      run.role === 'agent' && run.ticket !== null
        ? ((await journal.record(run.ticket)).record?.sessionId ?? null)
        : null;
    runs.push({
      ticket: run.ticket,
      role: run.role,
      reviewer: run.reviewer,
      sha: run.sha,
      log: path === null ? null : basename(path),
      startedAt: run.startedAt,
      updatedAt: stamp?.mtimeMs ?? Date.parse(run.startedAt),
      sessionId,
      tail: text.log,
      notes: text.notes,
    });
  }

  return {
    version: versionOf(stamps),
    runs,
    slots: { used: declared.slotsInUse, cap },
    hostSlots: declared.hostSlots,
    lastTick: await lastTick(sources, stamps.tickLog, declared.ticketsInWork.length > 0),
    launchd: (await sources.launchd?.()) ?? null,
    journals: Object.fromEntries(
      stamps.journal.map((file) => [journalTicket(file), journalStamp(file)]),
    ),
    codeChanged: await codeChanged(conductor),
  };
};

/**
 * When the project's last tick ended, and whether a tick is at work now: what the picker
 * says of each project, read from its tick log and its clone's declarations alone
 * (jhancarlosmj/conductor#48). Null when the project has no tick log.
 */
export const tickStateOf = async (
  sources: LiveSources,
): Promise<Pick<LastTick, 'at' | 'running'> | null> => {
  const { conductor, config } = sources;
  const stamp = await fileStamp(sources.tickLogPath, statOf(sources));
  if (!stamp) return null;
  const declared = await conductor.readSandboxRuns({
    clonePath: config.clonePath,
    slots: conductor.slotsOf(config),
  });
  const tick = await lastTick(sources, stamp, declared.ticketsInWork.length > 0);
  return tick && { at: tick.at, running: tick.running };
};

const lastTick = async (
  { conductor, config, tickLogPath }: LiveSources,
  stamp: FileStamp | null,
  working: boolean,
): Promise<LastTick | null> => {
  if (!stamp) return null;
  const read = async (bytes: number) =>
    readTickLog(
      await readEnd(tickLogPath, bytes),
      conductor.summaryPrefix(config.name),
      conductor.TICK_ENDED,
    );
  // A tick that prints more than the window after the last tick's end would hide that
  // end: read further back, a window four times larger each time, until a tick's end
  // shows or the whole log is read (jhancarlosmj/conductor#35).
  let bytes = TICK_LOG_READ_BYTES;
  let reading = await read(bytes);
  while (reading.endedAt === null && bytes < stamp.size && bytes < TICK_LOG_MAX_READ_BYTES) {
    bytes *= 4;
    reading = await read(Math.min(bytes, TICK_LOG_MAX_READ_BYTES));
  }
  const { summary, progress, endedAt } = reading;
  // The moves are read in the worker, where the core is loaded: the panel only has the
  // board to say where each ticket is now (jhancarlosmj/conductor#43).
  // So are the Actions minutes the tick read and the tickets it held for them, from the
  // lines it printed: the panel asks GitHub nothing of them (jhancarlosmj/conductor#47).
  const minutes = summary
    .map((text) => conductor.summaryActionsMinutesOf(config.name, text))
    .filter((reading) => reading !== null);
  return {
    at: endedAt,
    running: working,
    summary: summary.map((text) => ({ text, move: conductor.summaryMoveOf(config.name, text) })),
    progress,
    actionsMinutes: minutes.at(-1) ?? null,
    actionsMinutesShort: conductor.isShort(minutes.at(-1)),
    heldForMinutes: summary
      .map((text) => conductor.summaryHeldForMinutesOf(config.name, text))
      .filter((ticket) => ticket !== null),
  };
};
