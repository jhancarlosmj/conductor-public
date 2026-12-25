// Sections a person opens or folds keep the person's choice apart from their default
// (jhancarlosmj/conductor#44).
import { atom, read } from 'orca';
import { assert, test } from 'orca/testing';
import { choose, isOpen } from './fold.ts';

test('a section follows its default until the person chooses, then keeps the choice (jhancarlosmj/conductor#44)', () => {
  const folds = atom<Partial<Record<string, boolean>>>({});
  assert.equal(isOpen(folds, 'a', true), true);
  assert.equal(isOpen(folds, 'a', false), false);
  choose(folds, 'a', false);
  assert.equal(isOpen(folds, 'a', true), false);
  choose(folds, 'b', true);
  assert.equal(isOpen(folds, 'b', false), true);
  assert.deepEqual(read(folds), { a: false, b: true });
});
