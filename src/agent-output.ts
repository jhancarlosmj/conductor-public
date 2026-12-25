// Structured output the agent gives at the end of its reply, each piece inside
// its own tag: the closing report and the question. Reading it
// here is the same for every tag; checking it is each schema's business.

/** A JSON value wrapped in a Markdown fence, as agents often write it. */
const FENCE = /^```[a-z]*\n([\s\S]*?)\n```$/i;

/**
 * The last `<tag>` block in the agent's output, parsed as JSON when it is
 * JSON and as text otherwise; undefined when there is none.
 */
export const readTagged = (stdout: string, tag: string): unknown => {
  const open = `<${tag}>`;
  const start = stdout.lastIndexOf(open);
  if (start === -1) return undefined;
  const end = stdout.indexOf(`</${tag}>`, start);
  if (end === -1) return undefined;
  const inner = stdout.slice(start + open.length, end).trim();
  const text = FENCE.exec(inner)?.[1] ?? inner;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
