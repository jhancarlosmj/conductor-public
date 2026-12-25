// What a person reads and what they can use, on the page and in Orca, for the test that
// compares them (web/parity.test.ts). Both readings join the words of each part with a
// space and fold whitespace, so they differ only where the words differ.
import { keyValueText } from './components.ts';
import { markdown } from './markdown.ts';
import { relativeTime, type RelativeTimeFormat } from './relative-time.ts';
import { toHost, type HostElement, type HostNode } from './render.ts';

const fold = (parts: readonly string[]): string => parts.join(' ').replace(/\s+/g, ' ').trim();

/** Whether the page leaves `element` out of what a person sees. */
const hiddenOnPage = (element: HostElement): boolean =>
  element.attrs['aria-hidden'] === 'true' ||
  element.attrs['hidden'] === true ||
  String(element.attrs['class'] ?? '')
    .split(' ')
    .includes('sr-only');

/** The types of `Input`'s one-line box, as Orca's `InputProps` has them; no type is text. */
const TEXT_TYPES: ReadonlySet<unknown> = new Set([undefined, 'text', 'search', 'password']);

/** The one-line boxes of `Input`, by their type: any other `input` is no text box. */
const isTextInput = (element: HostElement): boolean =>
  element.tag === 'input' && TEXT_TYPES.has(element.attrs['type']);

const hostWords = (node: HostNode): string[] => {
  if (typeof node === 'string') return [node];
  if (hiddenOnPage(node)) return [];
  if (node.tag === 'select') {
    const value = String(node.attrs['value'] ?? '');
    const options = node.children.filter(
      (child): child is HostElement => typeof child !== 'string' && child.tag === 'option',
    );
    const shown = options.find((option) => String(option.attrs['value']) === value) ?? options[0];
    return shown ? shown.children.flatMap(hostWords) : [];
  }
  if (node.tag === 'textarea' || isTextInput(node))
    return [String(node.attrs['value'] ?? node.attrs['defaultValue'] ?? '')];
  return node.children.flatMap(hostWords);
};

/** The words of the page, in the order it draws them. */
export const hostReading = (nodes: readonly HostNode[]): string => fold(nodes.flatMap(hostWords));

/** The controls a person can use, by role, each in the order it is drawn. */
export const CONTROL_ROLES = [
  'button',
  'combobox',
  'tab',
  'textbox',
  'switch',
  'checkbox',
  'link',
  'disclosure',
] as const;
export type ControlRole = (typeof CONTROL_ROLES)[number];
export type Control = { role: ControlRole; name: string; disabled: boolean };

/** The role a host element has for a person, from its tag or its own `role`. */
export const roleOf = (element: HostElement): string | null => {
  const explicit = element.attrs['role'];
  if (element.tag === 'button' && element.attrs['aria-expanded'] !== undefined) return 'disclosure';
  if (typeof explicit === 'string') return explicit;
  if (element.tag === 'button') return 'button';
  if (element.tag === 'a' && element.attrs['href']) return 'link';
  if (element.tag === 'select') return 'combobox';
  // Orca gives every Input the role textbox, a search one too.
  if (element.tag === 'textarea' || isTextInput(element)) return 'textbox';
  if (element.tag === 'input' && element.attrs['type'] === 'checkbox') return 'checkbox';
  return null;
};

const elementsIn = (nodes: readonly HostNode[]): HostElement[] =>
  nodes.flatMap((node) => (typeof node === 'string' ? [] : [node, ...elementsIn(node.children)]));

const controlName = (element: HostElement): string =>
  typeof element.attrs['aria-label'] === 'string'
    ? element.attrs['aria-label']
    : hostReading([element]);

export const hostControls = (nodes: readonly HostNode[]): Control[] => {
  const elements = elementsIn(nodes);
  return CONTROL_ROLES.flatMap((role) =>
    elements
      .filter((element) => roleOf(element) === role)
      .map((element) => ({
        role,
        name: fold([controlName(element)]),
        disabled: element.attrs['disabled'] === true,
      })),
  );
};

/** The first control of `role` named `name`, or what says it is missing. */
export const findControl = (
  nodes: readonly HostNode[],
  role: string,
  name: string,
): HostElement => {
  const found = elementsIn(nodes).find(
    (element) => roleOf(element) === role && fold([controlName(element)]) === name,
  );
  if (!found) throw new Error(`no ${role} named «${name}» on the page`);
  return found;
};

