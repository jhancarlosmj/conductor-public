// The beginning of a long comment in a ticket's conversation (jhancarlosmj/conductor#44).
import { assert, test } from 'orca/testing';
import { EXCERPT_CHARS, EXCERPT_LINES, excerpt } from './excerpt.ts';

test('a short comment has no excerpt: it shows whole (jhancarlosmj/conductor#44)', () => {
  assert.equal(excerpt('Un aviso, con el texto «Nada».'), null);
  assert.equal(excerpt('x'.repeat(EXCERPT_CHARS)), null);
  assert.equal(excerpt(Array(EXCERPT_LINES).fill('línea').join('\n')), null);
});

test('a comment of many short lines keeps its first lines (jhancarlosmj/conductor#44)', () => {
  const lines = Array.from({ length: 20 }, (_, index) => `Línea ${index + 1}`);
  assert.equal(excerpt(lines.join('\n')), `${lines.slice(0, EXCERPT_LINES).join('\n')} …`);
});

test('a long paragraph is cut at a word, within the limit (jhancarlosmj/conductor#44)', () => {
  const body = 'palabra '.repeat(200);
  const cut = excerpt(body);
  assert.ok(cut !== null);
  assert.ok(cut.length <= EXCERPT_CHARS + 2, String(cut.length));
  assert.match(cut, /palabra …$/);
});

test('a cut inside a code block closes it with its own fence and leaves the ellipsis outside it (jhancarlosmj/conductor#44)', () => {
  const body = [
    'Esta orden lo sube:',
    '',
    '````',
    ...Array(20).fill('git push origin x'),
    '````',
  ].join('\n');
  const cut = excerpt(body);
  assert.ok(cut !== null);
  // Inside the block the ellipsis would read as part of the command.
  assert.match(cut, /git push origin x\n````\n\n…$/);
  // A block closed before the cut is left alone.
  const closed = ['```', 'git diff', '```', ...Array(20).fill('Texto.')].join('\n');
  assert.ok(!(excerpt(closed) ?? '').endsWith('\n```'));
});

test('a cut never splits a character in two (jhancarlosmj/conductor#44)', () => {
  for (const emoji of ['😀', '👩‍👩‍👧']) {
    const body = `${'a'.repeat(EXCERPT_CHARS - 1)}${emoji}${'b'.repeat(100)}`;
    const cut = excerpt(body);
    assert.ok(cut !== null);
    // A lone half of a surrogate pair is half an emoji.
    assert.ok(
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut),
      emoji,
    );
    const kept = cut.replace(/ …$/, '');
    assert.ok(
      kept === 'a'.repeat(EXCERPT_CHARS - 1) || kept === `${'a'.repeat(EXCERPT_CHARS - 1)}${emoji}`,
      emoji,
    );
  }
});

test('a cut inside a link ends before the link (jhancarlosmj/conductor#44)', () => {
  const link = '[el registro del Conductor](https://github.com/demo/conductor-demo/issues/15)';
  for (const before of [95, 92]) {
    const body = `${'palabra '.repeat(before)}${link}${' y más'.repeat(50)}`;
    const cut = excerpt(body);
    assert.ok(cut !== null);
    assert.ok(!cut.includes('['), cut.slice(-60));
    assert.match(cut, /palabra …$/);
  }
  // A link closed before the cut stays.
  const closed = `${link} ${'palabra '.repeat(150)}`;
  assert.ok(excerpt(closed)?.startsWith(link));
});
