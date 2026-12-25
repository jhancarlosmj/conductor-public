// The notes of a run (jhancarlosmj/conductor#38): what the agent or a reviewer told, without
// its commands. Sandcastle writes each command in the run's log as `name(args)`, with
// arguments over several lines and no mark where they end, so no reader can tell them
// from the text afterwards. It hands each event with its type to the run's
// `onAgentStreamEvent`, though, and the host writes the text ones to a file beside the log,
// in the clone's `.sandcastle/logs/`, which no sandbox mounts.
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { AgentStreamEvent } from '@ai-hero/sandcastle';
import { RUN_NOTES_STOPPED, RUN_STARTED, runNotesPath } from './host-files.ts';

/** How much of the log's end is read for the line that opens the run. */
const LOG_END_BYTES = 256 * 1024;

/** The last line of the log at `path` that opens a run, or null with none in its end. */
const lastRunStarted = (path: string): string | null => {
  const file = openSync(path, 'r');
  try {
    const { size } = fstatSync(file);
    const length = Math.min(size, LOG_END_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(file, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split(/\r?\n/u);
    return lines.findLast((line) => new RegExp(RUN_STARTED.source).test(line)) ?? null;
  } finally {
    closeSync(file);
  }
};

/**
 * The handler that writes the notes of the run logging to `logPath`. Its part of the notes
 * opens with the same line that opened the run in the log, read from the log at the first
 * event, once Sandcastle has written it, so the panel can tell whether the notes it reads
 * are of the run the log shows. Sandcastle gives the text in chunks, as it writes it in the
 * log; a text after a command starts a line of its own.
 *
 * Writing the notes never fails the run: Sandcastle ignores what its handler throws, and
 * this one throws nothing. At the first failure it says why in the log, once, and writes no
 * more notes for the run, since what it wrote after a failed opening would land in another
 * run's part. The writes are synchronous, so they land in the order the events come.
 */
export const runNotesWriter = (logPath: string): ((event: AgentStreamEvent) => void) => {
  const notesPath = runNotesPath(logPath);
  let state: 'new' | 'open' | 'stopped' = 'new';
  let midLine = false;
  return (event) => {
    if (state === 'stopped') return;
    try {
      if (state === 'new') {
        const started = lastRunStarted(logPath);
        if (started === null) throw new Error(`${logPath} has no line that opens the run`);
        appendFileSync(notesPath, `\n${started}\n`);
        state = 'open';
      }
      if (event.type === 'text' && event.message !== '') {
        appendFileSync(notesPath, event.message);
        midLine = !event.message.endsWith('\n');
      } else if (event.type === 'toolCall' && midLine) {
        appendFileSync(notesPath, '\n');
        midLine = false;
      }
    } catch (error) {
      state = 'stopped';
      try {
        appendFileSync(logPath, `\n${RUN_NOTES_STOPPED}${(error as Error).message}\n`);
      } catch {
        // The log could not be written either: Sandcastle's own writes to it fail too.
      }
    }
  };
};
