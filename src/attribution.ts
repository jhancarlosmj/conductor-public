// No commit may credit a tool. The agent starts with attribution off,
// but the Conductor checks every commit again before it pushes. The markers
// are those of the host's attribution gate, widened to the other coding tools,
// plus a tool as author or committer. A person who shares a tool's name (say,
// Claude Dupont) is not a tool: only a tool's exact name or address counts.

export interface CommitInfo {
  readonly sha: string;
  /** `Name <email>`. */
  readonly author: string;
  /** `Name <email>`. */
  readonly committer: string;
  readonly message: string;
}

const TOOLS = 'claude|anthropic|copilot|cursor|codex|openai|gemini|devin|aider';

const MARKERS: readonly [string, RegExp][] = [
  ['a claude.ai/code/session link', /claude\.ai\/code\/session/i],
  ['a Claude-Session: line', /\bClaude-Session:/i],
  ['noreply@anthropic.com', /\bnoreply@anthropic\.com\b/i],
  ['a "Generated with" footer', /\bGenerated (with|by) \[?(Claude|Copilot|Cursor|Codex|Gemini)\b/i],
];

// A tool's own identity: its exact name, a GitHub bot account, or a vendor's address.
const TOOL_NAME = new RegExp(`^(${TOOLS})( code| agent| cli)?(\\[bot\\])?$`, 'i');
const TOOL_EMAIL =
  /@(anthropic\.com|openai\.com|cursor\.(com|sh))>$|\+(copilot|claude)@users\.noreply\.github\.com>$/i;

const isTool = (identity: string): boolean => {
  const name = identity.replace(/\s*<[^>]*>$/, '').trim();
  return TOOL_NAME.test(name) || TOOL_EMAIL.test(identity);
};

const CO_AUTHOR = /^co-authored-by:\s*(.+)$/gim;

/** What in `commit` credits a tool, or null when nothing does. */
export const attributionIn = (commit: CommitInfo): string | null => {
  for (const [name, pattern] of MARKERS) if (pattern.test(commit.message)) return name;
  for (const [, identity = ''] of commit.message.matchAll(CO_AUTHOR)) {
    if (isTool(identity.trim())) return `co-author ${identity.trim()}`;
  }
  if (isTool(commit.author)) return `author ${commit.author}`;
  if (isTool(commit.committer)) return `committer ${commit.committer}`;
  return null;
};
