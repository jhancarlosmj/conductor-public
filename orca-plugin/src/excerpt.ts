// The beginning of a long text in a ticket's detail (jhancarlosmj/conductor#44): a comment
// in its conversation, or the reason it waits for a decision. The Conductor's comments quote
// what the agent said, up to a few thousand characters, with the diff and push commands
// after it, so a whole thread of them pushes the comment box out of sight.

/** A text longer than this, in lines or in characters, shows only its beginning. */
export const EXCERPT_LINES = 12;
export const EXCERPT_CHARS = 800;

/** An opening or closing code fence, and its marker. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A link or an image the end of a text leaves open: `[text`, `[text](url` or `![alt`. */
const OPEN_LINK = /!?\[[^\]\n]*(\]\([^)\n]*)?$/;

/** What a person reads as one character, so a cut never leaves half an emoji. */
const characters = (text: string): string[] =>
  typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter().segment(text), (part) => part.segment)
    : Array.from(text);

/**
 * The beginning of `body` as Markdown, or null when it is short enough to show whole. A cut
 * inside a code block closes the block, or the rest of the detail would draw as code, and the
 * ellipsis goes after it, where it cannot read as part of a command. A cut inside a link ends
 * before the link, which would otherwise show as its bare Markdown.
 */
export function excerpt(body: string): string | null {
  const lines = body.split('\n');
  const all = characters(body);
  if (lines.length <= EXCERPT_LINES && all.length <= EXCERPT_CHARS) return null;
  let cut = lines.slice(0, EXCERPT_LINES).join('\n');
  const kept = characters(cut);
  if (kept.length > EXCERPT_CHARS) {
    cut = kept.slice(0, EXCERPT_CHARS).join('');
    // Ends at a word, unless that would drop most of what is left.
    const space = cut.search(/\s\S*$/);
    if (space > cut.length / 2) cut = cut.slice(0, space);
  }
  cut = cut.trimEnd();
  const open = openFence(cut);
  if (open !== null) return `${cut}\n${open}\n\n…`;
  const link = OPEN_LINK.exec(cut);
  if (link !== null) cut = cut.slice(0, link.index).trimEnd();
  return `${cut} …`;
}

/** The marker of the code block `text` leaves open, or null when it closes every one. */
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const line of text.split('\n')) {
    const marker = FENCE.exec(line)?.[1];
    if (marker === undefined) continue;
    if (open === null) open = marker;
    else if (
      marker[0] === open[0] &&
      marker.length >= open.length &&
      !line.trim().slice(marker.length)
    ) {
      open = null;
    }
  }
  return open;
}
