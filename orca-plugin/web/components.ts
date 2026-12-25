// The components of Orca's catalog that the panel's view draws with, for the web page
// (ADR 0022): the same names and the same props, drawn as the page's own HTML and styled by
// web/panel.css. Each prop type is written here, not taken from Orca's typings, and
// web/props.test.ts checks that each accepts what Orca's does.
import { elementsOf, type WebElement, type WebNode } from './element.ts';
import { externalLink, markdown, safeHref } from './markdown.ts';
import { warn } from './warnings.ts';
import { relativeTime, type RelativeTimeFormat } from './relative-time.ts';
import { tag, useLocal, type Handler } from './render.ts';
import { clock } from './clock.ts';

export type { RelativeTimeFormat } from './relative-time.ts';
export type WebComponent<P> = (props: P) => WebNode;

export type Gap = 'none' | 'xs' | 'sm' | 'md' | 'lg';
export type Align = 'start' | 'center' | 'end' | 'stretch';
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
export type Size = 'xs' | 'sm' | 'md';
export type Variant = 'solid' | 'outline' | 'ghost';
export type Press = () => unknown;
export type IconName =
  | 'activity'
  | 'bar-chart-3'
  | 'bell'
  | 'blocks'
  | 'book'
  | 'bot'
  | 'bug'
  | 'calendar'
  | 'cloud'
  | 'code'
  | 'database'
  | 'file-text'
  | 'flag'
  | 'folder'
  | 'gauge'
  | 'globe'
  | 'hammer'
  | 'layers'
  | 'lightbulb'
  | 'package'
  | 'plug'
  | 'puzzle'
  | 'rocket'
  | 'star'
  | 'terminal'
  | 'wrench'
  | 'zap'
  | 'add'
  | 'remove'
  | 'delete'
  | 'edit'
  | 'refresh'
  | 'search'
  | 'settings'
  | 'check'
  | 'close'
  | 'info'
  | 'warning'
  | 'error'
  | 'open-external'
  | 'copy'
  | 'download'
  | 'upload'
  | 'play'
  | 'pause'
  | 'stop'
  | 'more'
  | 'expand'
  | 'collapse'
  | 'next'
  | 'filter'
  | 'branch'
  | 'file'
  | 'agent'
  | 'link';
export type WithChildren = { children?: WebNode };
export type Leaf = { children?: never };
export type MaxHeight = 'sm' | 'md' | 'lg' | 'none';

