import { describe, expect, it } from 'vitest';
import { outputSchema, readOutput } from './reviewer-output.ts';

const subject = { ticket: 5, sha: 'a'.repeat(40) };
const keys = ['ticket', 'commit', 'note'];

describe('readOutput', () => {
  it('passes an object with exactly its keys about the subject', () => {
    const raw = { ticket: 5, commit: subject.sha, note: 'x' };
    expect(readOutput(raw, keys, subject, 'note')).toEqual({ valid: true, value: raw });
  });

  it.each([
    ['no object', null, 'the reviewer returned no verdict object'],
    [
      'an extra field',
      { ticket: 5, commit: subject.sha, x: 1 },
      'the verdict has fields outside the schema: x',
    ],
    [
      'another ticket',
      { ticket: 6, commit: subject.sha },
      'the verdict is about ticket #6, not #5',
    ],
  ])('names the output it reads in the problem with %s', (_, raw, problem) => {
    expect(readOutput(raw, keys, subject, 'verdict')).toEqual({ valid: false, problem });
  });
});

describe('outputSchema', () => {
  it('turns a check into a Standard Schema', () => {
    const { validate } = outputSchema((raw) =>
      raw === 1 ? { valid: true, value: 1 } : { valid: false, problem: 'not one' },
    )['~standard'];
    expect(validate(1)).toEqual({ value: 1 });
    expect(validate(2)).toEqual({ issues: [{ message: 'not one' }] });
  });
});
