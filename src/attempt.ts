// One attempt of the agent on a ticket, from agent:queued until the
// ticket is in agent:review or needs-decision. A launch starts a new session on
// the ticket's branch, from origin/<base> the first time and where its clone
// kept it after that; a resume continues the agent's own session
// on its branch, told the reasons of a failure or a person's answer to its
// question. Either way the journal records the attempt with the closing report
// it gave and the closing request it was given, and the ticket's comments list
// the new commits and the session. After a rebase the sandbox returns as new
// the commits the new base brought too, so the comment lists only those the
// base lacks. An attempt reaches agent:review only while the branch
// holds a commit of the agent, old or new. An attempt that ends
// with a question records it after the attempt and posts it with the move to
// needs-decision. Counting failures is the verdict step's business, not
// the attempt's.
import type { AgentOutcome } from './agent-runner.ts';
import { closingRequest, type ClosingRequest } from './closing-report.ts';
import type { TickDeps } from './deps.ts';
import type { TicketRecord } from './journal.ts';
import {
  codeBlock,
  describeError,
  hideHome,
  runFailure,
  sessionLine,
  shortSha,
  type TicketMoves,
  type TickResult,
} from './moves.ts';
import {
  buildAnswerPrompt,
  buildHandBackPrompt,
  buildPrompt,
  buildResumePrompt,
  runLimits,
  type RunLimits,
} from './prompt.ts';
import {
  checkQuestion,
  describeQuestion,
  type AnswerComment,
  type OpenQuestion,
} from './question.ts';
import type { Repository } from './repository.ts';
import { branchName, type Ticket } from './ticket.ts';

/**
 * How much of the agent's final message a comment quotes: enough for an
 * answer or an explanation, far below the tracker's limit.
 */
export const MAX_AGENT_MESSAGE_CHARS = 4_000;

/**
 * What the agent said at the end of its session, for a comment that would
 * otherwise lose it (jhancarlosmj/conductor#31): fenced, so nothing in it
 * renders as the Conductor's own text or mentions anyone, with the host's
 * home as `~`, cut to MAX_AGENT_MESSAGE_CHARS. Nothing when it said nothing.
 */
const agentSaid = (outcome: Pick<AgentOutcome, 'finalMessage'>): string => {
  const said = outcome.finalMessage?.trim();
  if (!said) return '';
  // The home is hidden before the cut, so the cut never leaves part of it.
  const hidden = hideHome(said);
  const cut = hidden.length > MAX_AGENT_MESSAGE_CHARS;
  const text = cut ? hidden.slice(0, MAX_AGENT_MESSAGE_CHARS) : hidden;
  return `\n\nLo que dijo el agente al terminar${cut ? `, cortado a ${MAX_AGENT_MESSAGE_CHARS} caracteres` : ''}:\n\n${codeBlock(text)}`;
};

/** What the resumed agent is told: the first line of its prompt, and the problems. */
export interface ResumeReasons {
  /** English, the first line of the prompt that resumes the agent. */
  readonly summary: string;
  readonly reasons: readonly string[];
}

/** A record the agent can be resumed from after a failure: its session, and the commit it ended on. */
export type ResumableRecord = TicketRecord & {
  readonly sessionId: string;
  readonly sha: string;
};

/** Whether the agent can be resumed from `record` after a failure: it has a session and a commit. */
export const resumable = (record: TicketRecord): record is ResumableRecord =>
  !!record.sessionId && !!record.sha;

/**
 * A record whose agent asked a question no answer has closed. The question
 * holds the session that asked; a question on the launch comes without a
 * commit, so none is required.
 */
export type AskingRecord = TicketRecord & { readonly question: OpenQuestion };

export const asking = (record: TicketRecord): record is AskingRecord => !!record.question;

/**
 * One attempt to run: a launch, a resume of the record's session with the
 * reasons of a failure, or a resume of the session that asked with the answer.
 */
export type AttemptRequest = {
  /** The ticket as read in full by this tick. */
  readonly ticket: Ticket;
  /** The ticket's moves, from the state the caller read. */
  readonly moves: TicketMoves;
  /** The comment of the move to agent:queued: why the ticket goes to the agent. */
  readonly queueReason: string;
} & (
  | { readonly kind: 'launch' }
  | { readonly kind: 'resume'; readonly record: ResumableRecord; readonly reasons: ResumeReasons }
  | {
      readonly kind: 'answer';
      readonly record: AskingRecord;
      /** The comments that answer the record's open question. */
      readonly answer: readonly AnswerComment[];
    }
  | {
      /**
       * A person handed the ticket back from needs-decision with the
       * agent's commit on its branch and no question open: their comments
       * since resume its session, as an answer (jhancarlosmj/conductor#31).
       */
      readonly kind: 'hand-back';
      readonly record: ResumableRecord;
      readonly answer: readonly AnswerComment[];
    }
);

