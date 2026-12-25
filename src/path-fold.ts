// How the Conductor compares a path a commit holds with a name it guards: by
// components, each folded at least as far as the file system folds names, so
// that no spelling the file system opens as a guarded name slips past a check
// (second adversarial review of jhancarlosmj/conductor#8). APFS, as macOS
// formats it, ignores case with full Unicode case folding, so `.ſandcastle`
// (U+017F) and `.sandcaﬆle` (U+FB06) open `.sandcastle`, and ignores
// normalization. The fold goes further, on purpose: compatibility forms, such
// as full-width letters, and the code points Unicode says to ignore, such as
// a zero-width space, are folded too, since another file system or a later
// macOS may treat them as the plain name. A name that folds to a guarded one
// is held for a person, never let through.

/** The code points Unicode marks as ignorable by default: zero-width spaces and joiners, soft hyphens, marks. */
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/**
 * `name` folded: compatibility-normalized (NFKC), case-folded fully, which
 * upper-casing then lower-casing gives (`ß` to `ss`, `ſ` and `K` to plain
 * letters), with each ignorable code point taken out, until nothing changes.
 */
export const foldName = (name: string): string => {
  let now = name;
  for (;;) {
    const next = now
      .normalize('NFKC')
      .toUpperCase()
      .toLowerCase()
      .normalize('NFKC')
      .replace(IGNORABLE, '');
    if (next === now) return next;
    now = next;
  }
};

/** `path` with each of its `/`-separated components folded by foldName. */
export const foldPath = (path: string): string => path.split('/').map(foldName).join('/');
