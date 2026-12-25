import { describe, expect, it } from 'vitest';
import {
  acceptanceCriteria,
  answeredRequest,
  checkReport,
  closingRequest,
  readReport,
  sameCriteria,
  tickCriteria,
} from './closing-report.ts';

const BODY = `## Qué construir

- [ ] Not a criterion: a step in the description.

## Criterios de aceptación

- [ ] Un ticket fusionado se cierra.
- [x] Ya marcado.
* [ ]  Con asterisco.

## Bloqueado por

- [ ] #4
`;

describe('acceptanceCriteria', () => {
  it('takes the checkboxes under the acceptance-criteria heading only', () => {
    expect(acceptanceCriteria(BODY)).toEqual([
      'Un ticket fusionado se cierra.',
      'Ya marcado.',
      'Con asterisco.',
    ]);
  });

  it('takes every checkbox when there is no such heading', () => {
    expect(acceptanceCriteria('- [ ] a\ntext\n- [x] b')).toEqual(['a', 'b']);
  });

  it('finds none in a body without checkboxes', () => {
    expect(acceptanceCriteria('Escribe HELLO.md.')).toEqual([]);
  });
});

describe('tickCriteria', () => {
  it('ticks the acceptance criteria and leaves every other line as it was', () => {
    const ticked = tickCriteria(BODY);
    expect(ticked).toContain('- [x] Un ticket fusionado se cierra.');
    expect(ticked).toContain('* [x]  Con asterisco.');
    expect(ticked).toContain('- [ ] Not a criterion');
    expect(ticked).toContain('- [ ] #4');
    expect(ticked.split('\n')).toHaveLength(BODY.split('\n').length);
  });
});

describe('closingRequest', () => {
  it('holds the criteria and names the wiki paths when the project has a wiki', () => {
    const wiki = { clonePath: '/w', branch: 'main', paths: ['demo/**'], commitScope: 'demo' };
    const criteria = acceptanceCriteria(BODY);
    expect(closingRequest(BODY, wiki)).toEqual({ criteria, wikiPaths: ['demo/**'] });
    expect(closingRequest(BODY, undefined)).toEqual({ criteria });
  });
});

describe('sameCriteria', () => {
  const request = closingRequest(BODY, undefined);

  it('holds for the same criteria, ticked or not', () => {
    expect(sameCriteria(request, tickCriteria(BODY))).toBe(true);
  });

  it.each([
    ['reworded', BODY.replace('se cierra', 'se cierra solo')],
    ['added', BODY.replace('* [ ]  Con asterisco.', '* [ ]  Con asterisco.\n- [ ] Otro.')],
    [
      'reordered',
      BODY.replace(
        '- [x] Ya marcado.\n* [ ]  Con asterisco.',
        '* [ ]  Con asterisco.\n- [x] Ya marcado.',
      ),
    ],
  ])('fails when a criterion was %s', (_, body) => {
    expect(sameCriteria(request, body)).toBe(false);
  });
});

describe('answeredRequest', () => {
  const request = closingRequest(BODY, undefined);

  it('is the recorded request while the criteria stay', () => {
    expect(answeredRequest(request, tickCriteria(BODY), undefined)).toBe(request);
  });

  it('is null once the criteria changed', () => {
    expect(answeredRequest(request, BODY.replace('se cierra', 'se borra'), undefined)).toBeNull();
  });

  it('is made from the body for an attempt that recorded none', () => {
    expect(answeredRequest(undefined, BODY, undefined)).toEqual(request);
  });
});

describe('checkReport', () => {
  const expected = { criteria: ['Uno.', 'Dos.'], wikiPaths: ['demo/**'] };

  it('accepts proofs for every criterion and a wiki patch', () => {
    const check = checkReport(
      { proofs: [' a.test.ts ', 'b'], wiki: { patch: 'diff', subject: 'record X' } },
      expected,
    );
    expect(check).toEqual({
      valid: true,
      report: { proofs: ['a.test.ts', 'b'], wiki: { patch: 'diff\n', subject: 'record X' } },
    });
  });

  it('accepts a reason why the wiki needs nothing', () => {
    expect(
      checkReport({ proofs: ['a', 'b'], wiki: { unchanged: 'nada cambia' } }, expected),
    ).toEqual({ valid: true, report: { proofs: ['a', 'b'], wiki: { unchanged: 'nada cambia' } } });
  });

  it('asks nothing about the wiki of a project without one', () => {
    expect(checkReport({ proofs: [] }, { criteria: [] })).toEqual({
      valid: true,
      report: { proofs: [] },
    });
    expect(checkReport({ proofs: [], wiki: { unchanged: 'x' } }, { criteria: [] })).toMatchObject({
      valid: false,
      problem: expect.stringContaining('outside the schema: wiki'),
    });
  });

  it.each([
    ['missing', undefined, 'no closing report'],
    ['as text', 'done', 'no closing report'],
    ['with too few proofs', { proofs: ['a'], wiki: { unchanged: 'x' } }, '1 proof(s) for 2'],
    ['with an empty proof', { proofs: ['a', ' '], wiki: { unchanged: 'x' } }, 'non-empty'],
    ['without the wiki', { proofs: ['a', 'b'] }, 'nothing about the wiki'],
    ['with an empty reason', { proofs: ['a', 'b'], wiki: { unchanged: '' } }, 'no reason'],
    ['with a patch and no subject', { proofs: ['a', 'b'], wiki: { patch: 'd' } }, 'either'],
    [
      'with both a patch and a reason',
      { proofs: ['a', 'b'], wiki: { patch: 'd', subject: 's', unchanged: 'x' } },
      'either',
    ],
    [
      'with a two-line subject',
      { proofs: ['a', 'b'], wiki: { patch: 'd', subject: 's\nCo-Authored-By: x' } },
      'one-line',
    ],
    [
      'with a field outside the schema',
      { proofs: ['a', 'b'], wiki: { unchanged: 'x' }, merge: true },
      'outside the schema: merge',
    ],
  ])('rejects a report %s', (_, raw, problem) => {
    const check = checkReport(raw, expected);
    expect(check.valid).toBe(false);
    if (!check.valid) expect(check.problem).toContain(problem);
  });
});

describe('readReport', () => {
  it('reads the last report in the output, fenced or not', () => {
    const stdout = [
      '<closing-report>{"proofs": ["old"]}</closing-report>',
      'More work.',
      '<closing-report>\n```json\n{"proofs": ["new"]}\n```\n</closing-report>',
      '<promise>COMPLETE</promise>',
    ].join('\n');
    expect(readReport(stdout)).toEqual({ proofs: ['new'] });
  });

  it('returns text that is not JSON as text, and nothing when there is no report', () => {
    expect(readReport('<closing-report>all good</closing-report>')).toBe('all good');
    expect(readReport('no report')).toBeUndefined();
    expect(readReport('<closing-report>unterminated')).toBeUndefined();
  });
});