/**
 * The session a resume continues, and what the agent is told: the reasons of
 * a failure, or the answer to the question it asked.
 */
const resumeOf = (
  request: Exclude<AttemptRequest, { kind: 'launch' }>,
  limits: RunLimits,
  closing: ClosingRequest,
): { readonly sessionId: string; readonly prompt: string } =>
  request.kind === 'answer'
    ? {
        sessionId: request.record.question.sessionId,
        prompt: buildAnswerPrompt(request.answer, limits, closing),
      }
    : request.kind === 'hand-back'
      ? {
          sessionId: request.record.sessionId,
          prompt: buildHandBackPrompt(request.answer, limits, closing),
        }
      : {
          sessionId: request.record.sessionId,
          prompt: buildResumePrompt(request.reasons, limits, closing),
        };

/**
 * The commits of `commits` that origin/<base> lacks: the agent's own, in
 * their order. The last is first taken from the ticket's own clone into the
 * trusted clone, every object checked against its hash (ADR 0006), which
 * throws for one that does not come intact.
 */
const commitsOffBase = async (
  repository: Repository,
  ticket: number,
  commits: readonly string[],
) => {
  const tip = commits.at(-1);
  if (!tip) return [];
  await repository.receive(ticket, tip);
  const base = await repository.fetchBase();
  const lacked = new Set((await repository.commits(base, tip)).map((commit) => commit.sha));
  return commits.filter((sha) => lacked.has(sha));
};

/**
 * The tip of the branch the ticket's clone kept, when it holds a commit off
 * the base: a branch a first launch left at the base holds no earlier work,
 * and no comment may say it does (jhancarlosmj/conductor#31). Null when there
 * is no such branch, or it is the base's.
 */
const keptWork = async (repository: Repository, ticket: number, branch: string) => {
  const tip = await repository.branchTip(ticket, branch);
  if (!tip) return null;
  try {
    return (await commitsOffBase(repository, ticket, [tip])).length ? tip : null;
  } catch {
    // Unreadable now: say the branch is kept rather than claim the base.
    return tip;
  }
};