export type StackProps = WithChildren & { gap?: Gap; align?: Align };
export type RowProps = WithChildren & {
  gap?: Gap;
  align?: Align;
  justify?: 'start' | 'center' | 'end' | 'between';
  wrap?: boolean;
};
export type TextProps = WithChildren & {
  tone?: Tone;
  muted?: boolean;
  size?: Size;
  weight?: 'regular' | 'medium' | 'semibold';
  truncate?: boolean;
};
export type HeadingProps = WithChildren & { level?: 1 | 2 | 3 };
export type ButtonProps = WithChildren & {
  variant?: Variant;
  tone?: Tone;
  size?: Size;
  icon?: IconName;
  tooltip?: string;
  disabled?: boolean;
  onPress?: Press;
};
export type IconButtonProps = Leaf & {
  icon: IconName;
  label: string;
  tooltip?: string;
  variant?: Variant;
  tone?: Tone;
  size?: Size;
  disabled?: boolean;
  onPress?: Press;
};
export type BadgeProps = WithChildren & { tone?: Tone };
export type CardProps = WithChildren & { title?: string; description?: string };
export type ListProps = WithChildren & { label?: string };
export type ListItemProps = WithChildren & {
  title?: string;
  description?: string;
  icon?: IconName;
  current?: boolean;
  disabled?: boolean;
  onPress?: Press;
};
export type InputProps = Leaf & {
  label: string;
  labelHidden?: boolean;
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  type?: 'text' | 'search' | 'password';
  maxLength?: number;
  invalid?: boolean;
  disabled?: boolean;
  onChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
};
export type SwitchProps = Leaf & {
  label: string;
  checked?: boolean;
  defaultChecked?: boolean;
  disabled?: boolean;
  onChange?: (checked: boolean) => void;
};
export type SelectProps = Leaf & {
  label: string;
  labelHidden?: boolean;
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  options: readonly { value: string; label: string; disabled?: boolean }[];
  disabled?: boolean;
  onChange?: (value: string) => void;
};
export type SeparatorProps = Leaf & { orientation?: 'horizontal' | 'vertical' };
export type EmptyStateProps = WithChildren & {
  title: string;
  description?: string;
  icon?: IconName;
};
export type LinkProps = WithChildren & { href?: string; onPress?: Press };
export type CodeProps = WithChildren & { block?: boolean };
export type TextareaProps = Leaf & {
  label: string;
  labelHidden?: boolean;
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  rows?: number;
  maxLength?: number;
  invalid?: boolean;
  disabled?: boolean;
  onChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
};
export type TabsProps = WithChildren & {
  label: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
};
export type TabProps = WithChildren & {
  value: string;
  label: string;
  icon?: IconName;
  disabled?: boolean;
};
export type CollapsibleProps = WithChildren & {
  title: string;
  description?: string;
  open?: boolean;
  defaultOpen?: boolean;
  disabled?: boolean;
  onChange?: (open: boolean) => void;
};
export type CalloutProps = WithChildren & { tone?: Tone; title?: string; icon?: IconName };
export type SkeletonProps = Leaf & {
  shape?: 'text' | 'block' | 'circle';
  lines?: number;
  label?: string;
};
export type BoxLength = number | `${number}%`;
export type BoxProps = WithChildren & {
  direction?: 'row' | 'column';
  gap?: Gap;
  padding?: Gap;
  paddingX?: Gap;
  paddingY?: Gap;
  margin?: Gap;
  align?: Align;
  justify?: 'start' | 'center' | 'end' | 'between';
  wrap?: boolean;
  grow?: boolean;
  shrink?: boolean;
  width?: BoxLength;
  height?: BoxLength;
  minWidth?: BoxLength;
  minHeight?: BoxLength;
  maxWidth?: BoxLength;
  maxHeight?: BoxLength;
  columns?: 1 | 2 | 3 | 4 | 5 | 6;
  scroll?: 'x' | 'y' | 'both';
  border?: boolean | Tone;
  radius?: 'none' | 'sm' | 'md' | 'lg' | 'full';
  background?: 'none' | 'muted' | 'card' | Tone;
};
export type TableColumn = {
  key: string;
  label: string;
  align?: 'start' | 'center' | 'end';
  width?: 'auto' | 'xs' | 'sm' | 'md' | 'lg';
  minWidth?: 'auto' | 'xs' | 'sm' | 'md';
  hideBelow?: 'sm' | 'md';
  sortable?: boolean;
};
export type RelativeTimeCell = { type: 'relative'; at: number; format?: RelativeTimeFormat };
export type TableCell = string | number | boolean | null | RelativeTimeCell;
export type TableRow = { key: string; cells: Record<string, TableCell>; disabled?: boolean };
export type TableSort = { column: string; direction: 'asc' | 'desc' };
export type TableProps = Leaf & {
  label: string;
  columns: readonly TableColumn[];
  rows: readonly TableRow[];
  sort?: TableSort;
  selectionMode?: 'none' | 'single' | 'multiple';
  selected?: readonly string[];
  defaultSelected?: readonly string[];
  hasMore?: boolean;
  loading?: boolean;
  emptyText?: string;
  maxHeight?: MaxHeight;
  onSortChange?: (sort: TableSort) => void;
  onSelectionChange?: (selection: { keys: string[] }) => void;
  onRowAction?: (row: { key: string }) => void;
  onLoadMore?: () => void;
};
export type MarkdownProps = Leaf & { content: string };
export type CodeViewProps = Leaf & {
  code: string;
  language?: string;
  label?: string;
  lineNumbers?: boolean;
  wrap?: boolean;
  maxHeight?: MaxHeight;
};
export type KeyValueItem = {
  label: string;
  value: string | number | boolean | null;
  tone?: Tone;
  code?: boolean;
};
export type KeyValueProps = Leaf & { label?: string; items: readonly KeyValueItem[] };
export type RelativeTimeProps = Leaf & {
  at: number;
  format?: RelativeTimeFormat;
  tone?: Tone;
  muted?: boolean;
};

/** The classes of a component: its name, then each modifier that is set. */
const classes = (...names: (string | false | null | undefined)[]): string =>
  names.filter(Boolean).join(' ');

