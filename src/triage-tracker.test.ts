import { describe, expect, it } from 'vitest';
import { isUntriaged } from './triage-tracker.ts';

describe('isUntriaged (jhancarlosmj/conductor#57)', () => {
  it("counts the project's ready label as a triage label, and the default one only when it is the project's", () => {
    expect(isUntriaged(['listo'], 'listo')).toBe(false);
    expect(isUntriaged(['ready-for-agent'], 'listo')).toBe(true);
    expect(isUntriaged(['ready-for-agent'], 'ready-for-agent')).toBe(false);
  });

  it('counts an issue with a triage label, needs-triage or a state label as triaged, and any other label as none', () => {
    for (const label of ['spec', 'ready-for-human', 'needs-info', 'needs-triage', 'agent:review']) {
      expect(isUntriaged([label], 'listo'), label).toBe(false);
    }
    expect(isUntriaged(['bug', 'enhancement'], 'listo')).toBe(true);
    expect(isUntriaged([], 'listo')).toBe(true);
  });

  it('reads every label it counts whatever its case, as GitHub does (jhancarlosmj/conductor#65)', () => {
    for (const label of [
      'Listo',
      'SPEC',
      'Ready-For-Human',
      'Needs-Info',
      'Needs-Triage',
      'Agent:Review',
    ]) {
      expect(isUntriaged([label], 'listo'), label).toBe(false);
    }
    expect(isUntriaged(['Ready-For-Agent'], 'ready-for-agent')).toBe(false);
  });
});
