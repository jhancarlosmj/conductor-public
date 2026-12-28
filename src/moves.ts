// How the Conductor moves a ticket and says why: each move is checked against
// the transition table, then written by the tracker as the ticket's label and a
// comment, only while the ticket is still in the state the Conductor read and
// open: only the closing after the merge moves a ticket it closed. The push and
// the closing are preceded by confirm(), which reads it again. The comment of a
// move to needs-decision, and no other, calls for the notified person, and the
// mentions in the words any comment quotes are broken here (mentions.ts,
// jhancarlosmj/conductor#64).
import { homedir } from 'node:os';
import type { ActionsMinutesReading } from './actions-minutes.ts';
import type { AgentOutcome } from './agent-runner.ts';
import type { CleanupReport } from './closed-clones.ts';
import type { ProjectConfig } from './config.ts';
import { IgnoredFileError } from './ignored-files.ts';
import { callFor, unmentioned } from './mentions.ts';
import { ServiceStartError } from './serviced-runner.ts';
import { ToolchainError } from './toolchains.ts';
import type { TriageReport } from './triage.ts';
import { canTransition, describeState, type LabelledState, type TicketState } from './ticket.ts';
import { checkSameState, checkStillOpen, type Tracker, type Untouched } from './tracker.ts';

/** A ticket a step moved, and the state it left it in. */
export interface Moved {
  readonly ticket: number;
  readonly state: TicketState;
}

/** What one step did to its ticket: the state it moved it to, or nothing. */
export type TickResult = { ticket: null } | Moved;

/** What a tick did, for its output. */
export interface TickReport {
  /** The tickets the tick's steps moved, in the order it took them. */
  readonly moved: readonly Moved[];
  /** Present only when the tick left some ticket alone. */
  readonly untouched?: readonly Untouched[];
  /** Present only when the tick left alone some ticket a person closed. */
  readonly closed?: readonly number[];
  /** Present only when the brake stopped a step: the tickets it left as they were. */
  readonly braked?: readonly number[];
  /** True when the global brake was on as the tick began, so it did nothing. */
  readonly paused?: true;
  /**
   * Present when the project has a budget of Actions minutes: what the tick read of them
   * as it started, or why it could not (jhancarlosmj/conductor#47).
   */
  readonly actionsMinutes?: ActionsMinutesReading;
  /** Present only when the tick held some pull request back for the minutes: those tickets. */
  readonly heldForMinutes?: readonly number[];
  /** Present only when the triage did or found something (jhancarlosmj/conductor#57). */
  readonly triage?: TriageReport;
  /** Present only when the cleanup of closed tickets' clones did or found something (jhancarlosmj/conductor#87). */
  readonly cleanup?: CleanupReport;
}

/**
 * The errors of the tick's steps, thrown once every step has ended, with what
 * the tick did all the same.
 */
export class TickError extends AggregateError {
  override name = 'TickError';
  readonly report: TickReport;

  constructor(errors: readonly unknown[], report: TickReport) {
    super(
      errors,
      errors.map((error) => (error instanceof Error ? error.message : String(error))).join('; '),
    );
    this.report = report;
  }
}

/** What a ticket's moves need of a tick's deps: whom to call for is read here, never passed. */
export interface MovesDeps {
  readonly config: Pick<ProjectConfig, 'notify'>;
  readonly tracker: Tracker;
}

export class TicketMoves {
  private readonly deps: MovesDeps;
  readonly number: number;
  private current: LabelledState;
  /** True for the Conductor's own closing, whose moves go on once it closed the ticket. */
  private readonly closing: boolean;
  /** What closes the comment of the next move, if it goes to needs-decision. */
  private note: string | undefined;
  /** What closes the comment of the next move, whatever state it goes to. */
  private nextMoveNote: string | undefined;

  constructor(deps: MovesDeps, number: number, current: LabelledState, closing = false) {
    this.deps = deps;
    this.number = number;
    this.current = current;
    this.closing = closing;
  }

  /** The same ticket's moves, from where it stands now, as the closing after the merge makes them. */
  forClosing(): TicketMoves {
    return new TicketMoves(this.deps, this.number, this.current, true);
  }

