// Who the Conductor's comments mention (ADR 0019, jhancarlosmj/conductor#64):
// the notified person, and only in a comment that needs them, so whoever sets
// GitHub's mobile app to mentions only hears of those and nothing else. A
// comment takes words from elsewhere (a model's, the ticket's, an error's), so
// its mentions are broken as it is written, where GitHub reads one: not in
// code, which a person copies, nor in an email address, a git remote or a URL.

/** `text` as a comment that calls for the person `login`: it opens with their mention. */
export const callFor = (login: string, text: string): string => `@${login}\n\n${text}`;

/** A URL, kept whole, or an @ that opens a mention: no word comes before it, nor before its `_`. */
const URL_OR_MENTION = /(?<!\w)https?:\/\/[\w\-./~%?#&=+:@!$,;]*|(?<![a-z\d]_*)@(?=[a-z\d])/giu;

/** `prose`, which holds no code, with each mention broken by an invisible character. */
const breakMentions = (prose: string): string =>
  prose.replaceAll(URL_OR_MENTION, (found) => (found === '@' ? '@\u2060' : found));

/**
 * The lines of one paragraph with their mentions broken outside code spans.
 * A paragraph with a line whose backticks do not all pair up within it has no
 * code spans here: where each one ends then hangs on the lines around it.
 */
const breakInParagraph = (lines: readonly string[]): string[] => {
  const broken: string[] = [];
  for (const line of lines) {
    let out = '';
    let rest = line;
    for (;;) {
      const open = /`+/u.exec(rest);
      if (!open) break;
      const [fence] = open;
      const inside = rest.slice(open.index + fence.length);
      const close = [...inside.matchAll(/`+/gu)].find(([run]) => run === fence);
      if (!close || rest[open.index - 1] === '\\') return lines.map(breakMentions);
      const end = open.index + fence.length + close.index + fence.length;
      out += breakMentions(rest.slice(0, open.index)) + rest.slice(open.index, end);
      rest = rest.slice(end);
    }
    broken.push(out + breakMentions(rest));
  }
  return broken;
};

/** The index of the line that closes the code block `fence` opens at `from`, or -1 when unsure. */
const closingLine = (lines: readonly string[], from: number, fence: string, indent: number) => {
  const closes = new RegExp(`^ {0,3}${fence[0] ?? ''}{${fence.length},}\\s*$`, 'u');
  for (let at = from + 1; at < lines.length; at++) {
    const line = lines[at] ?? '';
    // In a list item, a line further left ends the item and its block with it.
    if (line.trim() && line.search(/\S/u) < indent) return -1;
    if (closes.test(line)) return at;
  }
  return -1;
};

/** A line that opens a code block of its own, at most three spaces in. */
const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/u;
/** A fence deeper in, or on the marker of a list item or a quote, or a line that opens HTML. */
const UNSURE = /^[\s>*+\-\d.)]*(?:`{3,}[^`]*$|~{3,})|^ {0,3}<[a-z/!?]/iu;

/**
 * `text`, in Markdown, with every @-mention broken by an invisible character,
 * so words that are not the Conductor's notify nobody. Code blocks and code
 * spans stay as they are. From where it cannot tell which lines GitHub renders
 * as code, it takes the rest for prose: a mention that gets out is worse than
 * a command that has to be copied by hand.
 */
export const unmentioned = (text: string): string => {
  const lines = text.split('\n');
  const out: string[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    out.push(...breakInParagraph(paragraph));
    paragraph = [];
  };
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? '';
    const [, indent = '', fence] = FENCE.exec(line) ?? [];
    const end = fence ? closingLine(lines, at, fence, indent.length) : -1;
    if (end !== -1) {
      endParagraph();
      out.push(...lines.slice(at, end + 1));
      at = end;
    } else if (UNSURE.test(line)) {
      endParagraph();
      out.push(...lines.slice(at).map(breakMentions));
      break;
    } else if (line.trim()) paragraph.push(line);
    else {
      endParagraph();
      out.push(line);
    }
  }
  endParagraph();
  return out.join('\n');
};
