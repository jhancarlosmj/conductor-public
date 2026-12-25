// What the Conductor panel's requests answer, without Orca (ADR 0022): a project opened from
// its configuration, the board read from the tracker and the journal, and the panel's three
// writes, each through a writer of its own that knows a single `gh` command: a person's
// comment on a ticket (src/comment.ts, ADR 0013), the removal of needs-decision that hands a
// ticket back (src/hand-back.ts, ADR 0014), and the triage label a person picks for an issue
// that waits for triage (src/triage.ts, ADR 0017). Orca's worker (src/worker.ts) answers the
// panel with it, and `conductor status|answer|hand-back|triage` (src/panel-commands.ts of the
// core) with the same code, so a terminal reads and writes exactly as the panel does.
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { GitHubIssues, Issue, IssueThread, ProjectConfig } from '#conductor/panel-reads.ts';
import {
  awaitingTriage,
  boardIssues,
  buildBoard,
  readTriageBoard,
  triageProblem,
  type RecordReading,
} from './board.ts';
import { journalReader } from './clone.ts';
import { execGhWithInput, IssueCommenter } from './comment.ts';
import type { Conductor } from './conductor.ts';
import { execGh, GitHubReader, LabelChanges, readOnly } from './github.ts';
import { NeedsDecisionRemover } from './hand-back.ts';
import type { Answer, Board, HandBackAnswer, TriageAnswer } from './protocol.ts';
import { isTriageLabel, TriageLabeller } from './triage.ts';

export interface Project {
  readonly conductor: Conductor;
  readonly config: ProjectConfig;
  readonly issues: GitHubIssues;
  readonly timelines: GitHubReader;
  /** The panel's first write: a person's comment on a ticket of the board (ADR 0013). */
  readonly commenter: IssueCommenter;
  /** The panel's second write: needs-decision taken off a ticket to hand it back (ADR 0014). */
  readonly handBacks: NeedsDecisionRemover;
  /**
   * The panel's third write: a triage label put and needs-triage taken off (ADR 0017). Made
   * only when a triage asks for it, so a ready label it refuses leaves every read working.
   */
  readonly makeTriageLabeller: () => TriageLabeller;
  readonly tickLogPath: string;
  /** The host's folder, whose host.json and locks give the host's slots (jhancarlosmj/conductor#51). */
  readonly hostDir: string;
  /** The Conductor's launchd job as Settings names it; empty when it names none. */
  readonly launchdLabel: string;
}

/** Where a project is, and what reads and writes it. */
export interface ProjectPlace {
  readonly conductor: Conductor;
  /** The project's configuration file. */
  readonly configPath: string;
  /** The project's tick log; empty for the one its launchd job writes. */
  readonly tickLog: string;
  /** The `gh` every read and write runs. */
  readonly ghPath: string;
  /** The host's folder, `~/.conductor` unless the person names another. */
  readonly hostDir: string;
  /** The project's launchd job; empty for the one `conductor init` names, if it is there. */
  readonly launchdLabel: string;
}

/** The project at `place.configPath`, with the Conductor that runs it. */
export const openProject = async ({
  conductor,
  configPath,
  tickLog,
  ghPath,
  hostDir,
  launchdLabel,
}: ProjectPlace): Promise<Project> => {
  const config = await conductor.loadConfig(configPath);
  // Every read of the tracker, the core's and the panel's own, goes through readOnly().
  const gh = readOnly(execGh(ghPath));
  const repo = config.tracker.repo;
  const write = execGhWithInput(ghPath);
  return {
    conductor,
    config,
    issues: new conductor.GitHubIssues(repo, gh),
    timelines: new GitHubReader(repo, gh, conductor.sameLabel),
    // Only for the configuration's repo, and only `gh issue comment`.
    commenter: new IssueCommenter(repo, write),
    // Only for the configuration's repo, and only `gh issue edit --remove-label needs-decision`.
    // It sends nothing on standard input, and stops a `gh` that hangs as a comment's does.
    handBacks: new NeedsDecisionRemover(repo, (args) => write(args, '')),
    // Only for the configuration's repo and ready label, and only `gh issue edit --add-label
    // <triage label> --remove-label needs-triage`.
    makeTriageLabeller: () =>
      new TriageLabeller(repo, config.readyLabel, (args) => write(args, ''), conductor),
    tickLogPath: tickLog || conductor.tickLogPath(config.name),
    hostDir,
    launchdLabel: await jobLabel(conductor, launchdLabel, config.name),
  };
};

