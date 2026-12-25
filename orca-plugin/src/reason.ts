// Why a ticket waits for a decision, as the Conductor's last comment says it, cut into
// the parts the detail draws (jhancarlosmj/conductor#36). The commands and paths a person
// has to run or read come apart from the prose, so each shows as a block of its own
// instead of inside the Markdown.

export type ReasonPart =
  | { readonly kind: 'markdown'; readonly text: string }
  | { readonly kind: 'code'; readonly code: string };

/**
 * A line that opens a fenced block, as CommonMark reads one: three or more backticks or
 * tildes after at most three spaces, and an info that holds no backtick after backticks.
 */
const OPENING = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;

/** A list item, of any content. */
const ITEM = /^ {0,3}[-*] /;

/** A list item that is one code span and nothing else, as the Conductor lists paths. */
const CODE_ITEM = /^ {0,3}[-*] `([^`]+)`\s*$/;

/** Whether `line` closes a block `fence` opened: at most three spaces, the same mark, at least as many, alone. */
const closes = (line: string, fence: string): boolean => {
  const match = /^ {0,3}(`+|~+)\s*$/.exec(line);
  return !!match && match[1]![0] === fence[0] && match[1]!.length >= fence.length;
};

/** The prose and the code of `text`, in order; blank prose between two blocks is dropped. */
export const reasonParts = (text: string): ReasonPart[] => {
  const lines = text.split('\n');
  const parts: ReasonPart[] = [];
  let prose: string[] = [];
  const endProse = () => {
    const joined = prose.join('\n').trim();
    if (joined) parts.push({ kind: 'markdown', text: joined });
    prose = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const opening = OPENING.exec(line);
    const fence = opening?.[1] ?? opening?.[2];
    if (fence) {
      // A fence left open runs to the end, as Markdown reads it.
      let end = index + 1;
      while (end < lines.length && !closes(lines[end] ?? '', fence)) end++;
      endProse();
      parts.push({ kind: 'code', code: lines.slice(index + 1, end).join('\n') });
      index = end;
      continue;
    }
    if (ITEM.test(line)) {
      // Only a list whose every item is a code span is a list of paths: one with prose
      // beside its code stays a list.
      let end = index;
      while (end < lines.length && ITEM.test(lines[end] ?? '')) end++;
      const items = lines.slice(index, end);
      if (items.every((item) => CODE_ITEM.test(item))) {
        endProse();
        parts.push({
          kind: 'code',
          code: items.map((item) => CODE_ITEM.exec(item)?.[1] ?? '').join('\n'),
        });
      } else prose.push(...items);
      index = end - 1;
      continue;
    }
    prose.push(line);
  }
  endProse();
  return parts;
};