/** The tablist named `label`, for choosing one of its tabs. */
export const findTabs = (nodes: readonly HostNode[], label: string): HostElement | null =>
  elementsIn(nodes).find(
    (element) => element.attrs['role'] === 'tablist' && element.attrs['aria-label'] === label,
  ) ?? null;

/** A node of Orca's drawn tree, as `TestPanel.tree()` gives it. */
export type OrcaTree = {
  type: string;
  key?: string;
  props?: Record<string, unknown>;
  children?: (OrcaTree | string)[];
};

type Props = Record<string, unknown>;
const text = (value: unknown): string[] =>
  typeof value === 'string' && value ? [value] : typeof value === 'number' ? [String(value)] : [];

/**
 * The words Orca draws for its tree: what each component shows of its props, then its
 * children; only the selected tab's content and only open Collapsibles' content.
 */
export const orcaReading = (
  tree: OrcaTree | string | null,
  options: { locale: string; now?: number },
): string => {
  const now = options.now ?? Date.now();
  const when = (at: unknown, format: unknown) =>
    relativeTime(Number(at), now, format as RelativeTimeFormat | undefined, options.locale);
  const words = (node: OrcaTree | string): string[] => {
    if (typeof node === 'string') return [node];
    const props: Props = node.props ?? {};
    const children = node.children ?? [];
    const inner = () => children.flatMap(words);
    switch (node.type) {
      case 'Tabs': {
        const tabs = children.filter((child): child is OrcaTree => typeof child !== 'string');
        const first = tabs.find((tab) => !tab.props?.['disabled'])?.props?.['value'];
        const selected = props['value'] ?? props['defaultValue'] ?? first;
        const shown = tabs.find((tab) => tab.props?.['value'] === selected);
        return [
          ...tabs.flatMap((tab) => text(tab.props?.['label'])),
          ...(shown?.children ?? []).flatMap(words),
        ];
      }
      case 'Collapsible': {
        const open = Boolean(props['open'] ?? props['defaultOpen'] ?? false);
        return [...text(props['title']), ...text(props['description']), ...(open ? inner() : [])];
      }
      case 'Card':
      case 'EmptyState':
      case 'ListItem':
        return [...text(props['title']), ...text(props['description']), ...inner()];
      case 'Callout':
        return [...text(props['title']), ...inner()];
      case 'IconButton':
      case 'Separator':
      case 'Skeleton':
        return [];
      case 'Select': {
        const options = (props['options'] ?? []) as { value: string; label: string }[];
        const value = props['value'] ?? props['defaultValue'];
        const shown = options.find((option) => option.value === value);
        return [
          ...(props['labelHidden'] ? [] : text(props['label'])),
          shown ? shown.label : String(props['placeholder'] ?? ''),
        ];
      }
      case 'Input':
      case 'Textarea':
        return [
          ...(props['labelHidden'] ? [] : text(props['label'])),
          String(props['value'] ?? props['defaultValue'] ?? ''),
        ];
      case 'Switch':
        return text(props['label']);
      case 'CodeView':
        return [String(props['code'] ?? '')];
      case 'Markdown':
        return [hostReading(toHost(markdown(String(props['content'] ?? ''))))];
      case 'KeyValue':
        return (
          (props['items'] ?? []) as { label: string; value: string | number | boolean | null }[]
        ).flatMap((item) => [item.label, keyValueText(item.value)]);
      case 'Table': {
        const columns = (props['columns'] ?? []) as { key: string; label: string }[];
        const rows = (props['rows'] ?? []) as { cells: Record<string, unknown> }[];
        const cell = (value: unknown): string =>
          value === null || value === undefined
            ? ''
            : typeof value === 'object'
              ? when((value as Props)['at'], (value as Props)['format'])
              : String(value);
        return [
          ...columns.map((column) => column.label),
          ...rows.flatMap((row) => columns.map((column) => cell(row.cells[column.key]))),
          ...(rows.length ? [] : text(props['emptyText'])),
        ];
      }
      case 'RelativeTime':
        return [when(props['at'], props['format'])];
      default:
        return inner();
    }
  };
  return tree === null ? '' : fold(words(tree));
};