/**
 * The launchd job of project `name`: the one Settings name, else the one `conductor init`
 * names for it when its plist is in the user's LaunchAgents, else none. A project made by
 * hand, with no plist, is asked nothing, so no job it never had reads as unloaded
 * (jhancarlosmj/conductor#48).
 */
export const jobLabel = async (
  conductor: Conductor,
  setting: string,
  name: string,
): Promise<string> => {
  if (setting) return setting;
  const label = conductor.launchdLabel(name);
  const plist = join(conductor.launchAgentsDir(), `${label}.plist`);
  return (await access(plist).then(
    () => true,
    () => false,
  ))
    ? label
    : '';
};

export const answer = async <T>(work: () => Promise<T>): Promise<Answer<T>> => {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, problem: (error as Error).message };
  }
};

/**
 * The issues the last read of the board listed, by repository. The detail takes a ticket's
 * title and state from them, so opening one asks GitHub nothing unless it waits for a
 * decision (jhancarlosmj/conductor#36). The panel opens the detail again when the board
 * sees its ticket move.
 */
export type Listings = Map<string, ReadonlyMap<number, Issue>>;

/**
 * The two listings of a board read as one. They run at once, so an issue closed or
 * reopened between them can come in both, or in neither: one in both keeps the newer
 * reading, and one the previous read listed that neither has now is read on its own, so a
 * move on GitHub never drops a card or shows it twice (jhancarlosmj/conductor#42).
 */
export const mergeListings = async (
  reader: GitHubIssues,
  previous: ReadonlyMap<number, Issue> | undefined,
  open: readonly Issue[],
  closed: readonly Issue[],
): Promise<Issue[]> => {
  const byNumber = new Map<number, Issue>();
  for (const issue of [...open, ...closed]) {
    const kept = byNumber.get(issue.number);
    if (!kept || newer(issue, kept)) byNumber.set(issue.number, issue);
  }
  const missing = [...(previous?.keys() ?? [])].filter((number) => !byNumber.has(number));
  // One that left the board (closed with no state label) is not listed again, so it is
  // read once and not at every read after.
  for (const issue of await Promise.all(missing.map((number) => reader.view(number)))) {
    if (issue.open || issue.state !== null) byNumber.set(issue.number, issue);
  }
  return [...byNumber.values()];
};

/** Whether `a` is a later reading of an issue than `b`: by its update, else the closed one. */
const newer = (a: Issue, b: Issue): boolean =>
  a.updatedAt && b.updatedAt && a.updatedAt !== b.updatedAt
    ? a.updatedAt > b.updatedAt
    : !a.open && b.open;

export const readBoard = async (
  project: Project,
  labelChanges: LabelChanges,
  listings: Listings,
): Promise<Board> => {
  const { conductor, config, issues: reader, timelines } = project;
  // When the listings start, not when the read ends: a tick that moves a ticket while they
  // run is after this board, so the panel does not take it as newer than that move
  // (jhancarlosmj/conductor#43).
  const readAt = Date.now();
  // A closed issue has a column only through a state label: the ready columns take open
  // ones alone. Listing every closed issue was most of a read's time, so only those come,
  // beside the open ones and at the same time (jhancarlosmj/conductor#42).
  const [open, closed] = await Promise.all([
    reader.list({ state: 'open' }),
    reader.listClosedWith(conductor.TICKET_STATES),
  ]);
  const issues = await mergeListings(reader, listings.get(config.tracker.repo), open, closed);
  listings.set(config.tracker.repo, new Map(issues.map((issue) => [issue.number, issue])));
  const shown = boardIssues(conductor, config, issues);
  const pinned =
    issues.find((issue) => issue.number === config.pinnedIssue) ??
    (await reader.view(config.pinnedIssue));
  const journal = journalReader(conductor, config.clonePath);
  const records = new Map<number, RecordReading>();
  for (const issue of shown) records.set(issue.number, await journal.record(issue.number));
  const since = await labelChanges.since(timelines, shown, [
    ...conductor.TICKET_STATES,
    config.readyLabel,
  ]);
  const triage = await readTriageBoard(conductor, config, issues);
  return buildBoard(conductor, config, { issues, pinned, records, since, readAt, triage });
};

/**
 * Throws unless `number` is a ticket of the board: the board's last listing says so, or a
 * fresh one when the worker has read none. The conversation and the comment act only on
 * the board's tickets, so no number reaches another issue of the repository.
 */
