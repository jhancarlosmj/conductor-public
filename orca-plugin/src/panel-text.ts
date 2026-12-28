// The words the Conductor panel shows that a terminal shows too (ADR 0022): what the head of
// the board says of the brake and the last tick, each column's title, what each card's
// badges say, the last tick's summary and the warning before a hand-back with no comment.
// The view draws them with Orca's components (src/panel.tsx, src/conversation.tsx), and
// `conductor status` and `conductor hand-back` print them, so both say the same of the same
// board.
import type { Board, Card, ColumnId, LastTick } from './protocol.ts';

/** What the head of the board says of the brake and the last tick. */
export const OVERVIEW_TEXT = {
  brakeOn: 'Freno global puesto',
  /** After the pinned issue's number, when it carries the pause label. */
  brakeStops: 'lleva conductor:paused: ningún tick lanza ni reanuda nada.',
  noBrake: 'Sin freno global',
  tickRunning: 'un tick trabaja ahora',
  noTickEnded: 'Ningún tick terminado en el registro',
  /** Before when the last tick ended. */
  lastTickEnded: 'Último tick terminado',
  noTickLog: 'Sin registro de ticks.',
} as const;

/** What an empty column says. */
export const NO_TICKETS = 'Ningún ticket.';

/** What the triage tab says of the issues that wait for triage (ADR 0017). */
export const TRIAGE_TEXT = {
  title: (count: number) => `Triaje (${count})`,
  /** The label the tick proposed, by its name on the tracker. */
  proposes: (name: string) => `propone ${name}`,
  noProposal: 'El diario de triaje no tiene propuesta para esta issue.',
  proposalUnread: 'No se pudo leer la propuesta',
} as const;

/** A column's title: the Conductor's own label for a state. */
export const columnTitle = (id: ColumnId): string =>
  id === 'ready' ? 'Listo' : id === 'blocked' ? 'Listo, pero el Conductor no lo lanza aún' : id;

/** What one of a card's badges says, and its tone. */
export interface CardBadge {
  readonly tone: 'danger' | 'warning' | 'accent';
  readonly text: string;
}

/** The badges of `card`, in the order the panel shows them. */
export const cardBadges = (card: Card): CardBadge[] => {
  const badges: (CardBadge | null)[] = [
    card.recordProblem ? { tone: 'danger', text: 'registro del Conductor roto' } : null,
    card.conflict ? { tone: 'danger', text: `en conflicto: ${card.conflict.join(' + ')}` } : null,
    card.braked ? { tone: 'warning', text: 'freno puesto' } : null,
    card.blockedBy.length
      ? { tone: 'warning', text: `bloqueado por ${card.blockedBy.map((n) => `#${n}`).join(', ')}` }
      : null,
    card.blockersComplete ? null : { tone: 'warning', text: 'bloqueos sin leer del todo' },
    card.openQuestion ? { tone: 'warning', text: 'pregunta abierta' } : null,
    card.failures ? { tone: 'danger', text: `${card.failures} fallos seguidos` } : null,
    card.pullRequest ? { tone: 'accent', text: `PR #${card.pullRequest.number}` } : null,
  ];
  return badges.filter((badge) => badge !== null);
};

/**
 * Where `board` shows ticket `number` now, as the panel names it: null when it is where
 * a move left it, in `state`; its conflict, which lists it in two columns; the title of
 * its column; or that the board no longer lists it.
 */
const whereNow = (board: Board, number: number, state: ColumnId): string | null => {
  const column = board.columns.find((each) => each.cards.some((card) => card.number === number));
  const card = column?.cards.find((each) => each.number === number);
  if (!column || !card) return 'ya no está en el tablero';
  if (card.conflict) return `ahora en conflicto: ${card.conflict.join(' + ')}`;
  return column.id === state ? null : `ahora ${columnTitle(column.id)}`;
};

/**
 * The last tick's summary, each move saying where its ticket is now when that is not where
 * the tick left it (jhancarlosmj/conductor#43). The summary is history: a person or a later
 * tick may have moved the ticket since, and the board below would show another state. Only
 * a board read after the tick ended can tell, so an older one leaves the lines as printed.
 * A tick prints a line for each step it takes on a ticket, and one it reviews and launches
 * again takes several: only the last says where the tick left it, so only that one shows.
 */
export const summaryText = (tick: LastTick, board: Board | null): string => {
  const current = board !== null && tick.at !== null && board.readAt >= tick.at ? board : null;
  const lastMoves = new Map(
    tick.summary.flatMap((line) => (line.move ? [[line.move.ticket, line] as const] : [])),
  );
  return tick.summary
    .filter((line) => !line.move || lastMoves.get(line.move.ticket) === line)
    .map(({ text, move }) => {
      const now = move && current ? whereNow(current, move.ticket, move.state) : null;
      return now === null ? text : `${text} · ${now}`;
    })
    .join('\n');
};

/**
 * What a hand-back with no comment does, which the panel and `conductor hand-back` say
 * before they ask for a confirmation (ADR 0014).
 */
export const HAND_BACK_WITHOUT_COMMENT =
  'Sin una respuesta, el Conductor reanuda al agente solo si ya hay en GitHub un comentario de una cuenta de confianza escrito después de su pregunta o, si no dejó ninguna, desde su último run. Si no lo hay, vuelve a poner el ticket en needs-decision y no lanza nada. Un ticket sin pregunta y sin commits se lanza de nuevo desde la base.';
