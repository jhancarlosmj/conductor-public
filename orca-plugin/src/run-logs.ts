// The logs of a ticket's runs, finished ones included, for its detail in the Conductor
// panel (jhancarlosmj/conductor#37). The agent's log is named from the ticket's journal,
// through the Conductor's own naming. The reviewers' are those of the sha the agent last
// committed, found by the prefix their names share, so one cut short before it left a
// review in the journal is listed too. That reads the run logs folder once, when a detail
// opens; the live view, which polls every second, never does (jhancarlosmj/conductor#35).
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { JournalEvent, TicketRecord } from '#conductor/panel-reads.ts';
import type { Conductor } from './conductor.ts';
import { latestRunOf, runLogOf } from './live.ts';
import type { RunLog, RunText } from './protocol.ts';

/**
 * Whether `path` is a file of its own: a link could point anywhere, so it is never read,
 * nor listed.
 */
const isPlainFile = async (path: string): Promise<boolean> => {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
};

/** The path of the run log named `name`, or null when the name leads anywhere else. */
const runLogPath = (conductor: Conductor, clonePath: string, name: string): string | null =>
  runLogOf(conductor, clonePath, join(conductor.logsDir(clonePath), name));

/** The names in the clone's run logs folder; none when it is not there yet. */
const logNames = async (conductor: Conductor, clonePath: string): Promise<string[]> => {
  try {
    return await readdir(conductor.logsDir(clonePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
};

/**
 * The logs of `ticket`'s runs that are there: the agent's on the record's branch, then
 * one per reviewer of the sha the agent last committed. Older shas are left out, since
 * the agent moved past what their reviewers read. `events` are those the record was
 * replayed from: a reviewer they name is shown with its own name.
 */
export const ticketLogs = async (
  conductor: Conductor,
  clonePath: string,
  ticket: number,
  record: TicketRecord | null,
  events: readonly JournalEvent[],
): Promise<RunLog[]> => {
  if (record === null) return [];
  const { agentRunName, reviewBranch, reviewerRunName, runLogFileName } = conductor;
  const candidates: RunLog[] = [
    { name: runLogFileName(record.branch, agentRunName(ticket)), role: 'agent' },
  ];
  const { sha } = record;
  if (sha !== undefined) {
    const branch = reviewBranch(ticket, sha);
    const nameOf = (reviewer: string) => runLogFileName(branch, reviewerRunName(ticket, reviewer));
    // Every reviewer's log of this sha starts so: the reviewer's name, as the file
    // spells it, is what follows.
    const prefix = nameOf('').slice(0, -'.log'.length);
    const named = new Map(
      [
        conductor.RELEASE_REVIEWER,
        ...events.flatMap((event) => (event.type === 'path-review' ? [event.reviewer] : [])),
      ].map((reviewer) => [nameOf(reviewer), reviewer]),
    );
    const reviewers = (await logNames(conductor, clonePath))
      .filter((name) => name.startsWith(prefix) && name.endsWith('.log') && name !== nameOf(''))
      .sort();
    for (const name of reviewers) {
      candidates.push({
        name,
        role: 'reviewer',
        reviewer: named.get(name) ?? name.slice(prefix.length, -'.log'.length),
        sha,
      });
    }
  }
  const found = await Promise.all(
    candidates.map(async (log) => {
      const path = runLogPath(conductor, clonePath, log.name);
      return path !== null && (await isPlainFile(path)) ? [log] : [];
    }),
  );
  return found.flat();
};

/**
 * The latest run of the run log named `name`, cut as the live view cuts it. A name that
 * leads out of the clone's run logs, or to a link, is refused before anything is read.
 */
export const readRunLog = async (
  conductor: Conductor,
  clonePath: string,
  name: string,
): Promise<RunText> => {
  const path = runLogPath(conductor, clonePath, name);
  if (path === null || !(await isPlainFile(path))) {
    throw new Error(`No hay ningún log llamado ${JSON.stringify(name)} en los logs del clon.`);
  }
  return latestRunOf(conductor, path);
};
