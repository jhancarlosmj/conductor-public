// What JSX makes on the web page (ADR 0022): an element names a component, or a host tag
// such as `div`, with its props. Components return elements; rendering turns them into host
// nodes (web/render.ts), which web/dom.ts draws into the page.

const ELEMENT = Symbol.for('conductor.web.element');
export const Fragment: unique symbol = Symbol.for('conductor.web.fragment');

/** As Orca's `OrcaElement`: opaque to the view. */
export type WebElement = { readonly $$typeof: symbol };
export type WebNode =
  WebElement | string | number | boolean | null | undefined | readonly WebNode[];

/** What an element holds, for the renderer and for the components that read their children. */
export type ElementParts = {
  readonly $$typeof: symbol;
  readonly type: unknown;
  readonly props: Readonly<Record<string, unknown>>;
  readonly key: string | undefined;
};

export const isElement = (node: unknown): node is ElementParts =>
  typeof node === 'object' && node !== null && (node as ElementParts).$$typeof === ELEMENT;

export function jsx(type: unknown, props: object, key?: string | number): WebElement {
  return {
    $$typeof: ELEMENT,
    type,
    props,
    key: key === undefined ? undefined : String(key),
  } as ElementParts;
}
export const jsxs = jsx;

export function h(type: unknown, props: object | null, ...children: WebNode[]): WebElement {
  const { key, ...rest } = (props ?? {}) as { key?: string | number };
  return jsx(
    type,
    children.length ? { ...rest, children: children.length === 1 ? children[0] : children } : rest,
    key,
  );
}

/** The elements among `node`, arrays and fragments flattened, nothing else kept. */
export const elementsOf = (node: unknown): ElementParts[] => {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (!isElement(node)) return [];
  return node.type === Fragment ? elementsOf(node.props['children']) : [node];
};
