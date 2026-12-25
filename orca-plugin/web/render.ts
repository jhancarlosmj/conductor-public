// Turns the view's elements into host nodes (ADR 0022): plain data naming the tags, the
// attributes, the handlers and the text the page draws. web/dom.ts draws them, and the tests
// read them, so what they check is what the page shows.
import { Fragment, isElement, jsx, type WebElement, type WebNode } from './element.ts';

export type AttrValue = string | number | boolean | null | undefined;
export type Handler = (event: Event) => void;
export type HostElement = {
  readonly tag: string;
  readonly key: string | undefined;
  readonly attrs: Readonly<Record<string, AttrValue>>;
  /** By event name: `click`, `input`, `keydown`... */
  readonly on: Readonly<Record<string, Handler>>;
  readonly children: readonly HostNode[];
};
export type HostNode = HostElement | string;

type Attrs = Record<string, AttrValue | Handler>;

/**
 * A host element of tag `name`: `key` keeps it apart from its siblings, `on…` functions are
 * its handlers, the rest its attributes.
 */
export function tag(name: string, attrs: Attrs | null, ...children: WebNode[]): WebElement {
  const { key, ...rest } = attrs ?? {};
  return jsx(
    name,
    { attrs: rest, children },
    key === undefined || key === null ? undefined : String(key),
  );
}

/** A component's own state, kept by its place in the drawn tree while it stays there. */
const local = new Map<string, unknown>();
/**
 * Each component's own number, which its place in the drawn tree names: a minified page can
 * give two components the same name, or none.
 */
const componentIds = new WeakMap<object, number>();
let lastComponentId = 0;
const componentId = (component: object): number => {
  let id = componentIds.get(component);
  if (id === undefined) {
    id = ++lastComponentId;
    componentIds.set(component, id);
  }
  return id;
};
let seen = new Set<string>();
let place: { path: string; slot: number } | null = null;
let changed: () => void = () => {};

/**
 * State a component keeps between draws, as Orca keeps an uncontrolled Tabs' choice: the
 * value, and a function that changes it and draws again.
 */
export function useLocal<T>(initial: T): [T, (value: T) => void] {
  if (!place) throw new Error('useLocal() outside a component');
  const key = `${place.path}:${place.slot++}`;
  seen.add(key);
  const value = local.has(key) ? (local.get(key) as T) : initial;
  return [
    value,
    (next) => {
      local.set(key, next);
      changed();
    },
  ];
}

function resolve(node: unknown, path: string, out: HostNode[]): void {
  if (node === null || node === undefined || typeof node === 'boolean') return;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child, index) => resolve(child, `${path}.${index}`, out));
    return;
  }
  if (!isElement(node)) return;
  const at = `${path}/${node.key ?? ''}`;
  const { type, props } = node;
  if (type === Fragment) {
    resolve(props['children'], at, out);
    return;
  }
  if (typeof type === 'string') {
    const attrs: Record<string, AttrValue> = {};
    const on: Record<string, Handler> = {};
    for (const [name, value] of Object.entries((props['attrs'] ?? {}) as Attrs)) {
      if (typeof value === 'function') on[name.slice(2).toLowerCase()] = value;
      else attrs[name] = value;
    }
    const children: HostNode[] = [];
    resolve(props['children'], at, children);
    out.push({ tag: type, key: node.key, attrs, on, children });
    return;
  }
  if (typeof type === 'function') {
    const outer = place;
    const path = `${at}c${componentId(type)}`;
    place = { path, slot: 0 };
    let drawn: unknown;
    try {
      drawn = (type as (props: unknown) => unknown)(props);
    } finally {
      place = outer;
    }
    // The component's key is its element's: it is what tells one issue's card from the next's.
    const keyed =
      isElement(drawn) && drawn.key === undefined && node.key !== undefined
        ? { ...drawn, key: node.key }
        : drawn;
    resolve(keyed, path, out);
  }
}

/** Draws `root` into host nodes; state of components no longer drawn is dropped. */
export function render(root: () => WebNode, onLocalChange: () => void): HostNode[] {
  changed = onLocalChange;
  seen = new Set();
  const out: HostNode[] = [];
  resolve(jsx(root, {}), '', out);
  for (const key of [...local.keys()]) if (!seen.has(key)) local.delete(key);
  return out;
}

/** `node` as host nodes, for content that keeps no state of its own, such as Markdown. */
export function toHost(node: WebNode): HostNode[] {
  const out: HostNode[] = [];
  resolve(node, '', out);
  return out;
}

/** Forgets every component's state, as a new run of the panel does. */
export function forgetLocal(): void {
  local.clear();
}
