import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { foldName, foldPath } from './path-fold.ts';

/** Names that differ from `.sandcastle` or `kit` in a way some file system may not tell apart. */
const VARIANTS: readonly [string, string, string][] = [
  ['upper case', '.sandcastle', '.SANDCASTLE'],
  ['the long s, U+017F', '.sandcastle', '.ſandcastle'],
  ['the st ligature, U+FB06', '.sandcastle', '.sandcaﬆle'],
  ['the long s t ligature, U+FB05', '.sandcastle', '.sandcaﬅle'],
  ['the Kelvin sign, U+212A', 'kit', 'Kit'],
  ['a zero-width space', '.sandcastle', '.sand​castle'],
  ['a zero-width joiner', '.sandcastle', '.sand‍castle'],
  ['a soft hyphen', '.sandcastle', '.sand­castle'],
  ['a byte order mark', '.sandcastle', '﻿.sandcastle'],
  ['a full-width letter', '.sandcastle', '.ｓandcastle'],
  ['a decomposed accent', 'café', 'café'],
];

describe('foldName (second adversarial review of #8)', () => {
  it.each(VARIANTS)('folds %s to the plain name', (_, plain, variant) => {
    expect(foldName(variant)).toBe(foldName(plain));
  });

  it('keeps names apart that differ in more than that', () => {
    expect(foldName('.sandcastle')).not.toBe(foldName('.sandcastles'));
    expect(foldName('.sandcastle')).not.toBe(foldName('sandcastle'));
  });

  it('folds each component of a path, and keeps its slashes', () => {
    expect(foldPath('.ſandcastle/Worktrees/x')).toBe('.sandcastle/worktrees/x');
  });
});

// The file system the Conductor runs on: every name it opens as another, the
// fold must give the same as that other's, or a check by name misses it.
describe.runIf(process.platform === 'darwin')('foldName against APFS', () => {
  it.each(VARIANTS)(
    'gives one name for %s whenever APFS opens it as the plain one',
    async (_, plain, variant) => {
      const root = mkdtempSync(join(tmpdir(), 'fold-'));
      mkdirSync(join(root, plain));
      writeFileSync(join(root, plain, 'x'), 'plain');
      const same = existsSync(join(root, variant, 'x'))
        ? (await readFile(join(root, variant, 'x'), 'utf8')) === 'plain'
        : false;
      if (same) expect(foldName(variant)).toBe(foldName(plain));
    },
  );

  it.each(['.ſandcastle', '.sandcaﬆle', '.sandcaﬅle', '.SANDCASTLE'])(
    'opens %j as .sandcastle, as the review found',
    async (variant) => {
      const root = mkdtempSync(join(tmpdir(), 'fold-'));
      mkdirSync(join(root, '.sandcastle'));
      writeFileSync(join(root, '.sandcastle', 'x'), 'plain');
      expect(await readFile(join(root, variant, 'x'), 'utf8')).toBe('plain');
    },
  );
});
