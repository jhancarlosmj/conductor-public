// Drawing host nodes into the page (web/dom.ts) changes only what changed: what a person
// typed, the element with the focus and its handlers stay right across draws. Node has no
// DOM, so a small stand-in records what the page would hold.
import { assert, test } from 'orca/testing';
import { boardFixture, liveFixture } from '../src/fixtures.ts';
import { bundledPanel } from './bundled.ts';
import { patch } from './dom.ts';
import { jsx, type WebNode } from './element.ts';
import { tag, toHost, type HostElement, type HostNode } from './render.ts';

class FakeNode {
  parentNode: FakeElement | null = null;
  constructor(
    readonly nodeType: number,
    public nodeValue: string | null,
    readonly ownerDocument: FakeDocument,
  ) {}
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }
  contains(other: FakeNode | null): boolean {
    for (let at = other; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  /** As in a browser, a node taken off the page takes the focus with it. */
  remove() {
    const siblings = this.parentNode?.childNodes;
    siblings?.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
  }
}

class FakeElement extends FakeNode {
  readonly childNodes: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners: Record<string, ((event: unknown) => void)[]> = {};
  #text = '';
  checked = false;
  get value() {
    return this.#text;
  }
  set value(next: string) {
    this.#text = next;
    this.written++;
  }
  /** How many times its value was set: in a browser each one moves the caret to the end. */
  written = 0;
  constructor(
    readonly tagName: string,
    document: FakeDocument,
  ) {
    super(1, null, document);
  }
  selectionStart = 0;
  selectionEnd = 0;
  get lastChild() {
    return this.childNodes.at(-1) ?? null;
  }
  appendChild(node: FakeNode) {
    return this.insertBefore(node, null);
  }
  /** A node already on the page is taken off it first, and so loses the focus. */
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.remove();
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    if (this.tagName === 'SELECT' && !this.value && node instanceof FakeElement) {
      this.value = node.attributes.get('value') ?? '';
    }
    return node;
  }
  replaceChild(node: FakeNode, old: FakeNode) {
    this.insertBefore(node, old);
    old.remove();
    return old;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(name: string, listener: (event: unknown) => void) {
    (this.listeners[name] ??= []).push(listener);
  }
  dispatch(name: string) {
    for (const listener of this.listeners[name] ?? []) listener({ target: this });
  }
}

/** A select takes only a value one of its options has, as a browser's does. */
class FakeSelect extends FakeElement {
  #value = '';
  override get value() {
    return this.#value;
  }
  override set value(next: string) {
    const has = this.childNodes.some(
      (child) => child instanceof FakeElement && child.attributes.get('value') === next,
    );
    this.#value = has ? next : this.#value;
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  createElement(tag: string) {
    return tag === 'select'
      ? new FakeSelect(tag.toUpperCase(), this)
      : new FakeElement(tag.toUpperCase(), this);
  }
  createTextNode(text: string) {
    return new FakeNode(3, text, this);
  }
}

const element = (
  tag: string,
  attrs: HostElement['attrs'] = {},
  children: HostNode[] = [],
  on: HostElement['on'] = {},
  key?: string,
): HostElement => ({ tag, key, attrs, on, children });

const root = () => new FakeDocument().createElement('main');
const keyOf = (node: FakeNode) => (node as { __host?: HostElement }).__host?.key;
const draw = (into: FakeElement, nodes: HostNode[]) => patch(into as unknown as Element, nodes);

test('a box keeps what was typed while the view says the same, and takes what the view says next', () => {
  const page = root();
  draw(page, [element('textarea', { value: '' })]);
  const box = page.childNodes[0] as FakeElement;
  box.value = 'Lo que escribo';
  draw(page, [element('textarea', { value: '' })]);
  assert.equal(page.childNodes[0], box, 'the same box, so it keeps the focus');
  assert.equal(box.value, 'Lo que escribo');
  draw(page, [element('textarea', { value: 'Lo que escribo' })]);
  assert.equal(box.value, 'Lo que escribo');
  draw(page, [element('textarea', { value: '' })]);
  assert.equal(box.value, '', 'a posted comment empties the box');
});

/** Every element under `from`, itself included: one taken off the page is not among them. */
const allIn = (from: FakeElement): FakeElement[] => [
  from,
  ...from.childNodes.flatMap((child) => (child instanceof FakeElement ? allIn(child) : [])),
];
const labelled = (from: FakeElement, label: string) =>
  allIn(from).find((each) => each.attributes.get('aria-label') === label);

test('the search box of the triage tab stays, with its text and its caret, while the list below changes', async () => {
  const web = await bundledPanel();
  const panel = await web.start({
    settings: { projectConfig: '/conductor/projects/demo.json' },
    requests: (fail) => {
      let followed = 0;
      return {
        'board.get': () => ({ ok: true, value: boardFixture() }),
        'projects.list': () => ({ ok: false, problem: 'none' }),
        'live.next': () => {
          if (followed++) throw fail('timeout');
          return { ok: true, value: liveFixture('x\n') };
        },
      };
    },
    locale: 'en-US',
  });
  try {
    await panel.settled();
    await panel.act({ select: { label: 'Vista', value: 'triage' } });
    const page = root();
    const redraw = () => draw(page, [...panel.tree()]);
    const issues = () =>
      allIn(page).filter((each) => each.attributes.get('class') === 'o-Card').length;
    redraw();
    const box = labelled(page, 'Buscar');
    assert.ok(box);
    // From the whole list to one issue, to none, and back to the whole one.
    for (const [typed, left] of [
      ['otra', 1],
      ['otra cosa', 0],
      ['', 2],
    ] as const) {
      box.value = typed;
      const written: number = box.written;
      box.dispatch('input');
      await panel.settled();
      redraw();
      assert.equal(issues(), left, `«${typed}»`);
      assert.equal(labelled(page, 'Buscar'), box, 'the same box, so it keeps the focus');
      assert.equal(box.value, typed);
      assert.equal(box.written, written, 'nothing sets its text again, so the caret stays');
    }
    assert.deepEqual(panel.errors(), []);
  } finally {
    panel.stop();
  }
});

test('a box seeded by defaultValue is seeded once', () => {
  const page = root();
  draw(page, [element('textarea', { defaultValue: 'semilla' })]);
  const box = page.childNodes[0] as FakeElement;
  assert.equal(box.value, 'semilla');
  box.value = 'otra cosa';
  draw(page, [element('textarea', { defaultValue: 'semilla' })]);
  assert.equal(box.value, 'otra cosa');
});

test('a switch and a select show what the view says, whatever was clicked', () => {
  const page = root();
  const options = ['a', 'b'].map((value) =>
    element('option', { value }, [value.toUpperCase()], {}, value),
  );
  draw(page, [
    element('input', { type: 'checkbox', checked: false }),
    element('select', { value: 'b' }, options),
  ]);
  const [toggle, select] = page.childNodes as FakeElement[];
  assert.equal(select?.value, 'b', 'the value is set once the options are there');
  assert.deepEqual(
    select?.childNodes.map((option) => (option as FakeElement).attributes.get('value')),
    ['a', 'b'],
    'an option keeps its value as an attribute',
  );
  toggle!.checked = true;
  draw(page, [
    element('input', { type: 'checkbox', checked: false }),
    element('select', { value: 'b' }, options),
  ]);
  assert.equal(toggle!.checked, false);
});

test('a redraw calls the newest handler, through one listener', () => {
  const page = root();
  const pressed: string[] = [];
  draw(page, [element('button', {}, ['Responder'], { click: () => pressed.push('first') })]);
  draw(page, [element('button', {}, ['Responder'], { click: () => pressed.push('second') })]);
  const button = page.childNodes[0] as FakeElement;
  button.dispatch('click');
  assert.deepEqual(pressed, ['second']);
  assert.equal(button.listeners['click']?.length, 1);
  draw(page, [element('button', {}, ['Responder'])]);
  button.dispatch('click');
  assert.deepEqual(pressed, ['second'], 'a handler gone is not called');
});

test('attributes and text follow the view, and what it no longer draws goes', () => {
  const page = root();
  draw(page, [element('span', { class: 'o-Badge', title: 'x' }, ['uno']), element('hr'), 'texto']);
  const badge = page.childNodes[0] as FakeElement;
  draw(page, [element('span', { class: 'o-Badge tone-danger' }, ['dos'])]);
  assert.equal(page.childNodes.length, 1);
  assert.equal(page.childNodes[0], badge);
  assert.equal(badge.attributes.get('class'), 'o-Badge tone-danger');
  assert.equal(badge.attributes.has('title'), false);
  assert.equal(badge.childNodes[0]?.nodeValue, 'dos');
  draw(page, [element('span', { disabled: true }), element('span', { disabled: false })]);
  assert.equal(badge.attributes.get('disabled'), '');
  assert.equal((page.childNodes[1] as FakeElement).attributes.has('disabled'), false);
});

test('a child of another key is drawn anew, so one ticket never inherits another’s box', () => {
  const page = root();
  draw(page, [element('li', {}, [element('textarea', { value: '' })], {}, '15')]);
  const first = page.childNodes[0];
  draw(page, [element('li', {}, [element('textarea', { value: '' })], {}, '16')]);
  assert.notEqual(page.childNodes[0], first);
});

test('a box being written in stays its own issue’s while issues above it leave and come back', () => {
  const Issue = ({ number }: { number: number }): WebNode =>
    jsx(Titled, { label: `Comentario en #${number}` });
  const Titled = ({ label }: { label: string }): WebNode =>
    tag('section', null, tag('textarea', { 'aria-label': label }));
  const list = (...numbers: number[]) =>
    toHost(numbers.map((number) => jsx(Issue, { number }, String(number))));
  const labels = () =>
    allIn(page).flatMap((each) => each.attributes.get('aria-label')?.replace(/\D+/, '') ?? []);
  const page = root();
  draw(page, list(20, 21, 22, 23));
  const box = labelled(page, 'Comentario en #22');
  assert.ok(box);
  for (const numbers of [[22, 23], [20, 22], [19, 20, 21, 22, 24], [22], [23, 22]]) {
    draw(page, list(...numbers));
    assert.deepEqual(labels(), numbers.map(String));
    assert.equal(labelled(page, 'Comentario en #22'), box, String(numbers));
  }
});

test('a keyed child keeps its element, its focus and its caret when the list is reordered', () => {
  const item = (key: string) =>
    element('li', {}, [element('textarea', { 'aria-label': key, value: '' })], {}, key);
  const order = (...keys: string[]) => keys.map(item);
  const page = root();
  draw(page, order('a', 'b', 'c', 'd', 'e'));
  const items = new Map(page.childNodes.map((node) => [keyOf(node), node]));
  const box = labelled(page, 'c')!;
  box.value = 'a medias';
  box.focus();
  box.setSelectionRange(2, 4);
  for (const keys of [
    ['c', 'a', 'b', 'd', 'e'],
    ['e', 'd', 'c', 'b', 'a'],
    ['b', 'a', 'e', 'c'],
    ['c', 'b', 'f', 'a', 'e'],
  ]) {
    draw(page, order(...keys));
    assert.deepEqual(page.childNodes.map(keyOf), keys, keys.join());
    for (const node of page.childNodes) {
      const was = items.get(keyOf(node));
      if (was) assert.equal(node, was, `${keyOf(node)} keeps its element, in ${keys.join()}`);
    }
    assert.equal(labelled(page, 'c'), box);
    assert.equal(page.ownerDocument.activeElement, box, `the focus stays, in ${keys.join()}`);
    assert.deepEqual([box.selectionStart, box.selectionEnd], [2, 4], 'and so does the caret');
    assert.equal(box.value, 'a medias');
  }
});

test('a reorder moves only the children out of order', () => {
  const page = root();
  const keys = Array.from({ length: 50 }, (_, at) => String(at));
  draw(
    page,
    keys.map((key) => element('li', {}, [key], {}, key)),
  );
  let moved = 0;
  const insert = page.insertBefore.bind(page);
  page.insertBefore = (node, before) => {
    moved++;
    return insert(node, before);
  };
  // The last one first: one move, not fifty.
  const reordered = [keys.at(-1)!, ...keys.slice(0, -1)];
  draw(
    page,
    reordered.map((key) => element('li', {}, [key], {}, key)),
  );
  assert.deepEqual(page.childNodes.map(keyOf), reordered);
  assert.equal(moved, 1);
});
