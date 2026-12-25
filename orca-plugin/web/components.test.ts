// What some of the page's components draw from props Orca would not draw as given
// (web/components.ts): a Box's lengths, and a Link's address.
import { assert, test } from 'orca/testing';
import { Box, Input, Link } from './components.ts';
import { toHost, type HostElement } from './render.ts';
import { takeWarnings } from './warnings.ts';

const drawn = (node: unknown): HostElement => toHost(node as never)[0] as HostElement;

test('a Box takes pixels from 0 to 4096 and whole percents, and drops any other length', () => {
  const box = drawn(
    Box({
      width: 320,
      maxWidth: '50%',
      height: '10px;background:url(https://example.com/x)' as never,
      minWidth: -3,
      minHeight: 5_000,
      maxHeight: '12.5%',
      columns: 7 as never,
    }),
  );
  assert.equal(box.attrs['style'], 'width:320px;max-width:50%');
  assert.deepEqual(drawn(Box({ width: Number.NaN, height: '100%' })).attrs['style'], 'height:100%');
  assert.equal(drawn(Box({ height: '101%' as never })).attrs['style'], undefined);
  assert.deepEqual(takeWarnings(), [
    'Box: ignored invalid height',
    'Box: ignored invalid minWidth',
    'Box: ignored invalid minHeight',
    'Box: ignored invalid maxHeight',
    'Box: ignored invalid columns',
    'Box: ignored invalid width',
  ]);
});

test('a Link to an address Orca does not open is a link that opens nothing, with Orca’s warning', () => {
  for (const href of ['/demo/issues/15', 'issues/15', 'javascript:alert(1)', 'ftp://x/y', '']) {
    const link = drawn(Link({ href, children: 'enlace' }));
    assert.equal(link.attrs['href'], undefined, href);
    assert.equal(link.attrs['role'], 'link', href);
    assert.deepEqual(link.children, ['enlace']);
  }
  assert.deepEqual(takeWarnings(), ['Link: ignored invalid href']);
  for (const href of ['https://github.com/x', 'http://x.y', 'mailto:a@b.c']) {
    assert.equal(drawn(Link({ href, children: 'enlace' })).attrs['href'], href);
  }
  assert.deepEqual(takeWarnings(), []);
});

test('an Input submits on Enter what it holds, but not the Enter that ends a composed character', () => {
  const submitted: string[] = [];
  const field = drawn(
    Input({ label: 'Buscar', type: 'search', onSubmit: (v) => submitted.push(v) }),
  );
  const box = field.children[1] as HostElement;
  assert.equal(box.attrs['type'], 'search');
  const press = (key: string, isComposing = false) =>
    box.on['keydown']?.({
      key,
      isComposing,
      target: { value: 'texto' },
      preventDefault() {},
    } as unknown as Event);
  press('a');
  press('Enter', true);
  assert.deepEqual(submitted, []);
  press('Enter');
  assert.deepEqual(submitted, ['texto']);
  assert.equal((drawn(Input({ label: 'x' })).children[1] as HostElement).attrs['type'], 'text');
});
