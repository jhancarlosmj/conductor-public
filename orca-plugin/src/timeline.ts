// A ticket's journal as the detail of the Conductor panel (jhancarlosmj/conductor#3)
// shows it: each event in order, replayed with the
// Conductor's own applyEvent, so the count of failures beside each one is the count the
// ticks used. A record older than the event log reaches here already turned into events
// by the Conductor's readJournal (ADR 0001).
import type { JournalEvent, TicketRecord } from '#conductor/panel-reads.ts';
import type { Conductor } from './conductor.ts';
import type { TimelineEntry } from './protocol.ts';

type Describe = Pick<TimelineEntry, 'title' | 'tone' | 'sha' | 'details'>;

const short = (sha: string) => sha.slice(0, 12);

const describe = (event: JournalEvent, failures: number, maxFailures: number): Describe => {
  switch (event.type) {
    case 'attempt':
      return {
        title: event.kind === 'launch' ? 'Lanzamiento' : 'Reanudación',
        tone: event.completed ? 'accent' : 'neutral',
        sha: event.sha ?? null,
        details: [
          event.completed ? 'Terminó con la señal de fin.' : 'Terminó sin la señal de fin.',
          ...(event.sha ? [] : ['Sin commit nuevo.']),
          ...(event.sessionId ? [`Sesión ${event.sessionId}`] : []),
        ],
      };
    case 'failure':
      return {
        title: `Fallo ${failures} de ${maxFailures}`,
        tone: 'danger',
        sha: null,
        details: [event.summary, ...event.reasons],
      };
    case 'verdict':
      return {
        title: `Veredicto ${event.verdict}`,
        tone: event.verdict === 'GO' ? 'success' : 'danger',
        sha: event.sha,
        details: [...event.reasons],
      };
    case 'path-review':
      return {
        title: `Revisor ${event.reviewer}`,
        tone: event.defects.length ? 'warning' : 'success',
        sha: event.sha,
        details: !event.valid
          ? ['Salida fuera del esquema.', ...event.defects]
          : event.defects.length
            ? [...event.defects]
            : ['Sin defectos.'],
      };
    case 'pull-request':
      return {
        title: `Pull request #${event.number}`,
        tone: 'accent',
        sha: event.sha,
        details: [],
      };
    case 'checks-pending':
      return {
        title: 'Checks de la PR en espera',
        tone: 'neutral',
        sha: event.sha,
        details: ['El Conductor espera a que pasen antes de fusionar.'],
      };
    case 'merged':
      return { title: 'Fusionado', tone: 'success', sha: event.sha, details: [] };
    case 'wiki-commit':
      return { title: 'Commit en la wiki', tone: 'neutral', sha: event.sha, details: [] };
    case 'closed':
      return { title: 'Ticket cerrado', tone: 'neutral', sha: null, details: [] };
    case 'done':
      return { title: 'Hecho', tone: 'success', sha: null, details: ['El cierre terminó.'] };
    case 'handed-over':
      return {
        title: 'En manos de una persona',
        tone: 'warning',
        sha: null,
        details: ['Una persona movió el ticket antes de que acabara el cierre.'],
      };
    case 'question':
      return {
        title: 'Pregunta del agente',
        tone: 'warning',
        sha: null,
        details: [
          event.question,
          ...event.options.map((option, index) => `${index + 1}. ${option}`),
          `Recomienda: ${event.recommendation}`,
        ],
      };
    case 'answer':
      return {
        title: 'Respuesta',
        tone: 'accent',
        sha: null,
        details: event.comments.map((comment) => `${comment.author}: ${comment.body}`),
      };
    case 'hand-back':
      return {
        title: 'Devuelto por una persona',
        tone: 'accent',
        sha: null,
        details: event.comments.map((comment) => `${comment.author}: ${comment.body}`),
      };
    case 'base-advanced':
      return {
        title: 'La base avanzó',
        tone: 'warning',
        sha: event.to,
        details: [`De ${short(event.from)} a ${short(event.to)}: el agente rebasa su commit.`],
      };
  }
};

export interface Timeline {
  readonly entries: readonly TimelineEntry[];
  /** The record the events lead to, up to the first one the journal refuses. */
  readonly record: TicketRecord | null;
  readonly problem: string | null;
}

export const timeline = (
  conductor: Conductor,
  ticket: number,
  events: readonly JournalEvent[],
): Timeline => {
  const { applyEvent, JournalInvariantError } = conductor;
  const maxFailures = conductor.MAX_FAILURES;
  const entries: TimelineEntry[] = [];
  let record: TicketRecord | null = null;
  for (const event of events) {
    try {
      record = applyEvent(ticket, record, event);
    } catch (error) {
      if (!(error instanceof JournalInvariantError)) throw error;
      return { entries, record, problem: error.message };
    }
    entries.push({
      at: event.at,
      type: event.type,
      failures: record.failures,
      ...describe(event, record.failures, maxFailures),
    });
  }
  return { entries, record, problem: null };
};
