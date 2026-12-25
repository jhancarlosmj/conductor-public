// The Markdown the panel shows (a reason, a comment), drawn as host elements and never as
// HTML, so nothing in it runs on the page: paragraphs, headings, lists, quotes, fenced code,
// inline code, bold, italics and links to http, https and mailto addresses. Every scan is
// linear in the text, so no comment can hold the page up.
import type { WebNode } from './element.ts';
import { tag } from './render.ts';

/** An address Orca opens: an absolute http, https or mailto one; anything else is null. */
export const safeHref = (href: string): string | null => {
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(href).protocol) ? href : null;
  } catch {
    return null;
  }
};

/** The attributes of a link that opens `href` in a new tab, telling it nothing of the page. */
export const externalLink = (href: string) =>
  ({ href, target: '_blank', rel: 'noopener noreferrer' }) as const;

/**
 * Bold, italics, links and bare addresses, in text with no code in it. Each repeat is bounded,
 * so a mark nothing closes costs at most that bound from each place, never the rest of the
 * text.
 */
const MARKS =
  /\*\*([^*\n]{1,400})\*\*|__([^_\n]{1,400})__|\*([^*\s][^*\n]{0,399})\*|_([^_\s][^_\n]{0,399})_|\[([^\]\n]{1,400})\]\(([^)\s]{1,2000})\)|(https?:\/\/[^\s<>()]{1,2000})/;

/** A bare address ends before the punctuation that follows it in a sentence. */
const TRAILING = /[.,;:!?]+$/;

function marks(text: string): WebNode[] {
  const out: WebNode[] = [];
  const found = new RegExp(MARKS.source, 'g');
  let from = 0;
  for (let match = found.exec(text); match; match = found.exec(text)) {
    if (match.index > from) out.push(text.slice(from, match.index));
    const [whole, bold, bold2, em, em2, label, href, bare] = match;
    let used = whole.length;
    if (bold !== undefined || bold2 !== undefined) {
      out.push(tag('strong', null, ...marks(bold ?? bold2 ?? '')));
    } else if (em !== undefined || em2 !== undefined) {
      out.push(tag('em', null, ...marks(em ?? em2 ?? '')));
    } else if (label !== undefined && href !== undefined) {
      const safe = safeHref(href);
      out.push(safe ? tag('a', externalLink(safe), ...marks(label)) : label);
    } else if (bare !== undefined) {
      const address = bare.replace(TRAILING, '');
      used = address.length;
      out.push(tag('a', externalLink(address), address));
    }
    from = match.index + used;
    found.lastIndex = from;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/**
 * Inline Markdown. A run of backticks opens a code span that the next run of as many closes;
 * one that none closes is text. The runs are paired in one pass from the end, so a text full
 * of unclosed backticks is read in linear time.
 */
export function inline(text: string): WebNode[] {
  const runs = [...text.matchAll(/`+/g)].map((run) => ({ at: run.index, length: run[0].length }));
  const nextSame: number[] = [];
  const laterOf = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index];
    if (!run) continue;
    nextSame[index] = laterOf.get(run.length) ?? -1;
    laterOf.set(run.length, index);
  }
  const out: WebNode[] = [];
  let from = 0;
  let index = 0;
  while (index < runs.length) {
    const open = runs[index];
    const closing = nextSame[index] ?? -1;
    const close = runs[closing];
    if (!open || closing < 0 || !close) {
      index++;
      continue;
    }
    out.push(...marks(text.slice(from, open.at)));
    out.push(tag('code', null, text.slice(open.at + open.length, close.at)));
    from = close.at + close.length;
    index = closing + 1;
  }
  out.push(...marks(text.slice(from)));
  return out.filter((node) => node !== '');
}

const LIST_ITEM = /^\s{0,3}([-*+]|\d+[.)])\s+(.*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s{0,3}(```|~~~)/;
const QUOTE = /^\s{0,3}>/;

/** `source` as blocks of host elements. */
export function markdown(source: string): WebNode[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const line = (at: number): string => lines[at] ?? '';
  const blocks: WebNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const current = line(index);
    if (!current.trim()) {
      index++;
      continue;
    }
    const fence = FENCE.exec(current);
    if (fence) {
      const code: string[] = [];
      index++;
      while (
        index < lines.length &&
        !line(index)
          .trim()
          .startsWith(fence[1] ?? '```')
      ) {
        code.push(line(index));
        index++;
      }
      index++;
      blocks.push(tag('pre', null, tag('code', null, code.join('\n'))));
      continue;
    }
    const heading = HEADING.exec(current);
    if (heading) {
      const level = Math.min((heading[1] ?? '#').length + 2, 6);
      blocks.push(tag(`h${level}`, null, ...inline(heading[2] ?? '')));
      index++;
      continue;
    }
    if (LIST_ITEM.test(current)) {
      const ordered = /^\s*\d/.test(current);
      const items: WebNode[] = [];
      while (index < lines.length && LIST_ITEM.test(line(index))) {
        const text = [LIST_ITEM.exec(line(index))?.[2] ?? ''];
        index++;
        while (
          index < lines.length &&
          /^\s{2,}\S/.test(line(index)) &&
          !LIST_ITEM.test(line(index))
        ) {
          text.push(line(index).trim());
          index++;
        }
        items.push(tag('li', null, ...inline(text.join(' '))));
      }
      blocks.push(tag(ordered ? 'ol' : 'ul', null, ...items));
      continue;
    }
    if (QUOTE.test(current)) {
      const quoted: string[] = [];
      while (index < lines.length && QUOTE.test(line(index))) {
        quoted.push(line(index).replace(/^\s{0,3}>\s?/, ''));
        index++;
      }
      blocks.push(tag('blockquote', null, ...markdown(quoted.join('\n'))));
      continue;
    }
    const paragraph: string[] = [];
    while (
      index < lines.length &&
      line(index).trim() &&
      !FENCE.test(line(index)) &&
      !HEADING.test(line(index)) &&
      !LIST_ITEM.test(line(index)) &&
      !QUOTE.test(line(index))
    ) {
      paragraph.push(line(index).trim());
      index++;
    }
    blocks.push(tag('p', null, ...inline(paragraph.join(' '))));
  }
  return blocks;
}
