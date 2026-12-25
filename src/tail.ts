// The end of a command's output, as the Conductor quotes it: a failed check's
// log on GitHub (#2), or why a fill of the pnpm store stopped
// (jhancarlosmj/conductor#5).

/** How many lines of a log the end keeps, and at most how many characters. */
const LOG_LINES = 40;
const LOG_CHARS = 4_000;

/** `text` without the colours a terminal would show, which a log may carry. */
export const withoutColours = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\x1b\[[0-9;]*m/g, '');

/** The last lines of `text`, without Actions' timestamps or colours, or undefined when empty. */
export const tail = (text: string): string | undefined => {
  const lines = text
    .split(/\r?\n/)
    .map((line) => withoutColours(line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '')));
  while (lines.length && !lines.at(-1)?.trim()) lines.pop();
  const end = lines.slice(-LOG_LINES).join('\n').slice(-LOG_CHARS);
  return end.trim() ? end : undefined;
};
