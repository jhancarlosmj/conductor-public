import { describe, expect, it } from 'vitest';
import { readTagged } from './agent-output.ts';

describe('readTagged', () => {
  it('reads the last block of any tag, apart from the report', () => {
    const stdout =
      '<closing-report>{"proofs": []}</closing-report>\n<question>{"question": "¿A?"}</question>';
    expect(readTagged(stdout, 'question')).toEqual({ question: '¿A?' });
    expect(readTagged(stdout, 'closing-report')).toEqual({ proofs: [] });
    expect(readTagged('no question', 'question')).toBeUndefined();
  });
});
