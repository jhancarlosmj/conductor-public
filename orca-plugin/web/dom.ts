// Draws host nodes into the page, changing only what changed since the last draw, so a box
// being typed in, its caret and the element with the focus stay as they are. A keyed child is
// kept by its key wherever it was among its siblings, and an unkeyed one when it has the same
// tag at the same place; any other is drawn anew. Kept children are moved as little as the new
// order allows, and one that holds the focus keeps it, and its caret, when it moves.
import type { AttrValue, Handler, HostElement, HostNode } from './render.ts';

type Drawn = Element & {
  __host?: HostElement;
  __handlers?: Record<string, Handler>;
  __listening?: Set<string>;
};

/**
 * Props a form field holds as the person changes it, set from the view only when they change.
 * On any other element, an option's `value` among them, they are plain attributes.
 */
const HELD = new Set(['value', 'checked', 'defaultValue', 'defaultChecked']);
const FIELDS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const held = (element: Element, name: string): boolean =>
  HELD.has(name) && FIELDS.has(element.tagName);

const setAttr = (element: Element, name: string, value: AttrValue) => {
  if (value === undefined || value === null || value === false) element.removeAttribute(name);
  else element.setAttribute(name, value === true ? '' : String(value));
};

function setHeld(element: Drawn, name: string, value: AttrValue, created: boolean) {
  const field = element as unknown as Record<string, unknown>;
  if (name === 'defaultValue' || name === 'defaultChecked') {
    if (created && value !== undefined)
      field[name === 'defaultValue' ? 'value' : 'checked'] = value;
    return;
  }
  if (value === undefined) return;
  // A select or a switch shows what the view says; a text box keeps what was typed until the
  // view says something else (an echo of what was typed changes nothing).
  const previous = element.__host?.attrs[name];
  if (created || element.tagName === 'SELECT' || name === 'checked' || previous !== value) {
    if (field[name] !== value) field[name] = value;
  }
}

function update(element: Drawn, host: HostElement, created: boolean) {
  const before = created ? {} : (element.__host?.attrs ?? {});
  for (const [name, value] of Object.entries(host.attrs)) {
    if (!held(element, name) && (created || before[name] !== value)) setAttr(element, name, value);
  }
  for (const name of Object.keys(before)) {
    if (!(name in host.attrs) && !held(element, name)) element.removeAttribute(name);
  }
  const listening = (element.__listening ??= new Set());
  for (const name of Object.keys(host.on)) {
    if (listening.has(name)) continue;
    listening.add(name);
    element.addEventListener(name, (event) => element.__handlers?.[name]?.(event));
  }
  element.__handlers = { ...host.on };
  patch(element, host.children);
  // After the children: a select takes a value only once it has the option.
  for (const [name, value] of Object.entries(host.attrs)) {
    if (held(element, name)) setHeld(element, name, value, created);
  }
  element.__host = host;
}

const sameKind = (node: ChildNode | undefined, host: HostNode): boolean => {
  if (!node) return false;
  if (typeof host === 'string') return node.nodeType === 3;
  const drawn = (node as Drawn).__host;
  return (
    node.nodeType === 1 &&
    (node as Element).tagName.toLowerCase() === host.tag &&
    (drawn?.key ?? undefined) === host.key
  );
};

const keyOf = (node: ChildNode): string | undefined =>
  node.nodeType === 1 ? (node as Drawn).__host?.key : undefined;

/**
 * The children of `old` that `nodes` keep, at each one's place in `nodes`: a keyed one by its
 * key, an unkeyed one when it stood at the same place. Each is kept once at most.
 */
function keptChildren(old: readonly ChildNode[], nodes: readonly HostNode[]) {
  const byKey = new Map<string, ChildNode>();
  for (const node of old) {
    const key = keyOf(node);
    if (key !== undefined && !byKey.has(key)) byKey.set(key, node);
  }
  const used = new Set<ChildNode>();
  return nodes.map((host, index): ChildNode | undefined => {
    const key = typeof host === 'string' ? undefined : host.key;
    const candidate = key === undefined ? old[index] : byKey.get(key);
    if (!candidate || used.has(candidate) || !sameKind(candidate, host)) return undefined;
    used.add(candidate);
    return candidate;
  });
}

/**
 * The places in `sequence` of a longest increasing run of its numbers (patience sorting,
 * O(n log n)): the kept children that can stay where they are while the others move.
 */
function longestIncreasing(sequence: readonly number[]): Set<number> {
  const tails: number[] = [];
  const previous: number[] = [];
  sequence.forEach((value, at) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sequence[tails[middle]!]! < value) low = middle + 1;
      else high = middle;
    }
    previous[at] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = at;
  });
  const run = new Set<number>();
  for (let at = tails.at(-1) ?? -1; at !== -1; at = previous[at]!) run.add(at);
  return run;
}

type Caret = {
  selectionStart?: number | null;
  selectionEnd?: number | null;
  selectionDirection?: 'forward' | 'backward' | 'none' | null;
  setSelectionRange?: (
    start: number,
    end: number,
    direction?: 'forward' | 'backward' | 'none',
  ) => void;
  focus?: (options?: FocusOptions) => void;
};

/**
 * Puts `node`, already among `parent`'s children, before `before`. A browser with moveBefore
 * keeps the focus through the move; elsewhere the element with the focus gets it back, with
 * its caret, since a plain move takes it away.
 */
function move(parent: Element, node: ChildNode, before: ChildNode | null): void {
  const moveBefore = (parent as { moveBefore?: (node: Node, child: Node | null) => void })
    .moveBefore;
  if (typeof moveBefore === 'function') {
    try {
      moveBefore.call(parent, node, before);
      return;
    } catch {
      // Not movable here (a parent off the page): moved the plain way below.
    }
  }
  const active = parent.ownerDocument.activeElement;
  const holds = active !== null && node.contains(active);
  const caret = active as Caret | null;
  const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = caret ?? {};
  parent.insertBefore(node, before);
  if (!holds || parent.ownerDocument.activeElement === active) return;
  caret?.focus?.({ preventScroll: true });
  if (typeof start === 'number' && typeof end === 'number')
    caret?.setSelectionRange?.(start, end, direction ?? undefined);
}

/** Makes `parent`'s children what `nodes` say. */
export function patch(parent: Element, nodes: readonly HostNode[]): void {
  const document = parent.ownerDocument;
  const old = [...parent.childNodes];
  const kept = keptChildren(old, nodes);
  const keptSet = new Set(kept);
  for (const node of old) if (!keptSet.has(node)) node.remove();
  // The kept children in their new order, by their old place: the longest run already in order
  // stays, and every other is placed against it.
  const oldPlace = new Map(old.map((node, at) => [node, at]));
  const keptAt = kept.flatMap((node, at) => (node ? [at] : []));
  const staying = longestIncreasing(keptAt.map((at) => oldPlace.get(kept[at]!)!));
  const stays = new Set([...staying].map((run) => keptAt[run]));
  let next: ChildNode | null = null;
  for (let index = nodes.length - 1; index >= 0; index--) {
    const host = nodes[index]!;
    const existing = kept[index];
    if (existing) {
      if (!stays.has(index) && existing.nextSibling !== next) move(parent, existing, next);
      if (typeof host === 'string') {
        if (existing.nodeValue !== host) existing.nodeValue = host;
      } else update(existing as Drawn, host, false);
      next = existing;
      continue;
    }
    const created =
      typeof host === 'string' ? document.createTextNode(host) : document.createElement(host.tag);
    parent.insertBefore(created, next);
    if (typeof host !== 'string') update(created as Drawn, host, true);
    next = created;
  }
}