/** Run one attempt and leave the ticket in agent:review or needs-decision. */
export const attempt = async (deps: TickDeps, request: AttemptRequest): Promise<TickResult> => {
  const { config, runner, journal } = deps;
  const { ticket, moves } = request;
  const limits = runLimits(config);
  const closing = closingRequest(ticket.body, config.wiki);
  // A launch after the first one goes on in the branch the journal names, the
  // one its kept clone has, whatever a first launch would name it today.
  const branch =
    request.kind === 'launch'
      ? ((await journal.read(ticket.number))?.branch ?? branchName(config, ticket))
      : request.record.branch;

  const resume = request.kind === 'launch' ? null : resumeOf(request, limits, closing);
  // The ticket's clone stays until it closes (ADR 0006), so a launch after
  // the first one runs on the branch as the agent left it, not on the base:
  // the comments say so (jhancarlosmj/conductor#31).
  const kept = resume ? null : await keptWork(deps.repository, ticket.number, branch);
  await moves.to('agent:queued', request.queueReason);
  await moves.to(
    'agent:running',
    resume
      ? `Reanudo la sesión \`${resume.sessionId}\` en la rama \`${branch}\`.`
      : kept
        ? `Lanzo una sesión nueva del agente en la rama \`${branch}\`, que su clon conserva en \`${shortSha(kept)}\` de un intento anterior, no en \`origin/${config.baseBranch}\`.`
        : `Lanzo el agente en la rama \`${branch}\`, desde \`origin/${config.baseBranch}\`.`,
  );

  let outcome: AgentOutcome;
  try {
    outcome = resume
      ? await runner.resume({ ticket: ticket.number, branch, ...resume })
      : await runner.run({
          ticket: ticket.number,
          branch,
          prompt: buildPrompt(ticket, config.trustedAuthors, limits, closing),
        });
  } catch (error) {
    return moves.to('needs-decision', runFailure('El agente', error));
  }

  // The resume it started has run: the answer closes the question.
  if (request.kind === 'answer') {
    await journal.record(ticket.number, { type: 'answer', comments: request.answer });
  }
  if (request.kind === 'hand-back') {
    await journal.record(ticket.number, { type: 'hand-back', comments: request.answer });
  }
  // A person wrote to the agent: what it said back reaches the ticket whatever it did.
  const toAPerson = request.kind === 'answer' || request.kind === 'hand-back';
  const session = sessionLine(outcome);
  const sha = outcome.commits.at(-1);
  const record = await journal.record(ticket.number, {
    type: 'attempt',
    kind: request.kind === 'launch' ? 'launch' : 'resume',
    branch,
    ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
    ...(sha ? { sha } : {}),
    completed: outcome.completed,
    ...(outcome.report === undefined ? {} : { report: outcome.report }),
    closingRequest: closing,
  });

  // A question counts even when the completion signal comes with it.
  if (outcome.question !== undefined) {
    const check = checkQuestion(outcome.question);
    if (!check.valid) {
      return moves.to(
        'needs-decision',
        `El agente terminó con una pregunta fuera de su esquema (${check.problem}), así que cuenta como sin la señal de completado.${session}`,
      );
    }
    const asked = `El agente tiene una pregunta:\n\n${describeQuestion(check.question)}`;
    // Without its session the answer could resume nothing, so no question stays open.
    if (!record.sessionId) {
      return moves.to(
        'needs-decision',
        `${asked}\n\nEl diario no tiene la sesión del agente, así que no podré reanudarla con tu respuesta: contesta en el ticket y quita la etiqueta para lanzarlo de nuevo.`,
      );
    }
    await journal.record(ticket.number, { type: 'question', ...check.question });
    const resumesFrom = record.sha
      ? `\n\nLa rama \`${branch}\` queda en \`${shortSha(record.sha)}\`; la reanudación sigue desde ahí.`
      : '';
    return moves.to(
      'needs-decision',
      `${asked}${resumesFrom}\n\nContesta en un comentario y quita la etiqueta \`needs-decision\`: reanudo su sesión con tu respuesta.${session}`,
    );
  }

  if (!outcome.completed) {
    return moves.to(
      'needs-decision',
      outcome.turnLimit
        ? `El agente llegó a su límite de turnos (\`maxTurns\`) sin la señal de completado. Su sesión y sus commits quedan en la rama \`${branch}\`.${agentSaid(outcome)}${session}`
        : `El agente terminó sin la señal de completado.${agentSaid(outcome)}${session}`,
    );
  }
  let agentShas: string[];
  try {
    agentShas = await commitsOffBase(deps.repository, ticket.number, outcome.commits);
  } catch (error) {
    return moves.to(
      'needs-decision',
      `No pude leer qué commits del agente faltan en \`origin/${config.baseBranch}\`: ${describeError(error)}${session}`,
    );
  }
  // A resume may succeed with nothing to change, as long as the branch holds a commit of the agent.
  if (agentShas.length === 0) {
    if (!record.sha) {
      // A launch on a kept branch made none of its own, but the branch holds one.
      return moves.to(
        'needs-decision',
        kept
          ? `El agente terminó sin commits nuevos. La rama \`${branch}\` sigue en \`${shortSha(kept)}\`, de un intento anterior, y un lanzamiento pasa a revisión solo con un commit suyo nuevo, así que no la reviso.${agentSaid(outcome)}${session}`
          : `El agente terminó sin ningún commit.${agentSaid(outcome)}${session}`,
      );
    }
    // Every commit it reported is in the base: a rebase emptied the agent's
    // own, and a branch with none of them has nothing to review.
    if (outcome.commits.length) {
      return moves.to(
        'needs-decision',
        `El rebase dejó la rama \`${branch}\` sin ningún commit propio del agente: su cambio ya está en \`origin/${config.baseBranch}\`. La rama queda en \`${shortSha(record.sha)}\`, un commit de la base, así que no hay nada que revisar ni fusionar: cierra el ticket si el cambio ya está hecho.${session}`,
      );
    }
    return moves.to(
      'agent:review',
      `El agente terminó sin commits nuevos; la rama \`${branch}\` sigue en \`${shortSha(record.sha)}\`.${agentSaid(outcome)}${session}`,
    );
  }
  const commits = agentShas.map((sha) => `- \`${shortSha(sha)}\``).join('\n');
  return moves.to(
    'agent:review',
    `El agente terminó con ${agentShas.length} commit(s) nuevo(s) en \`${branch}\`:\n${commits}${toAPerson ? agentSaid(outcome) : ''}${session}`,
  );
};
