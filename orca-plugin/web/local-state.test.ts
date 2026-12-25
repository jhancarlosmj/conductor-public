// The state a component keeps between draws on the page (web/render.ts, `useLocal`), such
// as an uncontrolled Collapsible's, belongs to the component drawn at its place. In the
// minified page components may have no name, or the same one; another component drawn at
// the same place must start from its own state, never from the last one's.
import { assert, test } from 'orca/testing';
import { bundle } from './bundled.ts';
import { hostReading } from './reading.ts';

const VIEW = `
import { atom, Button, Collapsible, h, read, set, Stack } from 'orca';
import { startPage } from './testing.ts';

const shown = atom(0);
// Anonymous, so their names say nothing of which is which.
const views = [
  () => h(Collapsible, { title: 'Primero' }, 'contenido del primero'),
  () => h(Collapsible, { title: 'Segundo' }, 'contenido del segundo'),
];
const View = () => {
  const Shown = views[read(shown)];
  return h(Stack, null, h(Button, { onPress: () => set(shown, 1 - read(shown)) }, 'Cambiar'), h(Shown, null));
};
export const start = async (options) => startPage({ default: View }, options);
`;

test('another component at the same place starts from its own state, in the minified page', async () => {
  const page = await (
    await bundle(VIEW)
  ).start({ settings: {}, requests: () => ({}), locale: 'en-US' });
  try {
    await page.settled();
    await page.act({ toggle: 'Primero' });
    assert.match(hostReading(page.tree()), /contenido del primero/);
    await page.act({ press: { role: 'button', name: 'Cambiar' } });
    assert.equal(hostReading(page.tree()), 'Cambiar Segundo', 'the second starts folded');
    await page.act({ press: { role: 'button', name: 'Cambiar' } });
    assert.equal(hostReading(page.tree()), 'Cambiar Primero', 'state gone with its component');
    assert.deepEqual(page.errors(), []);
  } finally {
    page.stop();
  }
});
