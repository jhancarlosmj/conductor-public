// The Markdown the page draws (web/markdown.ts): elements, never HTML, and links only to
// http, https and mailto addresses.
import { assert, test } from 'orca/testing';
import { markdown } from './markdown.ts';
import { toHost, type HostElement, type HostNode } from './render.ts';

const drawn = (source: string): HostNode[] => toHost(markdown(source));
const shape = (node: HostNode): unknown =>
  typeof node === 'string' ? node : { [node.tag]: node.children.map(shape) };
const elements = (nodes: readonly HostNode[]): HostElement[] =>
  nodes.flatMap((node) => (typeof node === 'string' ? [] : [node, ...elements(node.children)]));

test('paragraphs, lists, code and emphasis become their elements', () => {
  assert.deepEqual(
    drawn('El agente pregunta: ¿**aviso** o `nada`?\n\n- Un aviso\n- Nada').map(shape),
    [
      { p: ['El agente pregunta: ¿', { strong: ['aviso'] }, ' o ', { code: ['nada'] }, '?'] },
      { ul: [{ li: ['Un aviso'] }, { li: ['Nada'] }] },
    ],
  );
  assert.deepEqual(drawn('1. uno\n2. dos').map(shape), [
    { ol: [{ li: ['uno'] }, { li: ['dos'] }] },
  ]);
  assert.deepEqual(drawn('```\ngit push\n```').map(shape), [{ pre: [{ code: ['git push'] }] }]);
  assert.deepEqual(drawn('## Título\n> cita').map(shape), [
    { h4: ['Título'] },
    { blockquote: [{ p: ['cita'] }] },
  ]);
});

test('HTML in Markdown is text, and only safe addresses are links', () => {
  const nodes = drawn(
    '<img src=x onerror=alert(1)> [mal](javascript:alert(1)) [bien](https://github.com/x)',
  );
  const links = elements(nodes).filter((element) => element.tag === 'a');
  assert.deepEqual(
    links.map((link) => link.attrs['href']),
    ['https://github.com/x'],
  );
  assert.equal(links[0]?.attrs['rel'], 'noopener noreferrer');
  assert.ok(elements(nodes).every((element) => element.tag !== 'img'));
  assert.match(JSON.stringify(nodes), /<img src=x onerror=alert\(1\)>/);
});

/** How long drawing `source` takes, in milliseconds. */
const timed = (source: string): number => {
  const started = performance.now();
  drawn(source);
  return performance.now() - started;
};

test('a long text full of backticks with no closing ones is drawn in linear time', () => {
  // One run of backticks that nothing closes, then text: each of its backticks could open a
  // code span, and a scan from each one is quadratic.
  const unclosed = '`'.repeat(30_000) + 'a'.repeat(30_000);
  assert.ok(timed(unclosed) < 250, 'an unclosed run of backticks');
  assert.deepEqual(drawn('a ' + '`'.repeat(3) + 'abc').map(shape), [{ p: ['a ```abc'] }]);
  for (const [name, source] of [
    ['unclosed brackets', '['.repeat(30_000) + 'a'.repeat(30_000)],
    ['unclosed bold', '**'.repeat(15_000) + 'a'.repeat(30_000)],
    ['unclosed emphasis', '_a'.repeat(30_000)],
  ] as const) {
    assert.ok(timed(source) < 250, name);
  }
});

test('a code span closes on the next run of as many backticks, and a shorter one is text', () => {
  assert.deepEqual(drawn('``a ` b`` y `c`').map(shape), [
    { p: [{ code: ['a ` b'] }, ' y ', { code: ['c'] }] },
  ]);
  assert.deepEqual(drawn('`` sin cierre ` aquí').map(shape), [{ p: ['`` sin cierre ` aquí'] }]);
});
