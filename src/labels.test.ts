import { describe, expect, it } from 'vitest';
import {
  CONDUCTOR_LABELS,
  isTriageLabel,
  labelNamed,
  NEEDS_TRIAGE,
  TRIAGE_LABELS,
  type TriageLabel,
} from './labels.ts';

describe('the triage labels (jhancarlosmj/conductor#57)', () => {
  it('are the four a person puts, in one closed list', () => {
    const labels: readonly TriageLabel[] = TRIAGE_LABELS;

    expect(labels).toEqual(['spec', 'ready-for-human', 'ready-for-agent', 'needs-info']);
  });

  it('tell a triage label from needs-triage, a state label and any other', () => {
    expect(TRIAGE_LABELS.every(isTriageLabel)).toBe(true);
    expect(isTriageLabel(NEEDS_TRIAGE)).toBe(false);
    expect(isTriageLabel('agent:review')).toBe(false);
    expect(isTriageLabel('bug')).toBe(false);
  });

  it('are each in the project list, with needs-triage', () => {
    for (const name of [...TRIAGE_LABELS, NEEDS_TRIAGE]) {
      expect(labelNamed(name), name).toBeDefined();
    }
    expect(CONDUCTOR_LABELS.map((label) => label.name)).toContain(NEEDS_TRIAGE);
  });
});
