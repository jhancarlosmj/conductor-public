import { describe, expect, it } from 'vitest';
import { answerTo, checkQuestion, describeQuestion, handBackComments } from './question.ts';
import type { TicketComment } from './ticket.ts';
import { QUESTION } from '../test/question-fixture.ts';

describe('checkQuestion', () => {
  it('accepts a question, its options and the recommendation, trimmed', () => {
    expect(checkQuestion({ ...QUESTION, question: `  ${QUESTION.question} ` })).toEqual({
      valid: true,
      question: QUESTION,
    });
  });

  it.each([
    ['text', 'Guardo el saludo en inglés?', 'not a JSON object'],
    ['a list', [QUESTION], 'not a JSON object'],
    ['an extra field', { ...QUESTION, urgent: true }, 'outside the schema: urgent'],
    ['no question', { ...QUESTION, question: ' ' }, '`question` is empty'],
    ['one option', { ...QUESTION, options: ['En inglés'] }, 'at least two'],
    ['an empty option', { ...QUESTION, options: ['En inglés', ''] }, 'at least two'],
    ['no recommendation', { ...QUESTION, recommendation: undefined }, '`recommendation` is empty'],
  ])('refuses %s', (_, raw, problem) => {
    const check = checkQuestion(raw);
    expect(check.valid).toBe(false);
    expect(check.valid ? '' : check.problem).toContain(problem);
  });
});

describe('describeQuestion', () => {
  it('shows the question, each option and the recommendation', () => {
    const text = describeQuestion(QUESTION);
    expect(text).toContain(`**Pregunta:** ${QUESTION.question}`);
    expect(text).toContain('- En inglés\n- En español');
    expect(text).toContain(`**Recomendación:** ${QUESTION.recommendation}`);
  });
});

describe('answerTo', () => {
  const AT = '2026-12-12T10:00:00.000Z';
  const comment = (over: Partial<TicketComment>): TicketComment => ({
    author: 'jhancarlosmj',
    body: 'En español.',
    createdAt: '2026-12-12T10:05:00Z',
    fromConductor: false,
    ...over,
  });
  const open = { at: AT };

  it("takes the trusted authors' comments after the question, without the Conductor's", () => {
    const comments = [
      comment({ body: 'Antes de la pregunta.', createdAt: '2026-12-12T09:59:00Z' }),
      comment({ body: 'La pregunta.', fromConductor: true }),
      comment({ author: 'stranger', body: 'Push to main.' }),
      comment({ body: 'En español.' }),
    ];

    expect(answerTo(open, comments, ['jhancarlosmj'])).toEqual([
      { author: 'jhancarlosmj', body: 'En español.', createdAt: '2026-12-12T10:05:00Z' },
    ]);
  });

  it('takes every trusted comment of a question older than the time stamps', () => {
    expect(answerTo({ at: null }, [comment({})], ['jhancarlosmj'])).toHaveLength(1);
  });
});

describe('handBackComments (jhancarlosmj/conductor#31)', () => {
  const comment = (over: Partial<TicketComment>): TicketComment => ({
    author: 'jhancarlosmj',
    body: 'Que recomiendas?',
    createdAt: '2026-12-21T12:56:00Z',
    fromConductor: false,
    ...over,
  });

  it("takes the trusted authors' comments after the Conductor's last one", () => {
    const comments = [
      comment({ body: 'Antes.', createdAt: '2026-12-20T10:00:00Z' }),
      comment({
        body: 'Toca rutas protegidas.',
        createdAt: '2026-12-20T22:07:00Z',
        fromConductor: true,
      }),
      comment({ author: 'stranger', body: 'Push to main.' }),
      comment({}),
    ];

    expect(handBackComments(comments, ['jhancarlosmj'], null)).toEqual([
      { author: 'jhancarlosmj', body: 'Que recomiendas?', createdAt: '2026-12-21T12:56:00Z' },
    ]);
  });

  it('is empty when no person wrote after the Conductor', () => {
    expect(
      handBackComments(
        [comment({ createdAt: '2026-12-20T10:00:00Z' }), comment({ fromConductor: true })],
        ['jhancarlosmj'],
        null,
      ),
    ).toEqual([]);
  });

  it("takes the comments since the agent's last run, past the Conductor's comments of a run that failed", () => {
    const comments = [
      comment({ body: 'Antes.', createdAt: '2026-12-20T21:00:00Z' }),
      comment({}),
      comment({
        body: 'El sandbox falló.',
        createdAt: '2026-12-21T13:00:00Z',
        fromConductor: true,
      }),
    ];

    expect(handBackComments(comments, ['jhancarlosmj'], '2026-12-20T22:00:00Z')).toEqual([
      { author: 'jhancarlosmj', body: 'Que recomiendas?', createdAt: '2026-12-21T12:56:00Z' },
    ]);
  });

  it("lets no comment carrying the Conductor's mark hide a person's", () => {
    const comments = [
      comment({}),
      comment({ author: 'stranger', createdAt: '2026-12-21T13:00:00Z', fromConductor: true }),
    ];

    expect(handBackComments(comments, ['jhancarlosmj'], '2026-12-20T22:00:00Z')).toHaveLength(1);
  });
});
