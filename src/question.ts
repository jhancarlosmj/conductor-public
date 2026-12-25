// The agent's question: instead of the completion signal, the agent may
// end an attempt with a business doubt only a person can settle, as structured
// output read from its stdout like the closing report. The Conductor posts it
// on the ticket and moves it to needs-decision. The answer is the comments a
// trusted author wrote after it, excluding the Conductor's own, which share
// the person's login and are told apart by the tracker adapter.
import type { TicketComment } from './ticket.ts';

/** The agent ends its reply with the question inside this tag. */
export const QUESTION_TAG = 'question';

export interface Question {
  /** What the agent asks, in the ticket's language. */
  readonly question: string;
  /** The choices it sees, at least two. */
  readonly options: readonly string[];
  /** The option it would pick, and why. */
  readonly recommendation: string;
}

/** A question no answer has closed yet, as the journal's record holds it. */
export interface OpenQuestion extends Question {
  readonly at: string | null;
  /** The session that asked, which the answer resumes. */
  readonly sessionId: string;
}

export type QuestionCheck =
  | { readonly valid: true; readonly question: Question }
  | { readonly valid: false; readonly problem: string };

const invalid = (problem: string): QuestionCheck => ({ valid: false, problem });

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

const QUESTION_FIELDS = ['options', 'question', 'recommendation'];

/** Check the question the agent gave against its schema. */
export const checkQuestion = (raw: unknown): QuestionCheck => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalid('the question is not a JSON object');
  }
  const value = raw as Record<string, unknown>;
  const extra = Object.keys(value).filter((key) => !QUESTION_FIELDS.includes(key));
  if (extra.length) {
    return invalid(`the question has fields outside the schema: ${extra.join(', ')}`);
  }
  const { question, options, recommendation } = value;
  if (!nonEmpty(question)) return invalid('`question` is empty');
  if (!Array.isArray(options) || options.length < 2 || !options.every(nonEmpty)) {
    return invalid('`options` is not a list of at least two non-empty strings');
  }
  if (!nonEmpty(recommendation)) return invalid('`recommendation` is empty');
  return {
    valid: true,
    question: {
      question: question.trim(),
      options: options.map((option) => option.trim()),
      recommendation: recommendation.trim(),
    },
  };
};

/** The question as the ticket's comment shows it, in Spanish around the agent's words. */
export const describeQuestion = ({ question, options, recommendation }: Question): string =>
  [
    `**Pregunta:** ${question}`,
    '',
    '**Opciones:**',
    ...options.map((option) => `- ${option}`),
    '',
    `**Recomendación:** ${recommendation}`,
  ].join('\n');

/** A comment of the answer, as the journal keeps it. */
export type AnswerComment = Omit<TicketComment, 'fromConductor'>;

/**
 * The comments a person wrote when handing back a ticket with no question
 * open (jhancarlosmj/conductor#31): those of the trusted authors after
 * `since`, when the agent's last run was recorded, so none the agent has not
 * seen is lost. A hand-back whose run failed records no run, and its comments
 * stay for the next one; a comment that only carries the Conductor's mark
 * moves no window. A record older than the stamps falls back to the
 * Conductor's last comment. Empty when there is none.
 */
export const handBackComments = (
  comments: readonly TicketComment[],
  trustedAuthors: readonly string[],
  since: string | null,
): AnswerComment[] => {
  const at = since ?? comments.findLast((comment) => comment.fromConductor)?.createdAt ?? null;
  return answerTo({ at }, comments, trustedAuthors);
};

/**
 * The answer to the open question: the comments of the trusted authors
 * written after it, without the Conductor's own. Empty when there is none.
 */
export const answerTo = (
  open: Pick<OpenQuestion, 'at'>,
  comments: readonly TicketComment[],
  trustedAuthors: readonly string[],
): AnswerComment[] => {
  const since = open.at === null ? -Infinity : Date.parse(open.at);
  return comments
    .filter(
      (comment) =>
        !comment.fromConductor &&
        trustedAuthors.includes(comment.author) &&
        Date.parse(comment.createdAt) > since,
    )
    .map(({ author, body, createdAt }) => ({ author, body, createdAt }));
};