const GLYPHS: Partial<Record<IconName, string>> = {
  refresh: '↻',
  layers: '▤',
  flag: '⚑',
  agent: '◉',
  bot: '◉',
  'file-text': '▧',
  file: '▧',
  book: '▥',
  pause: '❚❚',
  play: '▶',
  stop: '■',
  check: '✓',
  close: '✕',
  info: 'ⓘ',
  warning: '⚠',
  error: '⊘',
  'open-external': '↗',
  link: '↗',
  add: '+',
  remove: '−',
  delete: '⌫',
  edit: '✎',
  search: '⌕',
  settings: '⚙',
  copy: '⧉',
  download: '↓',
  upload: '↑',
  more: '…',
  expand: '▾',
  collapse: '▴',
  next: '›',
  filter: '⏷',
  branch: '⑂',
  blocks: '▦',
};

/** An icon: decoration, hidden from the reading of the page. */
const icon = (name: IconName | undefined): WebNode =>
  name ? tag('span', { class: 'o-icon', 'aria-hidden': 'true' }, GLYPHS[name] ?? '•') : null;

const press =
  (onPress: Press | undefined): Handler =>
  () => {
    void onPress?.();
  };

export const Stack: WebComponent<StackProps> = ({ gap, align, children }) =>
  tag(
    'div',
    { class: classes('o-Stack', `gap-${gap ?? 'sm'}`, align && `align-${align}`) },
    children,
  );

export const Row: WebComponent<RowProps> = ({ gap, align, justify, wrap, children }) =>
  tag(
    'div',
    {
      class: classes(
        'o-Row',
        `gap-${gap ?? 'sm'}`,
        `align-${align ?? 'center'}`,
        justify && `justify-${justify}`,
        wrap && 'wrap',
      ),
    },
    children,
  );

export const Text: WebComponent<TextProps> = ({ tone, muted, size, weight, truncate, children }) =>
  tag(
    'span',
    {
      class: classes(
        'o-Text',
        tone && `tone-${tone}`,
        muted && 'muted',
        size && `size-${size}`,
        weight && `weight-${weight}`,
        truncate && 'truncate',
      ),
    },
    children,
  );

export const Heading: WebComponent<HeadingProps> = ({ level, children }) =>
  tag(`h${level ?? 1}`, { class: 'o-Heading' }, children);

export const Button: WebComponent<ButtonProps> = (props) =>
  tag(
    'button',
    {
      type: 'button',
      class: classes(
        'o-Button',
        `variant-${props.variant ?? 'solid'}`,
        `tone-${props.tone ?? 'neutral'}`,
        `size-${props.size ?? 'md'}`,
      ),
      title: props.tooltip,
      disabled: props.disabled ?? false,
      onClick: press(props.onPress),
    },
    icon(props.icon),
    props.children,
  );

export const IconButton: WebComponent<IconButtonProps> = (props) =>
  tag(
    'button',
    {
      type: 'button',
      class: classes(
        'o-IconButton',
        `variant-${props.variant ?? 'ghost'}`,
        `tone-${props.tone ?? 'neutral'}`,
        `size-${props.size ?? 'md'}`,
      ),
      'aria-label': props.label,
      title: props.tooltip ?? props.label,
      disabled: props.disabled ?? false,
      onClick: press(props.onPress),
    },
    icon(props.icon),
  );

export const Badge: WebComponent<BadgeProps> = ({ tone, children }) =>
  tag('span', { class: classes('o-Badge', `tone-${tone ?? 'neutral'}`) }, children);

export const Card: WebComponent<CardProps> = ({ title, description, children }) =>
  tag(
    'section',
    { class: 'o-Card' },
    title ? tag('h4', { class: 'o-Card-title' }, title) : null,
    description ? tag('p', { class: 'o-Card-description' }, description) : null,
    children,
  );

export const List: WebComponent<ListProps> = ({ label, children }) =>
  tag('ul', { class: 'o-List', 'aria-label': label }, children);

