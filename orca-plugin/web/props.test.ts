// The components the web page brings stand for Orca's (ADR 0022): each one the panel's view
// imports from `orca` exists in web/orca.ts, and takes the same props as Orca's. The props
// part is checked by `tsc --project orca-plugin`: a prop Orca adds, drops or changes makes
// one of the `true` below a type error.
import { readdirSync, readFileSync } from 'node:fs';
import { assert, test } from 'orca/testing';
import type * as Orca from 'orca';
import type * as Web from './orca.ts';

/**
 * Whether `A` and `B` are the same type: the same props, each optional or not, of the same
 * types. Mutual assignability would let one side have an optional prop the other lacks.
 */
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type PropsOf<C> = C extends (props: infer P) => unknown ? P : never;

/** The components the panel's view draws with. */
type ViewComponent =
  | 'Badge'
  | 'Box'
  | 'Button'
  | 'Callout'
  | 'Card'
  | 'Code'
  | 'CodeView'
  | 'Collapsible'
  | 'EmptyState'
  | 'Heading'
  | 'IconButton'
  | 'Input'
  | 'KeyValue'
  | 'Link'
  | 'List'
  | 'ListItem'
  | 'Markdown'
  | 'RelativeTime'
  | 'Row'
  | 'Select'
  | 'Separator'
  | 'Skeleton'
  | 'Stack'
  | 'Switch'
  | 'Tab'
  | 'Table'
  | 'Tabs'
  | 'Text'
  | 'Textarea';

const sameProps: {
  [C in ViewComponent]: Same<PropsOf<(typeof Orca)[C]>, PropsOf<(typeof Web)[C]>>;
} = {
  Badge: true,
  Box: true,
  Button: true,
  Callout: true,
  Card: true,
  Code: true,
  CodeView: true,
  Collapsible: true,
  EmptyState: true,
  Heading: true,
  IconButton: true,
  Input: true,
  KeyValue: true,
  Link: true,
  List: true,
  ListItem: true,
  Markdown: true,
  RelativeTime: true,
  Row: true,
  Select: true,
  Separator: true,
  Skeleton: true,
  Stack: true,
  Switch: true,
  Tab: true,
  Table: true,
  Tabs: true,
  Text: true,
  Textarea: true,
};

/** The atoms the view keeps its state in, with the same signatures as Orca's. */
const sameAtoms: {
  read: Same<typeof Orca.read, typeof Web.read>;
  set: Same<typeof Orca.set, typeof Web.set>;
  update: Same<typeof Orca.update, typeof Web.update>;
  derived: Same<typeof Orca.derived, typeof Web.derived>;
  atom: Same<typeof Orca.atom, typeof Web.atom>;
  atomType: Same<Orca.Atom<number>, Web.Atom<number>>;
  panelContext: Same<Orca.PanelContext, Web.PanelContext>;
} = {
  read: true,
  set: true,
  update: true,
  derived: true,
  atom: true,
  atomType: true,
  panelContext: true,
};

/** The names a module imports from `orca`, types included. */
const importedFromOrca = (source: string): string[] =>
  [...source.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'orca'/g)].flatMap((match) =>
    (match[1] ?? '')
      .split(',')
      .map((name) => name.trim().replace(/^type\s+/, ''))
      .filter(Boolean),
  );

test('every name the view imports from orca has a web counterpart', async () => {
  const dir = new URL('../src/', import.meta.url);
  const views = readdirSync(dir).filter(
    (file) => /\.tsx?$/.test(file) && !file.includes('.test.') && !file.endsWith('.check.ts'),
  );
  const names = new Set(
    views.flatMap((file) => importedFromOrca(readFileSync(new URL(file, dir), 'utf8'))),
  );
  assert.ok(names.has('Stack') && names.has('read'), 'the view imports from orca');
  const web: Record<string, unknown> = await import('./orca.ts');
  const types = readFileSync(new URL('./orca.ts', import.meta.url), 'utf8');
  const missing = [...names].filter(
    (name) => !(name in web) && !new RegExp(`export type \\{[^}]*\\b${name}\\b`).test(types),
  );
  assert.deepEqual(missing, []);
  assert.deepEqual(
    [...Object.values(sameProps), ...Object.values(sameAtoms)].every((same: boolean) => same),
    true,
  );
});