export const checkOnBoard = async (
  { conductor, config, issues }: Project,
  listings: Listings,
  number: number,
): Promise<void> => {
  const listed =
    listings.get(config.tracker.repo)?.values() ?? (await issues.list({ state: 'all' }));
  if (!boardIssues(conductor, config, [...listed]).some((issue) => issue.number === number)) {
    throw new Error(`#${number} no está en el tablero: el panel solo lee y comenta sus tickets.`);
  }
};

/**
 * Why `body` cannot be posted as a person's comment, or null. A comment that carried the
 * Conductor's mark or footer would read as one of its comments, to the ticks as well as to
 * a person, so it is refused wherever in the body they stand (ADR 0013).
 */
const commentProblem = (conductor: Conductor, body: unknown): string | null => {
  if (typeof body !== 'string' || !body.trim()) return 'La respuesta está vacía.';
  if (body.includes(conductor.CONDUCTOR_MARK) || body.includes(conductor.CONDUCTOR_FOOTER)) {
    return `Una respuesta no puede llevar la marca ${conductor.CONDUCTOR_MARK} ni el pie ${conductor.CONDUCTOR_FOOTER}: se leería como un comentario del Conductor.`;
  }
  return null;
};

/**
 * Posts a person's comment on ticket `number`, once the body passes and the ticket is on the
 * board: the board's last listing says so, or a fresh one when the worker has read none.
 * The body is checked first, so a comment refused for it asks GitHub nothing.
 */
export const postComment = async (
  project_: Project,
  listings: Listings,
  number: number,
  body: string,
): Promise<null> => {
  const problem = commentProblem(project_.conductor, body);
  if (problem) throw new Error(problem);
  await checkOnBoard(project_, listings, number);
  await project_.commenter.comment(number, body);
  return null;
};

/**
 * Why `issue` cannot be handed back, or null. The tracker's reading of now decides, not the
 * board's: a person who closed it or moved it since takes it, as a move of the Conductor's
 * would find (ADR 0012), and a ticket with two state labels waits for a person to settle it.
 */
const handBackProblem = (conductor: Conductor, issue: Issue): string | null => {
  const found = !issue.open
    ? 'está cerrado'
    : conductor.isConflict(issue.state)
      ? `lleva dos etiquetas de estado: ${issue.state.conflict.join(' + ')}`
      : issue.state === 'needs-decision'
        ? null
        : issue.state === null
          ? 'está sin estado'
          : `está en ${issue.state}`;
  return found === null
    ? null
    : `#${issue.number} ya no se puede devolver desde needs-decision: ${found}. No he escrito nada en GitHub.`;
};

/**
 * Whether the thread's last comment is `comment`, from a person: the trace of a hand-back
 * whose comment GitHub took before the request failed, so sending it again posts nothing.
 */
const alreadyPosted = async (
  { conductor, config, hostDir }: Project,
  issue: IssueThread,
  comment: string,
): Promise<boolean> => {
  const last = issue.comments.at(-1);
  if (last === undefined || last.body.trim() !== comment.trim()) return false;
  // Told apart as the tick tells them (jhancarlosmj/conductor#63).
  const authors = await conductor.readConductorAuthors(hostDir, config);
  return !conductor.conductorComment(
    { author: last.author?.login ?? '', body: last.body, createdAt: last.createdAt },
    authors,
  ).fromConductor;
};

/**
 * Hands ticket `number` back to its agent (jhancarlosmj/conductor#40): checks the comment as a
 * comment is checked when there is one, reads the issue again and, only while it is open
 * with needs-decision as its one state label, posts the comment and then removes the label.
 * The comment goes first: the tick that finds the label gone resumes the agent with the
 * comments written since its last run, and a comment posted after that tick would be missed.
 * A removal that fails after the comment says the comment is posted, so nobody sends it again.
 */
