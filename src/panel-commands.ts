// `conductor status|answer|hand-back|triage <project> ...`: the panel from a terminal
// (ADR 0022, jhancarlosmj/conductor#71). `status` prints the board the panel shows; the other
// three make the panel's three writes, a person's comment (ADR 0013), a hand-back (ADR 0014)
// and a triage label (ADR 0017), and no other. Each runs the panel's own code
// (orca-plugin/src/requests.ts): the same reads, the same checks and the same one-command
// writers, with the person's `gh`. The panel's rules hold: `answer` needs its text, a
// `hand-back` with no comment asks for a confirmation, `triage` asks for none, and `--yes`
// skips only that confirmation, for scripts.
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { LabelChanges } from '../orca-plugin/src/github.ts';
import { readLive } from '../orca-plugin/src/live.ts';
import {
  cardBadges,
  columnTitle,
  HAND_BACK_WITHOUT_COMMENT,
  NO_TICKETS,
  OVERVIEW_TEXT,
  summaryText,
  TRIAGE_TEXT,
} from '../orca-plugin/src/panel-text.ts';
import type { AwaitingTriage, Board, Card, Live } from '../orca-plugin/src/protocol.ts';
import {
  handBack as handTicketBack,
  openProject,
  postComment,
  readBoard,
  triageIssue,
  type Project,
} from '../orca-plugin/src/requests.ts';
import { projectConfigPath } from './config.ts';
import { hostFolder, projectsDirOf } from './host-files.ts';
import type { PanelCommand } from './panel-command-names.ts';
import { panelConductor } from './panel-conductor.ts';
import type { TriageLabel } from './panel-reads.ts';
import { isYes } from './yes.ts';

const PROJECT = '<nombre | ruta/<nombre>.json>';
const USAGES = {
  status: `uso: conductor status ${PROJECT} [--projects-dir <carpeta>]`,
  answer: `uso: conductor answer ${PROJECT} <n> <texto> [--projects-dir <carpeta>]`,
  'hand-back': `uso: conductor hand-back ${PROJECT} <n> [comentario] [--yes]
       [--projects-dir <carpeta>]`,
  triage: `uso: conductor triage ${PROJECT} <n> <spec | ready-for-human | ready-for-agent | needs-info>
       [--projects-dir <carpeta>]`,
} as const satisfies Record<PanelCommand, string>;

type Name = PanelCommand;

const conductor = panelConductor;

/** A command's arguments, or the exit code when it was called wrong or asked for its usage. */
type Parsed = {
  readonly positionals: string[];
  readonly yes: boolean;
  readonly projectsDir?: string;
};

const parse = (name: Name, args: readonly string[]): Parsed | number => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        'projects-dir': { type: 'string' },
        ...(name === 'hand-back' ? { yes: { type: 'boolean' as const } } : {}),
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGES[name]}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(`${USAGES[name]}\n`);
    return 0;
  }
  const projectsDir = values['projects-dir'];
  return {
    positionals,
    yes: 'yes' in values && values.yes === true,
    ...(projectsDir === undefined ? {} : { projectsDir }),
  };
};

/** The ticket number a person typed, or null when it is none. */
const ticketNumber = (text: string | undefined): number | null =>
  text !== undefined && /^[1-9]\d*$/.test(text) ? Number(text) : null;

/**
 * The project `target` names, a name in ~/.conductor/projects/ or a path to its JSON, read
 * and written as the panel does: its tick log is the one its launchd job writes, the host's
 * folder is ~/.conductor, and `gh` is the person's, the one on the PATH, as a tick runs it.
 */
const open = (target: string, projectsDir: string | undefined): Promise<Project> =>
  openProject({
    conductor,
    configPath: projectConfigPath(target, projectsDirOf(projectsDir, process.cwd()), process.cwd()),
    tickLog: '',
    ghPath: 'gh',
    hostDir: hostFolder(homedir()),
    launchdLabel: '',
  });

/** One card as a line: its number, its title and what its badges say. */
const cardLine = (card: Card): string =>
  [`#${card.number} ${card.title}`, ...cardBadges(card).map((badge) => badge.text)].join(' · ');

/** One issue that waits for triage as a line, with the proposal the journal holds. */
const triageLine = (issue: AwaitingTriage, board: Board): string => {
  const { proposal, proposalProblem } = issue;
  const name = board.triage.labels.find((each) => each.label === proposal?.label)?.name;
  const said = proposal
    ? `${TRIAGE_TEXT.proposes(name ?? proposal.label)}: ${proposal.reason.replace(/\s*\n\s*/g, ' ')}`
    : TRIAGE_TEXT.noProposal;
  const problem = proposalProblem ? [`${TRIAGE_TEXT.proposalUnread}: ${proposalProblem}`] : [];
  return [`#${issue.number} ${issue.title}`, said, ...problem].join(' · ');
};

