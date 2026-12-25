// What the Conductor panel (jhancarlosmj/conductor#3) reads in the project's clone, all
// in the folders the Conductor's host-files.ts names: the journal, the triage journal's
// proposals (ADR 0017) and the run logs; the
// sandbox runs and the slots come from the Conductor's own reader (sandbox-runs.ts).
// Every function here only reads; nothing opens a file for writing, creates a directory
// or takes a lock.
import { constants, type Stats } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { JournalEvent, TicketRecord } from '#conductor/panel-reads.ts';
import type { Conductor } from './conductor.ts';
import type { ProposalReading } from './protocol.ts';

/** The journal of the clone, through the Conductor's own reader, which only reads. */
export interface JournalReader {
  /** A ticket's events, a record older than the event log turned into its events. */
  events(ticket: number): Promise<readonly JournalEvent[]>;
  /**
   * The record the events lead to, null with no events; or, when the Conductor would
   * refuse one of them, why, so the rest of the panel goes on without that record.
   */
  record(
    ticket: number,
  ): Promise<{ readonly record: TicketRecord | null; readonly problem: string | null }>;
}

export const journalReader = (conductor: Conductor, clonePath: string): JournalReader => {
  const dir = conductor.journalDir(clonePath);
  const events = async (ticket: number) => (await conductor.readJournal(dir, ticket)) ?? [];
  return {
    events,
    record: async (ticket) => {
      try {
        return { record: conductor.replay(ticket, await events(ticket)), problem: null };
      } catch (error) {
        if (error instanceof conductor.JournalInvariantError) {
          return { record: null, problem: error.message };
        }
        throw error;
      }
    },
  };
};

export interface FileStamp {
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** How a file's size and time are read: `stat`, or one a test counts the calls of. */
export type StatOf = (path: string) => Promise<Stats>;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** The files in `dir` whose names match `pattern`, with their size and time; none when it is absent. */
export const filesIn = async (
  dir: string,
  pattern: RegExp,
  statOf: StatOf = stat,
): Promise<FileStamp[]> => {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const files = await Promise.all(
    names
      .filter((name) => pattern.test(name))
      .map(async (name) => {
        const path = join(dir, name);
        try {
          const found = await statOf(path);
          return found.isFile() ? [{ name, path, size: found.size, mtimeMs: found.mtimeMs }] : [];
        } catch (error) {
          // Removed between the listing and the stat, as a lock let go.
          if (missing(error)) return [];
          throw error;
        }
      }),
  );
  return files.flat();
};

/**
 * The last `bytes` of the file at `path`, read without loading the rest. With `plain`, a
 * link or anything but a file of its own is refused at the open itself, so nothing can
 * swap the file for a link between a check and the read (jhancarlosmj/conductor#37).
 */
export const readEnd = async (
  path: string,
  bytes: number,
  { plain = false }: { readonly plain?: boolean } = {},
): Promise<string> => {
  const file = await open(path, plain ? constants.O_RDONLY | constants.O_NOFOLLOW : 'r');
  try {
    const found = await file.stat();
    if (plain && !found.isFile()) throw new Error(`${path} is not a plain file`);
    const { size } = found;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    await file.close();
  }
};

/**
 * The latest proposal the triage journal holds for issue `number`, through the Conductor's
 * own reader, which only reads; or, when its file cannot be read, why, so the rest of the
 * board goes on without it (jhancarlosmj/conductor#59).
 */
export const readProposal = async (
  conductor: Conductor,
  clonePath: string,
  number: number,
): Promise<ProposalReading> => {
  try {
    const entry = await conductor.readTriageProposal(conductor.triageJournalDir(clonePath), number);
    return {
      proposal: entry && { label: entry.label, reason: entry.reason, at: entry.at },
      proposalProblem: null,
    };
  } catch (error) {
    return { proposal: null, proposalProblem: (error as Error).message };
  }
};