export const handBack = async (
  project_: Project,
  listings: Listings,
  number: number,
  body: unknown,
): Promise<HandBackAnswer> => {
  let posted = false;
  try {
    const comment = typeof body === 'string' && body.trim() ? body : null;
    if (typeof body !== 'string') throw new Error('La respuesta no es un texto.');
    const problem = comment === null ? null : commentProblem(project_.conductor, comment);
    if (problem) throw new Error(problem);
    await checkOnBoard(project_, listings, number);
    // With a comment the thread is read, so a comment a failed hand-back already posted
    // is not posted twice when the person sends it again.
    const thread = comment === null ? null : await project_.issues.viewThread(number);
    const found = handBackProblem(
      project_.conductor,
      thread ?? (await project_.issues.view(number)),
    );
    if (found) throw new Error(found);
    if (comment !== null && thread !== null && (await alreadyPosted(project_, thread, comment))) {
      posted = true;
    } else if (comment !== null) {
      try {
        await project_.commenter.comment(number, comment);
      } catch (error) {
        throw new Error(
          `No se pudo publicar la respuesta, así que no he quitado needs-decision: ${(error as Error).message}`,
          { cause: error },
        );
      }
      posted = true;
    }
    try {
      await project_.handBacks.remove(number);
    } catch (error) {
      const why = (error as Error).message;
      throw new Error(
        posted
          ? `Tu respuesta ya está en GitHub, pero la etiqueta needs-decision sigue puesta: ${why}`
          : `La etiqueta needs-decision sigue puesta: ${why}`,
        { cause: error },
      );
    }
    return { ok: true, value: null };
  } catch (error) {
    return { ok: false, problem: (error as Error).message, posted };
  }
};

/**
 * Throws unless `number` is an issue that waits for triage on the board: the board's last
 * listing says so, or a fresh listing of the open issues when the worker has read none.
 */
const checkAwaitingTriage = async (
  { conductor, config, issues }: Project,
  listings: Listings,
  number: number,
): Promise<void> => {
  const listed =
    listings.get(config.tracker.repo)?.values() ?? (await issues.list({ state: 'open' }));
  if (!awaitingTriage(conductor, config, [...listed]).some((issue) => issue.number === number)) {
    throw new Error(
      `#${number} no espera triaje en el tablero: el panel solo pone la etiqueta de triaje en las issues con ${conductor.NEEDS_TRIAGE} que no tienen otra.`,
    );
  }
};

/**
 * Puts triage label `label` on issue `number` (ADR 0017, jhancarlosmj/conductor#59): checks
 * the label against the writer's list and the comment as a comment is checked when there is
 * one, and that the issue waits for triage on the board; reads it again and, only while it is
 * open with needs-triage and neither a triage label nor a state label, posts the comment and
 * then puts the label. As for a hand-back, an edit that fails after the comment says the
 * comment is posted, and a comment GitHub already took is not posted again.
 */
export const triageIssue = async (
  project_: Project,
  listings: Listings,
  number: number,
  label: unknown,
  body: unknown,
): Promise<TriageAnswer> => {
  let posted = false;
  try {
    if (!isTriageLabel(label)) {
      throw new Error(`${JSON.stringify(label)} no es una etiqueta de triaje.`);
    }
    if (typeof body !== 'string') throw new Error('La respuesta no es un texto.');
    const comment = body.trim() ? body : null;
    const problem = comment === null ? null : commentProblem(project_.conductor, comment);
    if (problem) throw new Error(problem);
    const labeller = project_.makeTriageLabeller();
    await checkAwaitingTriage(project_, listings, number);
    const thread = comment === null ? null : await project_.issues.viewThread(number);
    const issue = thread ?? (await project_.issues.view(number));
    const found = triageProblem(project_.conductor, project_.config, issue);
    if (found) {
      throw new Error(`#${number} ya no espera triaje: ${found}. No he escrito nada en GitHub.`);
    }
    try {
      await labeller.check(label);
    } catch (error) {
      throw new Error(
        `La etiqueta no se puso y ${project_.conductor.NEEDS_TRIAGE} sigue puesta: ${(error as Error).message}`,
        { cause: error },
      );
    }
    if (comment !== null && thread !== null && (await alreadyPosted(project_, thread, comment))) {
      posted = true;
    } else if (comment !== null) {
      try {
        await project_.commenter.comment(number, comment);
      } catch (error) {
        throw new Error(
          `No se pudo publicar la respuesta, así que no he puesto la etiqueta: ${(error as Error).message}`,
          { cause: error },
        );
      }
      posted = true;
    }
    try {
      await labeller.put(number, label);
    } catch (error) {
      const why = (error as Error).message;
      throw new Error(
        posted
          ? `Tu respuesta ya está en GitHub, pero la etiqueta no se puso y ${project_.conductor.NEEDS_TRIAGE} sigue puesta: ${why}`
          : `La etiqueta no se puso y ${project_.conductor.NEEDS_TRIAGE} sigue puesta: ${why}`,
        { cause: error },
      );
    }
    return { ok: true, value: null };
  } catch (error) {
    return { ok: false, problem: (error as Error).message, posted };
  }
};