export const ListItem: WebComponent<ListItemProps> = (props) => {
  const content = [
    icon(props.icon),
    tag(
      'span',
      { class: 'o-ListItem-body' },
      props.title ? tag('strong', { class: 'o-ListItem-title' }, props.title) : null,
      props.description
        ? tag('span', { class: 'o-ListItem-description' }, props.description)
        : null,
      props.children,
    ),
  ];
  return tag(
    'li',
    { class: classes('o-ListItem', props.current && 'current') },
    props.onPress
      ? tag(
          'button',
          {
            type: 'button',
            class: 'o-ListItem-press',
            'aria-label': props.title,
            'aria-current': props.current ? 'true' : undefined,
            disabled: props.disabled ?? false,
            onClick: press(props.onPress),
          },
          content,
        )
      : content,
  );
};

export const Switch: WebComponent<SwitchProps> = (props) =>
  tag(
    'label',
    { class: 'o-Switch' },
    tag('input', {
      type: 'checkbox',
      role: 'switch',
      'aria-label': props.label,
      checked: props.checked,
      defaultChecked: props.defaultChecked,
      disabled: props.disabled ?? false,
      onChange: (event) => props.onChange?.((event.target as HTMLInputElement).checked),
    }),
    tag('span', null, props.label),
  );

/** A control's label: shown, or kept for screen readers only. */
const fieldLabel = (label: string, hidden: boolean | undefined): WebNode =>
  tag('span', { class: hidden ? 'o-label sr-only' : 'o-label' }, label);

export const Select: WebComponent<SelectProps> = (props) => {
  const [chosen, choose] = useLocal(props.defaultValue ?? '');
  const value = props.value ?? chosen;
  const known = props.options.some((option) => option.value === value);
  return tag(
    'label',
    { class: 'o-Field o-Select' },
    fieldLabel(props.label, props.labelHidden),
    tag(
      'select',
      {
        'aria-label': props.label,
        value: known ? value : '',
        disabled: props.disabled ?? false,
        onChange: (event) => {
          const next = (event.target as HTMLSelectElement).value;
          if (props.value === undefined) choose(next);
          props.onChange?.(next);
        },
      },
      known && props.placeholder === undefined
        ? null
        : tag('option', { value: '', disabled: true }, props.placeholder ?? ''),
      props.options.map((option) =>
        tag(
          'option',
          { key: option.value, value: option.value, disabled: option.disabled ?? false },
          option.label,
        ),
      ),
    ),
  );
};

export const Separator: WebComponent<SeparatorProps> = ({ orientation }) =>
  tag('hr', {
    class: classes('o-Separator', orientation === 'vertical' && 'vertical'),
    'aria-orientation': orientation,
  });

export const EmptyState: WebComponent<EmptyStateProps> = ({
  title,
  description,
  icon: name,
  children,
}) =>
  tag(
    'div',
    { class: 'o-EmptyState' },
    icon(name),
    tag('strong', { class: 'o-EmptyState-title' }, title),
    description ? tag('p', { class: 'o-EmptyState-description' }, description) : null,
    children,
  );

/**
 * As Orca's: an absolute http, https or mailto address opens in a new tab; any other is
 * dropped with Orca's warning, and the link stays, opening nothing unless it has `onPress`.
 */
export const Link: WebComponent<LinkProps> = ({ href, onPress, children }) => {
  const safe = href === undefined ? null : safeHref(href);
  if (href !== undefined && !safe) warn('Link: ignored invalid href');
  if (safe) {
    return tag(
      'a',
      { class: 'o-Link', ...externalLink(safe), onClick: onPress ? press(onPress) : undefined },
      children,
    );
  }
  return onPress
    ? tag(
        'button',
        { type: 'button', role: 'link', class: 'o-Link', onClick: press(onPress) },
        children,
      )
    : tag('span', { role: 'link', class: 'o-Link inert' }, children);
};

export const Code: WebComponent<CodeProps> = ({ block, children }) =>
  block
    ? tag('pre', { class: 'o-Code block' }, tag('code', null, children))
    : tag('code', { class: 'o-Code' }, children);