  /** Move the ticket to `state`, removing in the same write each label of `drop` it carries. */
  async to(state: TicketState, message: string, drop?: readonly string[]): Promise<TickResult> {
    if (!canTransition(this.current, state)) {
      throw new Error(
        `#${this.number}: may not move from ${describeState(this.current)} to ${state}`,
      );
    }
    const { config, tracker } = this.deps;
    const text = [
      message,
      ...(this.nextMoveNote ? [this.nextMoveNote] : []),
      ...(state === 'needs-decision' && this.note ? [this.note] : []),
    ].join('\n\n');
    const quiet = unmentioned(text);
    const comment = state === 'needs-decision' ? callFor(config.notify, quiet) : quiet;
    await tracker.move(this.number, this.current, state, comment, {
      ...(drop ? { drop } : {}),
      ...(this.closing ? { closing: true } : {}),
    });
    this.current = state;
    this.note = undefined;
    this.nextMoveNote = undefined;
    return { ticket: this.number, state };
  }

  /**
   * Comment `message` on the ticket and leave it where it stands, closed with the note
   * kept for the next move, which it then drops: that note says what a run found, and
   * this comment is what follows the run (jhancarlosmj/conductor#47).
   */
  async comment(message: string): Promise<void> {
    const text = [message, ...(this.nextMoveNote ? [this.nextMoveNote] : [])].join('\n\n');
    await this.deps.tracker.comment(this.number, this.current, unmentioned(text));
    this.nextMoveNote = undefined;
  }

  /**
   * Close the comment of the next move with `note` when that move leaves the
   * ticket to a person, so what they decide on says it too
   * (jhancarlosmj/conductor#41). Any other move drops it: the run it starts
   * is reviewed anew.
   */
  noteForPerson(note: string): void {
    this.note = note;
  }

  /**
   * Close the comment of the next move with `note`, whatever state it goes
   * to: what the stack said in a walk with no evidence
   * (jhancarlosmj/conductor#46), for the person and the agent alike.
   */
  noteForNextMove(note: string): void {
    this.nextMoveNote = note;
  }

  /**
   * Read the ticket again before a write that is not a move: throw, as a
   * refused move would, StaleMoveError if a person changed its state and
   * ClosedTicketError if a person closed it, outside the closing.
   */
  async confirm(): Promise<void> {
    const { state, open } = await this.deps.tracker.get(this.number);
    checkStillOpen(this.number, open, this.closing);
    checkSameState(this.number, this.current, state);
  }
}

/** `text` with the host's home directory as `~`: a comment is visible to everyone on the tracker. */
export const hideHome = (text: string): string => text.replaceAll(homedir(), '~');

// The first line of an error, with the host's home directory hidden.
export const describeError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split('\n')[0] ?? '';
  return hideHome(line).slice(0, 500);
};

/**
 * The comment line for a run that failed: its services, the ignored files it
 * did not get (jhancarlosmj/conductor#4), the toolchains it could not have a
 * copy of (jhancarlosmj/conductor#82), or the sandbox itself.
 */
export const runFailure = (who: string, error: unknown): string =>
  error instanceof ServiceStartError
    ? `No pude arrancar los servicios de la ejecución, así que no la lancé: ${describeError(error)}`
    : error instanceof IgnoredFileError
      ? `No pude copiar \`${error.path.replaceAll(homedir(), '~')}\` de los ficheros ignorados al clon de la ejecución, así que no lancé la ejecución: ${describeError(error)}`
      : error instanceof ToolchainError
        ? `No pude copiar las herramientas de \`toolchains\` para la ejecución, así que no la lancé (\`conductor doctor\` dice por qué): ${describeError(error)}`
        : `${who} no pudo terminar: ${describeError(error)}`;

export const shortSha = (sha: string) => sha.slice(0, 12);

export const sessionLine = (outcome: Pick<AgentOutcome, 'sessionId'>) =>
  outcome.sessionId ? `\nSesión del agente: \`${outcome.sessionId}\`.` : '';

export const bullets = (lines: readonly string[]) => lines.map((line) => `- ${line}`).join('\n');

/** `text` as a Markdown code block, fenced so that no backticks inside it can close it. */
export const codeBlock = (text: string): string => {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
};
