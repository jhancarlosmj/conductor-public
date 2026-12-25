import { describe, expect, it } from 'vitest';
import { attributionIn, type CommitInfo } from './attribution.ts';

const commit = (over: Partial<CommitInfo> = {}): CommitInfo => ({
  sha: 'abc',
  author: 'Agent <agent@example.com>',
  committer: 'Agent <agent@example.com>',
  message: 'Add hello\n\n- Adds the greeting.\n',
  ...over,
});

describe('attributionIn', () => {
  it('finds nothing in a plain commit', () => {
    expect(attributionIn(commit())).toBeNull();
  });

  it.each([
    ['a Claude co-author', 'Co-Authored-By: Claude <noreply@anthropic.com>'],
    ['a Copilot co-author', 'Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>'],
    ['a Cursor co-author', 'Co-authored-by: Cursor Agent <cursoragent@cursor.com>'],
    ['a Codex co-author', 'Co-authored-by: Codex <codex@openai.com>'],
    ['a session link', 'https://claude.ai/code/session_01abc'],
    ['a session line', 'Claude-Session: 1234'],
    ['a generated-with footer', '🤖 Generated with [Claude Code](https://claude.com/claude-code)'],
  ])('finds %s in the message', (_, line) => {
    expect(attributionIn(commit({ message: `Add hello\n\n${line}\n` }))).not.toBeNull();
  });

  it.each([
    ['Claude <noreply@anthropic.com>'],
    ['Claude Code <claude@example.com>'],
    ['copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>'],
    ['Cursor Agent <cursoragent@cursor.com>'],
  ])('finds the tool %s as author', (author) => {
    expect(attributionIn(commit({ author }))).toBe(`author ${author}`);
  });

  it('finds a tool as committer', () => {
    expect(attributionIn(commit({ committer: 'Claude <noreply@anthropic.com>' }))).toBe(
      'committer Claude <noreply@anthropic.com>',
    );
  });

  it.each([
    ['a person named Claude as author', { author: 'Claude Dupont <claude@dupont.fr>' }],
    [
      'a person named Claude as co-author',
      { message: 'Fix\n\nCo-authored-by: Claude Dupont <c@d.fr>' },
    ],
    ['a message about the cursor', { message: 'Move the cursor to the end of the field' }],
  ])('does not flag %s', (_, over) => {
    expect(attributionIn(commit(over))).toBeNull();
  });
});