export const Textarea: WebComponent<TextareaProps> = (props) =>
  tag(
    'label',
    { class: 'o-Field o-Textarea' },
    fieldLabel(props.label, props.labelHidden),
    tag('textarea', {
      'aria-label': props.label,
      'aria-invalid': props.invalid ? 'true' : undefined,
      value: props.value,
      defaultValue: props.defaultValue,
      placeholder: props.placeholder,
      rows: Math.min(Math.max(props.rows ?? 3, 2), 20),
      maxlength: props.maxLength,
      disabled: props.disabled ?? false,
      onInput: (event) => props.onChange?.((event.target as HTMLTextAreaElement).value),
      onKeydown: (event) => {
        const key = event as KeyboardEvent;
        if (key.key === 'Enter' && (key.metaKey || key.ctrlKey) && props.onSubmit) {
          key.preventDefault();
          props.onSubmit((key.target as HTMLTextAreaElement).value);
        }
      },
    }),
  );

/** One line of text: Enter submits it, unless it ends a character an input method composes. */
export const Input: WebComponent<InputProps> = (props) =>
  tag(
    'label',
    { class: 'o-Field o-Input' },
    fieldLabel(props.label, props.labelHidden),
    tag('input', {
      type: props.type ?? 'text',
      'aria-label': props.label,
      'aria-invalid': props.invalid ? 'true' : undefined,
      value: props.value,
      defaultValue: props.defaultValue,
      placeholder: props.placeholder,
      maxlength: props.maxLength,
      disabled: props.disabled ?? false,
      onInput: (event) => props.onChange?.((event.target as HTMLInputElement).value),
      onKeydown: (event) => {
        const key = event as KeyboardEvent;
        if (key.key === 'Enter' && !key.isComposing && props.onSubmit) {
          key.preventDefault();
          props.onSubmit((key.target as HTMLInputElement).value);
        }
      },
    }),
  );

/** Orca draws only `Tab` in `Tabs`; anything else among its children is not drawn. */
export const Tabs: WebComponent<TabsProps> = ({
  label,
  value,
  defaultValue,
  onChange,
  children,
}) => {
  const tabs = elementsOf(children).filter((child) => child.type === Tab);
  const first = tabs.find((each) => !each.props['disabled'])?.props['value'] as string | undefined;
  const [chosen, choose] = useLocal(defaultValue ?? first ?? '');
  const selected = value ?? chosen;
  const shown = tabs.find((each) => each.props['value'] === selected);
  return tag(
    'div',
    { class: 'o-Tabs' },
    tag(
      'div',
      { role: 'tablist', 'aria-label': label, class: 'o-Tabs-list' },
      tabs.map((each) => {
        const tab = each.props as TabProps;
        return tag(
          'button',
          {
            key: tab.value,
            type: 'button',
            role: 'tab',
            class: 'o-Tab',
            'aria-selected': tab.value === selected ? 'true' : 'false',
            disabled: tab.disabled ?? false,
            onClick: () => {
              if (value === undefined) choose(tab.value);
              onChange?.(tab.value);
            },
          },
          icon(tab.icon),
          tag('span', null, tab.label),
        );
      }),
    ),
    tag(
      'div',
      { role: 'tabpanel', class: 'o-Tabs-panel' },
      shown ? (shown as unknown as WebElement) : null,
    ),
  );
};

/** A tab's content; its label and icon are drawn by its `Tabs`. */
export const Tab: WebComponent<TabProps> = ({ children }) => children;

