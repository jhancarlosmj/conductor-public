// Sections a person opens or folds, such as the board's columns and a ticket's conversation
// (jhancarlosmj/conductor#44). Each keeps what the person chose apart from its default, so a
// refresh or a new state that would change the default never undoes the person's choice.
import { read, update, type Atom } from 'orca';

/** What the person chose for each section, by its key. A missing key follows the default. */
export type Folds<K extends PropertyKey> = Atom<Partial<Record<K, boolean>>>;

/** Whether the section shows open: as the person left it, or as it opens by default. */
export const isOpen = <K extends PropertyKey>(
  folds: Folds<K>,
  key: K,
  byDefault: boolean,
): boolean => read(folds)[key] ?? byDefault;

/** Keeps the person's choice for the section. */
export const choose = <K extends PropertyKey>(folds: Folds<K>, key: K, open: boolean): void =>
  update(folds, (previous) => ({ ...previous, [key]: open }));
