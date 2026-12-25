import { describe, expect, it } from 'vitest';
import { mentionsIn } from '../test/comment-mentions.ts';
import { callFor, unmentioned } from './mentions.ts';

describe('callFor', () => {
  it('opens the comment with the mention, in a paragraph of its own', () => {
    expect(callFor('octo', '**Pregunta:** ¿sigo?')).toBe('@octo\n\n**Pregunta:** ¿sigo?');
  });
});

describe('unmentioned', () => {
  it.each([
    ['at the start', '@octo'],
    ['of a team', 'pide a @octo-org/team'],
    ['after a parenthesis', '(@octo)'],
    ['after a letter outside ASCII', 'é@octo'],
    ['in emphasis', '**@octo** y _@octo_'],
    ['between two code spans', '`a` @octo `b`'],
    ['between two code blocks', '```\na\n```\n@octo\n```\nb\n```'],
    ['after a code block', '~~~\n```\n~~~\n@octo\n\n```\nb\n```'],
    ['after a link', '[x](https://x.com)@octo'],
  ])('breaks a mention %s', (_, text) => {
    expect(mentionsIn(text)).not.toEqual([]);
    expect(mentionsIn(unmentioned(text))).toEqual([]);
    expect(unmentioned(text).replaceAll('\u2060', '')).toBe(text);
  });

  it.each([
    ['a code span', 'Run `pnpm add @ai-hero/sandcastle`'],
    ['a code span with a longer fence', 'Run ``echo ` @octo`` now'],
    ['a code block', 'Run:\n\n```\nnpm i @scope/x\n```\n\nand go on'],
    ['a code block with a language', '```sh\nnpm i @scope/x\n```'],
    ['a code block of tildes', '~~~\nnpm i @scope/x\n~~~'],
    ['an indented code block', '- Run:\n  ```\n  npm i @scope/x\n  ```'],
    ['an email address', 'a.b@example.com'],
    ['a git remote', 'git@github.com:o/r'],
    ['a URL', 'https://x.com/@user and https://x.com/?by=@user'],
    ['no mention', 'a @ b, 3 & 4'],
  ])('leaves %s as it is', (_, text) => {
    expect(unmentioned(text)).toBe(text);
  });

  // Where it cannot tell what GitHub renders as code, a mention is worse than a broken copy.
  it.each([
    ['a block nobody closes', '```\n@octo'],
    ['a block a list item closes early', '- a\n  ```\n  x\ntext @octo\n  ```'],
    [
      'a block that opens on the marker of a list item',
      '- ```\n  a\n  ```\n\n@octo\n\n```\nb\n```',
    ],
    ['a fence in an HTML block', '<div>\n```\n@octo\n```'],
    ['a backtick nobody closes', 'a ` b\n`@octo `c`'],
    ['an escaped backtick', '\\`@octo`'],
  ])('breaks the mention in %s', (_, text) => {
    expect(unmentioned(text)).toContain('@\u2060octo');
  });
});