export const Collapsible: WebComponent<CollapsibleProps> = (props) => {
  const [kept, keep] = useLocal(props.defaultOpen ?? false);
  const open = props.open ?? kept;
  return tag(
    'div',
    { class: classes('o-Collapsible', open && 'open') },
    tag(
      'button',
      {
        type: 'button',
        class: 'o-Collapsible-header',
        'aria-expanded': open ? 'true' : 'false',
        'aria-label': props.title,
        disabled: props.disabled ?? false,
        onClick: () => {
          if (props.open === undefined) keep(!open);
          props.onChange?.(!open);
        },
      },
      tag('span', { class: 'o-Collapsible-chevron', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
      tag('span', { class: 'o-Collapsible-title' }, props.title),
      props.description
        ? tag('span', { class: 'o-Collapsible-description' }, props.description)
        : null,
    ),
    open ? tag('div', { class: 'o-Collapsible-content' }, props.children) : null,
  );
};

export const Callout: WebComponent<CalloutProps> = ({ tone, title, icon: name, children }) =>
  tag(
    'div',
    {
      class: classes('o-Callout', `tone-${tone ?? 'neutral'}`),
      role: tone === 'danger' ? 'alert' : 'note',
    },
    icon(name),
    tag(
      'div',
      { class: 'o-Callout-body' },
      title ? tag('strong', { class: 'o-Callout-title' }, title) : null,
      children,
    ),
  );

export const Skeleton: WebComponent<SkeletonProps> = ({ shape, lines, label }) =>
  tag(
    'div',
    {
      class: classes('o-Skeleton', `shape-${shape ?? 'text'}`),
      role: 'status',
      'aria-busy': 'true',
      'aria-label': label,
    },
    Array.from({ length: shape === 'text' || shape === undefined ? (lines ?? 1) : 1 }, (_, index) =>
      tag('span', { key: String(index), class: 'o-Skeleton-line' }),
    ),
  );

/** The lengths Orca takes: whole pixels from 0 to 4096, or a whole percent up to 100. */
const boxLength = (value: unknown): string | null => {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= 4096 ? `${value}px` : null;
  }
  return typeof value === 'string' && /^(100|[1-9]?\d)%$/.test(value) ? value : null;
};

const BOX_LENGTHS = [
  ['width', 'width'],
  ['height', 'height'],
  ['minWidth', 'min-width'],
  ['minHeight', 'min-height'],
  ['maxWidth', 'max-width'],
  ['maxHeight', 'max-height'],
] as const;

/** The columns Orca takes: 1 to 6. */
const boxColumns = (value: unknown): number | null =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 6
    ? (value as number)
    : null;

/** A Box's style, from the props Orca takes; any other value is dropped with a warning. */
const boxStyle = (props: BoxProps): { style: string | undefined; columns: number | null } => {
  const rules: string[] = [];
  for (const [prop, css] of BOX_LENGTHS) {
    if (props[prop] === undefined) continue;
    const value = boxLength(props[prop]);
    if (value === null) warn(`Box: ignored invalid ${prop}`);
    else rules.push(`${css}:${value}`);
  }
  const columns = props.columns === undefined ? null : boxColumns(props.columns);
  if (props.columns !== undefined && columns === null) warn('Box: ignored invalid columns');
  if (columns !== null) rules.push(`grid-template-columns:repeat(${columns},minmax(0,1fr))`);
  return { style: rules.join(';') || undefined, columns };
};

export const Box: WebComponent<BoxProps> = (props) => {
  const { style, columns } = boxStyle(props);
  return tag(
    'div',
    {
      class: classes(
        'o-Box',
        columns !== null ? 'grid' : props.direction === 'row' ? 'row' : 'column',
        `gap-${props.gap ?? 'none'}`,
        props.padding && `pad-${props.padding}`,
        props.paddingX && `padx-${props.paddingX}`,
        props.paddingY && `pady-${props.paddingY}`,
        props.margin && `margin-${props.margin}`,
        props.align && `align-${props.align}`,
        props.justify && `justify-${props.justify}`,
        props.wrap && 'wrap',
        props.grow && 'grow',
        props.shrink === false && 'no-shrink',
        props.scroll && `scroll-${props.scroll}`,
        props.border === true && 'border',
        typeof props.border === 'string' && `border tone-border-${props.border}`,
        props.radius && `radius-${props.radius}`,
        props.background && `bg-${props.background}`,
      ),
      style,
    },
    props.children,
  );
};

export const RelativeTime: WebComponent<RelativeTimeProps> = ({ at, format, tone, muted }) =>
  tag(
    'time',
    {
      class: classes('o-RelativeTime', tone && `tone-${tone}`, muted && 'muted'),
      datetime: new Date(at).toISOString(),
      title: new Date(at).toLocaleString(clock.locale),
    },
    relativeTime(at, clock.now(), format, clock.locale),
  );

const cellText = (cell: TableCell | undefined): WebNode =>
  cell === null || cell === undefined
    ? ''
    : typeof cell === 'object'
      ? RelativeTime({ at: cell.at, format: cell.format })
      : String(cell);

export const Table: WebComponent<TableProps> = (props) => {
  const [kept, keep] = useLocal<readonly string[]>(props.defaultSelected ?? []);
  const selected = props.selected ?? kept;
  const mode = props.selectionMode ?? 'none';
  const select = (key: string) => {
    if (mode === 'none') return;
    const keys =
      mode === 'single'
        ? [key]
        : selected.includes(key)
          ? selected.filter((each) => each !== key)
          : [...selected, key];
    if (props.selected === undefined) keep(keys);
    props.onSelectionChange?.({ keys });
  };
  const [loadedAt, markLoaded] = useLocal(-1);
  return tag(
    'div',
    {
      class: classes('o-Table', `max-${props.maxHeight ?? 'none'}`),
      onScroll: (event) => {
        const box = event.target as HTMLElement;
        if (!props.hasMore || loadedAt === props.rows.length) return;
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 40) {
          markLoaded(props.rows.length);
          props.onLoadMore?.();
        }
      },
    },
    tag(
      'table',
      { 'aria-label': props.label, 'aria-busy': props.loading ? 'true' : undefined },
      tag(
        'thead',
        null,
        tag(
          'tr',
          null,
          props.columns.map((column) =>
            tag(
              'th',
              {
                key: column.key,
                scope: 'col',
                class: classes(
                  column.align && `align-${column.align}`,
                  column.width && `width-${column.width}`,
                  column.minWidth && `min-${column.minWidth}`,
                  column.hideBelow && `hide-below-${column.hideBelow}`,
                ),
                'aria-sort':
                  props.sort?.column === column.key
                    ? props.sort.direction === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : undefined,
                onClick: column.sortable
                  ? () =>
                      props.onSortChange?.({
                        column: column.key,
                        direction:
                          props.sort?.column === column.key && props.sort.direction === 'asc'
                            ? 'desc'
                            : 'asc',
                      })
                  : undefined,
              },
              column.label,
            ),
          ),
        ),
      ),
      tag(
        'tbody',
        null,
        props.rows.map((row) =>
          tag(
            'tr',
            {
              key: row.key,
              tabindex: props.onRowAction || mode !== 'none' ? 0 : undefined,
              'aria-selected': mode === 'none' ? undefined : String(selected.includes(row.key)),
              'aria-disabled': row.disabled ? 'true' : undefined,
              onClick: row.disabled ? undefined : () => select(row.key),
              onDblclick: row.disabled ? undefined : () => props.onRowAction?.({ key: row.key }),
              onKeydown: row.disabled
                ? undefined
                : (event) => {
                    if ((event as KeyboardEvent).key === 'Enter')
                      props.onRowAction?.({ key: row.key });
                  },
            },
            props.columns.map((column) =>
              tag(
                'td',
                {
                  key: column.key,
                  class: classes(
                    column.align && `align-${column.align}`,
                    column.hideBelow && `hide-below-${column.hideBelow}`,
                  ),
                },
                cellText(row.cells[column.key]),
              ),
            ),
          ),
        ),
      ),
    ),
    props.rows.length === 0 && props.emptyText
      ? tag('p', { class: 'o-Table-empty' }, props.emptyText)
      : null,
  );
};

