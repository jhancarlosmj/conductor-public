// The view's atoms on the page (web/atoms.ts) keep what Orca keeps: a persisted atom across
// runs of the page, migrated from an older version as Orca migrates it, and nothing set
// while the panel draws.
import { assert, test } from 'orca/testing';
import { atom, read, set, startAtoms, update, whileDrawing, type AtomStorage } from './atoms.ts';

const memory = (
  entries: Record<string, string> = {},
): AtomStorage & { entries: Record<string, string> } => ({
  entries,
  getItem: (key) => entries[key] ?? null,
  setItem: (key, value) => {
    entries[key] = value;
  },
});

test('a persisted atom keeps its value in the page’s storage, and a new run reads it', () => {
  const columns = atom<Record<string, boolean>>('testColumnsOpen', {}, { persist: 'plugin' });
  const shown = atom('test-shown');
  const storage = memory();
  startAtoms(storage, () => {});
  update(columns, (open) => ({ ...open, 'agent:done': true }));
  set(shown, 'other');
  assert.deepEqual(JSON.parse(storage.entries['conductor.panel.testColumnsOpen'] ?? 'null'), {
    version: 1,
    value: { 'agent:done': true },
  });
  startAtoms(storage, () => {});
  assert.deepEqual(read(columns), { 'agent:done': true });
  assert.equal(read(shown), 'test-shown', 'a memory atom starts over');
});

test('a value an older version stored is migrated', () => {
  const boards = atom<Record<string, number>>(
    'testBoards',
    {},
    {
      persist: 'plugin',
      version: 2,
      migrate: (stored, from) => ({ migrated: from, ...(stored as object) }),
    },
  );
  startAtoms(
    memory({ 'conductor.panel.testBoards': JSON.stringify({ version: 1, value: { a: 1 } }) }),
    () => {},
  );
  assert.deepEqual(read(boards), { migrated: 1, a: 1 });
});

test('a change asks for a draw, and set() while drawing is refused', () => {
  const count = atom(0);
  let draws = 0;
  startAtoms(memory(), () => draws++);
  set(count, 1);
  assert.equal(draws, 1);
  assert.throws(() => whileDrawing(() => set(count, 2)), /while the panel was drawing/);
  assert.equal(read(count), 1);
});
