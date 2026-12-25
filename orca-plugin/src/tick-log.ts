// The tick log, as the Conductor panel (jhancarlosmj/conductor#3) reads it: launchd
// appends each tick's output to one file per project. A tick ends by printing a line
// that says when it ended, then its summary, lines that start with the prefix the
// Conductor's host-files.ts gives (`<project>: `). The summary after the last such line
// is what the latest tick did, and whatever follows it is a tick still at work, or one
// that died. A log written before ticks printed that line holds summaries with nothing
// between them: there the panel shows only the last few.

/** At most how many lines after the summary the panel shows. */
const PROGRESS_LINES = 20;
/** At most how many summary lines the panel shows of a log with no line that ends a tick. */
const UNMARKED_SUMMARY_LINES = 10;

export interface TickLogReading {
  /** The latest summary: what that tick moved, or that nothing was ready. */
  readonly summary: readonly string[];
  /** What was printed after that summary. */
  readonly progress: readonly string[];
  /**
   * When the latest tick ended, in ms since the epoch, as its line says; null with no
   * such line. A line of progress leaves it, so the panel reads the tracker again only
   * once a tick has moved something (jhancarlosmj/conductor#35).
   */
  readonly endedAt: number | null;
}

/** The time `line`, one `ended` matches, says; null when it names no time a clock gives. */
const endedAtOf = (line: string | undefined, ended: RegExp): number | null => {
  const at = Date.parse(ended.exec(line ?? '')?.[1] ?? '');
  return Number.isNaN(at) ? null : at;
};

/**
 * The latest summary in `text`, a tick log whose summary lines start with `prefix` and
 * follow a line `ended` matches, whose first group is when the tick ended.
 */
export const readTickLog = (text: string, prefix: string, ended: RegExp): TickLogReading => {
  const lines = text.split(/\r?\n/);
  while (lines.length && !lines.at(-1)?.trim()) lines.pop();
  const isSummary = (line: string | undefined) => line?.startsWith(prefix) ?? false;
  const mark = lines.findLastIndex((line) => ended.test(line));
  if (mark >= 0) {
    let end = mark;
    while (isSummary(lines[end + 1])) end++;
    return {
      summary: lines.slice(mark + 1, end + 1),
      progress: lines.slice(end + 1).slice(-PROGRESS_LINES),
      endedAt: endedAtOf(lines[mark], ended),
    };
  }
  let end = lines.length - 1;
  while (end >= 0 && !isSummary(lines[end])) end--;
  let start = end;
  while (start > 0 && start > end - UNMARKED_SUMMARY_LINES + 1 && isSummary(lines[start - 1])) {
    start--;
  }
  return {
    summary: end < 0 ? [] : lines.slice(start, end + 1),
    progress: lines.slice(end + 1).slice(-PROGRESS_LINES),
    endedAt: null,
  };
};