export const Markdown: WebComponent<MarkdownProps> = ({ content }) =>
  tag('div', { class: 'o-Markdown' }, markdown(content));

export const CodeView: WebComponent<CodeViewProps> = (props) =>
  tag(
    'figure',
    {
      class: classes('o-CodeView', `max-${props.maxHeight ?? 'none'}`, props.wrap && 'wrap'),
      'aria-label': props.label,
      'data-language': props.language,
    },
    tag(
      'pre',
      null,
      props.lineNumbers
        ? props.code
            .split('\n')
            .map((line, index) =>
              tag(
                'code',
                { key: String(index), class: 'o-CodeView-line', 'data-line': index + 1 },
                line,
                '\n',
              ),
            )
        : tag('code', null, props.code),
    ),
  );

export const KeyValue: WebComponent<KeyValueProps> = ({ label, items }) =>
  tag(
    'dl',
    { class: 'o-KeyValue', 'aria-label': label },
    items.map((item, index) =>
      tag(
        'div',
        { key: String(index), class: 'o-KeyValue-item' },
        tag('dt', null, item.label),
        tag(
          'dd',
          { class: classes(item.tone && `tone-${item.tone}`) },
          item.code ? tag('code', null, keyValueText(item.value)) : keyValueText(item.value),
        ),
      ),
    ),
  );

/** How a KeyValue's value reads: `null` as a dash. */
export const keyValueText = (value: KeyValueItem['value']): string =>
  value === null ? '—' : String(value);
