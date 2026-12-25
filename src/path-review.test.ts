import { describe, expect, it } from 'vitest';
import { checkPathReport, pathReportSchema } from './path-review.ts';

const subject = { ticket: 5, sha: 'a'.repeat(40), reviewer: 'database' };
const report = { ticket: 5, commit: subject.sha, reviewer: 'database', defects: [] };

describe('checkPathReport', () => {
  it('passes a report with no defects', () => {
    expect(checkPathReport(report, subject)).toEqual({ valid: true, value: report });
  });

  it('passes a report with defects, which it keeps as they are', () => {
    const defects = ['La migración no tiene vuelta atrás.', 'Falta el índice.'];
    expect(checkPathReport({ ...report, defects }, subject)).toEqual({
      valid: true,
      value: { ...report, defects },
    });
  });

  it.each([
    ['no object', undefined, 'the reviewer returned no report object'],
    ['plain text', 'no defects', 'the reviewer returned no report object'],
    ['a list', [], 'the reviewer returned no report object'],
    [
      'a field outside the schema',
      { ...report, verdict: 'GO' },
      'the report has fields outside the schema: verdict',
    ],
    ['a ticket that is not an integer', { ...report, ticket: '5' }, '`ticket` is not an integer'],
    ['a commit that is not a string', { ...report, commit: 1 }, '`commit` is not a string'],
    ['no reviewer', { ...report, reviewer: undefined }, '`reviewer` is not a string'],
    [
      'defects that are not a list',
      { ...report, defects: 'none' },
      '`defects` is not a list of strings',
    ],
    ['an empty defect', { ...report, defects: [' '] }, '`defects` is not a list of strings'],
    ['another ticket', { ...report, ticket: 6 }, 'the report is about ticket #6, not #5'],
    [
      'another commit',
      { ...report, commit: 'f'.repeat(40) },
      `the report is about commit ${'f'.repeat(40)}, not ${subject.sha}`,
    ],
    [
      'another reviewer',
      { ...report, reviewer: 'ui' },
      'the report is by reviewer ui, not database',
    ],
  ])('refuses %s', (_, raw, problem) => {
    expect(checkPathReport(raw, subject)).toEqual({ valid: false, problem });
  });
});

describe('pathReportSchema', () => {
  it('validates as checkPathReport does, in the Standard Schema form', () => {
    const { validate } = pathReportSchema(subject)['~standard'];
    expect(validate(report)).toEqual({ value: report });
    expect(validate({ ...report, ticket: 6 })).toEqual({
      issues: [{ message: 'the report is about ticket #6, not #5' }],
    });
  });
});