/** What the panel shows of `board` and the last tick in `live`, as lines of text. */
export const describeStatus = (board: Board, live: Live): string[] => {
  const pinned = `#${board.brake.pinnedIssue.number}`;
  const lines = [
    `${board.project} (${board.repo})`,
    board.brake.global
      ? `${OVERVIEW_TEXT.brakeOn}: ${pinned} ${OVERVIEW_TEXT.brakeStops}`
      : `${OVERVIEW_TEXT.noBrake} (${pinned})`,
  ];
  const tick = live.lastTick;
  if (tick === null) lines.push(OVERVIEW_TEXT.noTickLog);
  else {
    lines.push(
      tick.at === null
        ? OVERVIEW_TEXT.noTickEnded
        : `${OVERVIEW_TEXT.lastTickEnded}: ${new Date(tick.at).toISOString()}`,
    );
    if (tick.running) lines.push(OVERVIEW_TEXT.tickRunning);
    if (tick.summary.length) {
      lines.push(
        ...summaryText(tick, board)
          .split('\n')
          .map((line) => `  ${line}`),
      );
    }
  }
  lines.push('');
  for (const column of board.columns) {
    lines.push(`${columnTitle(column.id)} (${column.cards.length})`);
    if (!column.cards.length) lines.push(`  ${NO_TICKETS}`);
    for (const card of column.cards) {
      // The done ones show as the panel's table of them does: number and title alone.
      lines.push(
        `  ${column.id === 'agent:done' ? `#${card.number} ${card.title}` : cardLine(card)}`,
      );
    }
  }
  lines.push('', TRIAGE_TEXT.title(board.triage.issues.length));
  for (const issue of board.triage.issues) lines.push(`  ${triageLine(issue, board)}`);
  return lines;
};

/** `conductor status <project>`: the board, the brake, the last tick and the triage. */
export const status = async (args: readonly string[]): Promise<number> => {
  const parsed = parse('status', args);
  if (typeof parsed === 'number') return parsed;
  const [target, ...extra] = parsed.positionals;
  if (!target || extra.length) {
    console.error(USAGES.status);
    return 2;
  }
  try {
    const project = await open(target, parsed.projectsDir);
    const [board, live] = await Promise.all([
      readBoard(project, new LabelChanges(), new Map()),
      readLive(project),
    ]);
    process.stdout.write(`${describeStatus(board, live).join('\n')}\n`);
    return 0;
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
};

/** The project, the ticket and the words after them, or the exit code of a wrong call. */
const ticketArgs = (
  name: Name,
  parsed: Parsed,
): { target: string; number: number; words: string[] } | number => {
  const [target, n, ...words] = parsed.positionals;
  const number = ticketNumber(n);
  if (!target || number === null) {
    console.error(USAGES[name]);
    return 2;
  }
  return { target, number, words };
};

/** `conductor answer <project> <n> <text>`: the text as the person's comment on ticket n. */
export const answer = async (args: readonly string[]): Promise<number> => {
  const parsed = parse('answer', args);
  if (typeof parsed === 'number') return parsed;
  const call = ticketArgs('answer', parsed);
  if (typeof call === 'number') return call;
  const body = call.words.join(' ');
  if (!body.trim()) {
    console.error(`Falta el texto de la respuesta.\n${USAGES.answer}`);
    return 2;
  }
  try {
    await postComment(await open(call.target, parsed.projectsDir), new Map(), call.number, body);
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
  process.stdout.write(`Respuesta publicada en #${call.number}.\n`);
  return 0;
};

/** The person's answer to `question`, one line of the standard input; empty once it ends. */
const ask = async (question: string): Promise<string> => {
  process.stdout.write(`${question} `);
  const reader = createInterface({ input: process.stdin, terminal: false });
  try {
    const line = await reader[Symbol.asyncIterator]().next();
    return line.done ? '' : line.value;
  } finally {
    reader.close();
  }
};

/**
 * `conductor hand-back <project> <n> [comment]`: posts the comment, if there is one, and
 * removes needs-decision from ticket n. With no comment it says what will happen and asks
 * first, as the panel does (ADR 0014), unless `--yes`.
 */
export const handBack = async (args: readonly string[]): Promise<number> => {
  const parsed = parse('hand-back', args);
  if (typeof parsed === 'number') return parsed;
  const call = ticketArgs('hand-back', parsed);
  if (typeof call === 'number') return call;
  const body = call.words.join(' ');
  if (!body.trim() && !parsed.yes) {
    process.stdout.write(`${HAND_BACK_WITHOUT_COMMENT}\n`);
    if (!isYes(await ask(`¿Devolver #${call.number} sin respuesta? [sí/no]`))) {
      process.stdout.write('\nNo he escrito nada en GitHub.\n');
      return 1;
    }
  }
  let result;
  try {
    result = await handTicketBack(
      await open(call.target, parsed.projectsDir),
      new Map(),
      call.number,
      body,
    );
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
  if (!result.ok) {
    console.error(result.problem);
    return 1;
  }
  process.stdout.write(
    body.trim()
      ? `Respuesta publicada y needs-decision quitada: #${call.number} vuelve a su agente.\n`
      : `needs-decision quitada: #${call.number} vuelve a su agente.\n`,
  );
  return 0;
};

/**
 * `conductor triage <project> <n> <label>`: puts one of the four triage labels on issue n
 * and removes needs-triage, as the panel does (ADR 0017). Picking the label is the decision,
 * so it asks for no confirmation.
 */
export const triage = async (args: readonly string[]): Promise<number> => {
  const parsed = parse('triage', args);
  if (typeof parsed === 'number') return parsed;
  const call = ticketArgs('triage', parsed);
  if (typeof call === 'number') return call;
  const [label, ...extra] = call.words;
  if (label === undefined || extra.length) {
    console.error(USAGES.triage);
    return 2;
  }
  let result;
  let project: Project;
  try {
    project = await open(call.target, parsed.projectsDir);
    result = await triageIssue(project, new Map(), call.number, label, '');
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
  if (!result.ok) {
    console.error(result.problem);
    return 1;
  }
  const put = conductor.triageLabelName(label as TriageLabel, project.config.readyLabel);
  process.stdout.write(`#${call.number} lleva ${put}, y ya no ${conductor.NEEDS_TRIAGE}.\n`);
  return 0;
};

/** Each of the panel's commands, by its name. */
export const main: Readonly<Record<PanelCommand, (args: readonly string[]) => Promise<number>>> = {
  status,
  answer,
  'hand-back': handBack,
  triage,
};
