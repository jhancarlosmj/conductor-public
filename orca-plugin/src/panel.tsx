// The Conductor's flow in one panel (jhancarlosmj/conductor#3): the board by state, a
// ticket's journal (the "registro del Conductor" the panel names), the sandbox runs going on
// with the end of their logs, the brake, the slots and the last tick. The board comes
// from the tracker; it is read again when a tick ends or a ticket's journal changes and
// once a minute, through a refresher that folds close requests into one read. The live
// part is followed with live.next, which answers as soon as a declared run's log, a lock
// or the tick log changes. Its actions are a person's comment on a ticket, from the
// ticket's conversation (src/conversation.tsx, ADR 0013), for a ticket in
// needs-decision, handing it back to its agent (ADR 0014), and the triage label a person
// picks for an issue that waits for triage, in its own tab (src/triage-view.tsx, ADR 0017);
// everything else only reads.
// The header says when the Conductor has stopped: its launchd job is not loaded, no tick
// ended in two intervals while tickets wait, or it holds pull requests back for want of
// Actions minutes (jhancarlosmj/conductor#47). Its header picks the project among those of
// the Conductor's checkout, and keeps the choice in the panel's own `projectConfig` setting
// (src/project-picker.tsx, ADR 0016, jhancarlosmj/conductor#48).
import {
  atom,
  Badge,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  KeyValue,
  Link,
  List,
  ListItem,
  Markdown,
  plugin,
  read,
  settings,
  RelativeTime,
  Row,
  Separator,
  set,
  Skeleton,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  update,
  type PanelContext,
} from 'orca';
import type {
  SandboxRun,
  Answer,
  Board,
  Card as TicketCard,
  Column,
  ColumnId,
  Live,
  ProjectChoice,
  ProjectListing,
  RunLog,
  RunText,
  TicketDetail,
} from './protocol.ts';
import {
  cardBadges,
  columnTitle,
  NO_TICKETS,
  OVERVIEW_TEXT,
  summaryText,
  TRIAGE_TEXT,
} from './panel-text.ts';
import {
  conversationDetailRead,
  ConversationView,
  conversationOpening,
  forgetConversations,
  forgetEveryConversation,
} from './conversation.tsx';
// Brings in the requests' declaration to Orca, which types each `plugin.request` below;
// it has no code, so the import leaves nothing in what Orca runs.
import type {} from './plugin-requests.ts';
import { excerpt } from './excerpt.ts';
import { firstProject, nextProjectEpoch, projectEpoch, shownProject } from './project-epoch.ts';
import { ProjectPicker, waitsForChoice } from './project-picker.tsx';
import { choose, isOpen } from './fold.ts';
import { WholeButton } from './whole.tsx';
import { reasonParts } from './reason.ts';
import { refresher, type Refresher } from './refresh.ts';
import { minutesProblem, minutesRead } from './minutes.ts';
import { stallOf, stallWord } from './stall.ts';
import { forgetTriage, TriageView } from './triage-view.tsx';
import { wait } from './wait.ts';

/** How long a request to read the board waits for others to fold into it. */
const BOARD_DEBOUNCE_MS = 2_000;
/** How often the board is read with nothing asking for it. */
const BOARD_EVERY_MS = 60_000;

/** The board the panel shows: the last read of the project now configured, or none yet. */
const board = atom<Board | null>(null);
/**
 * The last board read of each project, by its configuration's path, kept across runs of
 * the panel, so one that opens draws it at once, with when it was read, and swaps it for
 * the new read when that answers (jhancarlosmj/conductor#42). Closing Orca's sidebar closes
 * the panel, and an idle worker stops after a few minutes, so neither could keep it in
 * memory. Going back to a project in the picker draws its own last board the same way
 * (jhancarlosmj/conductor#48). Version 1 kept one board, with the path it was read for;
 * version 2 kept boards with no issues waiting for triage (jhancarlosmj/conductor#59), which
 * read as none until the next read.
 */
type LastBoards = Readonly<Record<string, Board>>;
const NO_TRIAGE: Board['triage'] = { labels: [], issues: [] };
const withTriage = (kept: Omit<Board, 'triage'> & { triage?: Board['triage'] }): Board => ({
  ...kept,
  triage: kept.triage ?? NO_TRIAGE,
});
const lastBoards = atom<LastBoards>(
  'lastProjectBoard',
  {},
  {
    persist: 'plugin',
    version: 3,
    migrate: (stored, fromVersion) => {
      if (fromVersion === 2) {
        const boards = (stored ?? {}) as unknown as Record<string, Omit<Board, 'triage'>>;
        return Object.fromEntries(
          Object.entries(boards).map(([path, kept]) => [path, withTriage(kept)]),
        );
      }
      const one = stored as { projectConfig?: unknown; board?: Omit<Board, 'triage'> } | null;
      return fromVersion === 1 && typeof one?.projectConfig === 'string' && one.board
        ? { [one.projectConfig]: withTriage(one.board) }
        : {};
    },
  },
);

/** The project configuration the worker reads the board for, as Settings has it now. */
const projectConfigNow = async (): Promise<string> =>
  String((await settings.get('projectConfig')) ?? '');
/** The project the panel shows, as Settings named it when the panel last looked. */
const chosen = atom('');
/** The projects of the Conductor's checkout, as the worker last listed them. */
const projects = atom<Answer<ProjectListing> | null>(null);
/**
 * Why the person's choice of a project could not be written to Settings. It stays until a
 * choice is written: no read of the board says anything of it.
 */
const saveProblem = atom<string | null>(null);
/**
 * The live view's wait for the project shown. Another project shown aborts it, which ends
 * the worker's wait, and the new project's starts at once, without waiting for it.
 */
let projectWait = new AbortController();
/** Set up with the panel: it ends every wait when the panel closes. */
let panelSignal: AbortSignal | null = null;
const boardProblem = atom<string | null>(null);
const loadingBoard = atom(false);
const live = atom<Live | null>(null);
const liveProblem = atom<string | null>(null);
const tab = atom('tab', 'board');
/**
 * Each board column the person opened or folded, by its id, kept across refreshes and runs of
 * the panel. A column missing from it follows `openByDefault`.
 */
const columnsOpen = atom<Partial<Record<ColumnId, boolean>>>(
  'boardColumnsOpen',
  {},
  { persist: 'plugin' },
);
const selected = atom<number | null>(null);
/**
 * The ticket last opened and the project it is of, kept across runs of the panel. Orca loads
 * the panel again when its files change, and keeps the tab but not `selected`: without this
 * the Ticket tab waited for ever for a ticket nobody was reading.
 */
const openTicket = atom<{ readonly project: string; readonly number: number } | null>(
  'openTicket',
  null,
  { persist: 'plugin' },
);
const detail = atom<TicketDetail | null>(null);
const detailProblem = atom<string | null>(null);
/**
 * Each run log the person unfolded, by its file name, which names its ticket too, and
 * what reading it last gave (jhancarlosmj/conductor#37).
 */
const runLogsOpen = atom<Partial<Record<string, boolean>>>({});
const runLogReads = atom<Record<string, Answer<RunText>>>({});
/**
 * Each run log the person asked to see whole, by its file name, rather than its notes
 * (jhancarlosmj/conductor#38). The live view and the detail share it.
 */
const wholeLogs = atom<Record<string, boolean>>({});
/**
 * Each ticket whose long reason for waiting the person asked to see whole, by its number
 * (jhancarlosmj/conductor#44). The reason comes above the comment box, so it is cut as the
 * conversation's comments are.
 */
const wholeReasons = atom<Record<number, boolean>>({});
/** Set up with the panel; until then a read goes straight to the worker. */
let boardReads: Refresher | null = null;

/** The column `number` shows in on `value`, or null when the board does not show it. */
const columnOf = (value: Board, number: number): ColumnId | null =>
  value.columns.find((column) => column.cards.some((card) => card.number === number))?.id ?? null;

async function loadBoard(): Promise<void> {
  set(loadingBoard, true);
  // The listing is the checkout's files alone: it is read with the board, so a project
  // added to projects/ shows within the minute.
  void loadProjects();
  const asked = await projectConfigNow();
  try {
    const answer = await plugin.request('board.get', undefined, { timeoutMs: 60_000 });
    // Another project was chosen while the worker read this one: its board is not this
    // project's, and the read that follows the choice brings the right one.
    if (asked !== (await projectConfigNow())) return;
    if (answer.ok) {
      const previous = read(board);
      set(board, answer.value);
      update(lastBoards, (kept) => ({ ...kept, [asked]: answer.value }));
      forgetConversations(
        new Set(answer.value.columns.flatMap((column) => column.cards.map((card) => card.number))),
      );
      set(boardProblem, null);
      // The detail takes its title and state from the board's listing: a person who moves
      // its ticket on GitHub moves no journal, so the board's read opens it again
      // (jhancarlosmj/conductor#36).
      const number = read(selected);
      if (number !== null && previous !== null) {
        const column = columnOf(answer.value, number);
        if (columnOf(previous, number) !== column) {
          // One that ended while it was open is let go; one opened when done stays.
          if (column === 'agent:done') releaseTicket();
          else void loadDetail(number);
        }
      }
    } else set(boardProblem, answer.problem);
  } catch (error) {
    if (asked === (await projectConfigNow())) set(boardProblem, (error as Error).message);
  } finally {
    set(loadingBoard, false);
  }
}

async function loadDetail(number: number): Promise<void> {
  const epoch = projectEpoch();
  try {
    const answer = await plugin.request('ticket.get', { number });
    if (read(selected) !== number || epoch !== projectEpoch()) return;
    if (answer.ok) {
      set(detail, answer.value);
      set(detailProblem, null);
      const { issue } = answer.value;
      conversationDetailRead(number, issue.ok && issue.value.state === 'needs-decision');
    } else set(detailProblem, answer.problem);
  } catch (error) {
    if (read(selected) !== number || epoch !== projectEpoch()) return;
    set(detailProblem, (error as Error).message);
  }
}

/** Reads a run log as it unfolds, never with the detail: a log may be long. */
async function loadRunLog(number: number, name: string): Promise<void> {
  const epoch = projectEpoch();
  let answer: Answer<RunText>;
  try {
    answer = await plugin.request('ticket.log', { number, name });
  } catch (error) {
    answer = { ok: false, problem: (error as Error).message };
  }
  if (epoch !== projectEpoch()) return;
  update(runLogReads, (previous) => ({ ...previous, [name]: answer }));
}

/**
 * Lists the projects of the checkout. With none chosen and exactly one there that loads,
 * the panel takes it, as a person would have; one that does not load is never written.
 */
async function loadProjects(): Promise<void> {
  let answer: Answer<ProjectListing>;
  try {
    answer = await plugin.request('projects.list');
  } catch (error) {
    answer = { ok: false, problem: (error as Error).message };
  }
  set(projects, answer);
  if (!answer.ok) return;
  const listed = answer.value.projects;
  // The boards of projects gone from the checkout are not kept for ever.
  const keep = new Set([await projectConfigNow(), ...listed.map((project) => project.path)]);
  if (Object.keys(read(lastBoards)).some((path) => !keep.has(path))) {
    update(lastBoards, (kept) =>
      Object.fromEntries(Object.entries(kept).filter(([path]) => keep.has(path))),
    );
  }
  const valid = listed.filter((project) => project.problem === null);
  const only = valid.length === 1 ? valid[0] : undefined;
  if (only && read(chosen) === '' && (await projectConfigNow()) === '') {
    await chooseProject(only.path);
  }
}

/**
 * The panel now shows the project at `path`: its last board read, if any, while its board is
 * read, and nothing of the last project's live view, ticket or problems.
 */
function showProject(path: string): void {
  if (path === read(chosen)) return;
  nextProjectEpoch(path);
  set(chosen, path);
  set(board, read(lastBoards)[path] ?? null);
  set(boardProblem, null);
  set(live, null);
  set(liveProblem, null);
  releaseTicket();
  // Everything kept by ticket number was the last project's tickets'.
  forgetEveryConversation();
  forgetTriage();
  set(runLogsOpen, {});
  set(runLogReads, {});
  set(wholeLogs, {});
  set(wholeReasons, {});
  followProject();
  readBoardNow();
}

/**
 * The person chose the project at `path` (ADR 0016). The panel writes it in its own
 * `projectConfig` setting first, so a refusal leaves the project shown as it was. It then
 * empties the tick log and the launchd job when Settings name them, since both are the last
 * project's: the tick log comes from the new project's name, and its job is the one
 * `conductor init` names for it.
 */
async function chooseProject(path: string): Promise<void> {
  try {
    if (path !== (await projectConfigNow())) {
      await settings.set('projectConfig', path);
      for (const key of ['tickLog', 'launchdLabel']) {
        if (String((await settings.get(key)) ?? '')) await settings.set(key, '');
      }
    }
    set(saveProblem, null);
  } catch (error) {
    set(saveProblem, (error as Error).message);
  }
  showProject(await projectConfigNow());
}

/**
 * What the picker says beside a project: for the one shown, from its board and live view;
 * for another, from its last board read and what the worker's listing read of its tick log
 * and its job.
 */
function projectNotice(project: ProjectChoice): string | null {
  const shown = project.path === read(chosen);
  const boardOf = shown ? read(board) : (read(lastBoards)[project.path] ?? null);
  const stall = stallOf(boardOf, shown ? read(live) : project, Date.now());
  return stallWord(boardOf?.brake.global ?? false, stall);
}

function open(number: number): void {
  set(openTicket, { project: shownProject(), number });
  set(tab, 'ticket');
  showTicket(number);
}

/** Reads the detail of `number` for the Ticket tab, whichever tab shows. */
function showTicket(number: number): void {
  const alreadyShown = read(selected) === number;
  if (!alreadyShown) set(detail, null);
  conversationOpening(number, alreadyShown);
  set(selected, number);
  void loadDetail(number);
}

/** Leaves the Ticket tab with no ticket, and shows the board to a person who was in it. */
function releaseTicket(): void {
  set(selected, null);
  set(openTicket, null);
  set(detail, null);
  set(detailProblem, null);
  if (read(tab) === 'ticket') set(tab, 'board');
}

/** Whether any ticket's journal changed, appeared or went between two live views. */
const journalsMoved = (previous: Live, next: Live): boolean => {
  const tickets = new Set([...Object.keys(previous.journals), ...Object.keys(next.journals)]);
  return [...tickets].some((key) => previous.journals[Number(key)] !== next.journals[Number(key)]);
};

/** Follows the live view while the panel is open; a tick or a journal change reloads the rest. */
async function follow(signal: AbortSignal): Promise<void> {
  let after: string | null = null;
  while (!signal.aborted) {
    try {
      const answer: Answer<Live> = await plugin.request(
        'live.next',
        { after },
        { signal, timeoutMs: 60_000 },
      );
      // A wait begun for the last project answers with its view: the new project's own
      // wait has begun meanwhile.
      if (signal.aborted) return;
      if (!answer.ok) {
        set(liveProblem, answer.problem);
        await wait(5_000, signal);
        continue;
      }
      const previous = read(live);
      set(live, answer.value);
      set(liveProblem, null);
      after = answer.value.version;
      if (previous !== null) {
        const next = answer.value;
        // A tick that ended, or any ticket's journal, may have moved the board; only the
        // open ticket's own journal moves its detail (jhancarlosmj/conductor#35).
        if (previous.lastTick?.at !== next.lastTick?.at || journalsMoved(previous, next)) {
          boardReads?.request();
        }
        const number = read(selected);
        if (number !== null && previous.journals[number] !== next.journals[number]) {
          void loadDetail(number);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      // A worker that took too long, or restarted, has nothing to report: ask again.
      const code = (error as { code?: string }).code;
      if (code === 'timeout' || code === 'unavailable') {
        await wait(1_000, signal);
        continue;
      }
      set(liveProblem, (error as Error).message);
      await wait(5_000, signal);
    }
  }
}

export function setup(ctx: PanelContext): void {
  void projectConfigNow().then((projectConfig) => {
    firstProject(projectConfig);
    set(chosen, projectConfig);
    const cached = read(lastBoards)[projectConfig];
    if (read(board) === null && cached) set(board, cached);
    const kept = read(openTicket);
    if (kept?.project !== projectConfig || read(selected) !== null) return;
    // A ticket already done is not opened again: nobody waits for anything of it.
    if (cached && columnOf(cached, kept.number) === 'agent:done') releaseTicket();
    else showTicket(kept.number);
  });
  // Another project configured, in the picker or in Settings: its own last board shows
  // while its board is read, never the last project's.
  const watch = settings.onDidChange((change) => {
    if (change.key !== 'projectConfig') return;
    void projectConfigNow().then(showProject);
  });
  ctx.signal.addEventListener('abort', () => watch.dispose());
  boardReads = refresher({
    load: loadBoard,
    debounceMs: BOARD_DEBOUNCE_MS,
    everyMs: BOARD_EVERY_MS,
    signal: ctx.signal,
  });
  void boardReads.now();
  panelSignal = ctx.signal;
  followProject();
}

/** Follows the live view of the project shown, ending the wait for the last one. */
function followProject(): void {
  projectWait.abort();
  projectWait = new AbortController();
  if (panelSignal) void follow(AbortSignal.any([panelSignal, projectWait.signal]));
}

const readBoardNow = () => void (boardReads ? boardReads.now() : loadBoard());

/**
 * Reads the board again after a triage (ADR 0017), whatever its result. A read that fails
 * says so on the board.
 */
async function readAfterTriage(): Promise<void> {
  try {
    await (boardReads ? boardReads.now() : loadBoard());
  } catch {
    // The board's own read shows what kept it from answering.
  }
}

/**
 * What a hand-back may have moved (jhancarlosmj/conductor#40): the board first, since the
 * worker takes the detail's state from the board's last listing, then the detail.
 */
/**
 * Reads the board and the detail again after a hand-back. A board read that fails says so
 * on the board and still lets the detail be read, and nothing is left unhandled.
 */
async function readAfterHandBack(number: number): Promise<void> {
  try {
    await (boardReads ? boardReads.now() : loadBoard());
  } catch {
    // The board's own read shows what kept it from answering.
  }
  await loadDetail(number);
}

function TicketBadges({ card }: { card: TicketCard }) {
  return (
    <Row gap="xs" wrap>
      {cardBadges(card).map((badge) => (
        <Badge key={badge.text} tone={badge.tone}>
          {badge.text}
        </Badge>
      ))}
    </Row>
  );
}

function TicketItem({ card }: { card: TicketCard }) {
  return (
    <ListItem title={`#${card.number} ${card.title}`} onPress={() => open(card.number)}>
      <Stack gap="xs">
        <TicketBadges card={card} />
        <Text muted size="xs">
          <Code>{card.branch}</Code>
          {card.since === null ? null : (
            <Text muted size="xs">
              {' · en esta columna desde '}
              <RelativeTime at={card.since} format="duration" muted />
            </Text>
          )}
        </Text>
      </Stack>
    </ListItem>
  );
}

/** A column the person never opened or folded: open with tickets, unless it holds the done ones. */
const openByDefault = (column: Column): boolean =>
  column.cards.length > 0 && column.id !== 'agent:done';

function BoardView({ value }: { value: Board }) {
  return (
    <Stack gap="sm">
      {value.columns.map((column) => (
        <Collapsible
          key={column.id}
          title={`${columnTitle(column.id)} (${column.cards.length})`}
          description={column.id === 'agent:done' ? 'Todos, el último cerrado primero' : undefined}
          open={isOpen(columnsOpen, column.id, openByDefault(column))}
          onChange={(opened) => choose(columnsOpen, column.id, opened)}
        >
          {!column.cards.length ? null : column.id === 'agent:done' ? (
            <DoneTable cards={column.cards} />
          ) : (
            <List label={columnTitle(column.id)}>
              {column.cards.map((card) => (
                <TicketItem key={`${column.id}-${card.number}`} card={card} />
              ))}
            </List>
          )}
          {column.cards.length ? null : (
            <Text muted size="sm">
              {NO_TICKETS}
            </Text>
          )}
        </Collapsible>
      ))}
    </Stack>
  );
}

/** Done tickets in one table, which draws only the rows in view, however many there are. */
function DoneTable({ cards }: { cards: readonly TicketCard[] }) {
  return (
    <Table
      label={columnTitle('agent:done')}
      columns={[
        { key: 'number', label: '#', width: 'xs' },
        { key: 'title', label: 'Ticket' },
        { key: 'since', label: 'Hecho', width: 'sm', hideBelow: 'sm' },
      ]}
      rows={cards.map((card) => ({
        key: String(card.number),
        cells: {
          number: card.number,
          title: card.title,
          since: card.since === null ? null : { type: 'relative', at: card.since },
        },
      }))}
      maxHeight="md"
      onRowAction={({ key }) => open(Number(key))}
    />
  );
}

/** What each role's sandbox run is, as its card names it; a new role fails the type check here. */
const RUN_TITLES: { readonly [R in SandboxRun['role']]: (run: SandboxRun) => string } = {
  agent: () => 'agente',
  reviewer: (run) => `revisor ${run.reviewer ?? ''}`.trimEnd(),
  triage: () => 'triaje',
  'walk-stack': () => 'recorrido de pantallas: la pila',
  'walk-harness': () => 'recorrido de pantallas: el arnés',
  'store-fill': () => 'relleno del store',
  'hooks-check': () => 'comprobación de los git hooks',
};

/** What a sandbox run is, as its card names it. */
const runTitle = (run: SandboxRun): string =>
  `${run.ticket === null ? '' : `#${run.ticket} · `}${RUN_TITLES[run.role](run)}`;

/**
 * A run's notes, what its agent or reviewer told, with a switch to its whole log; a run
 * with no notes, as one from before them, shows its log (jhancarlosmj/conductor#38).
 */
function RunTextView({ name, text, empty }: { name: string; text: RunText; empty: string }) {
  const log = <CodeView code={text.log || empty} label={name} wrap maxHeight="md" />;
  if (text.notes === null) {
    return (
      <Stack gap="xs">
        <Text muted size="xs">
          Este run aún no ha contado nada en sus notas: se ve el log entero.
        </Text>
        {log}
      </Stack>
    );
  }
  const whole = read(wholeLogs)[name] ?? false;
  return (
    <Stack gap="xs">
      <Switch
        key={`whole-log:${name}`}
        label="Ver todo el log"
        checked={whole}
        onChange={(checked) => update(wholeLogs, (previous) => ({ ...previous, [name]: checked }))}
      />
      {whole ? (
        log
      ) : (
        <CodeView
          code={text.notes || '(no ha contado nada todavía)'}
          label={`Notas · ${name}`}
          wrap
          maxHeight="md"
        />
      )}
    </Stack>
  );
}

function SandboxRunView({ run }: { run: SandboxRun }) {
  return (
    <Card title={runTitle(run)}>
      <Stack gap="xs">
        <Text muted size="xs">
          <Code>{run.sha.slice(0, 12)}</Code>
          {' · empezó '}
          <RelativeTime at={Date.parse(run.startedAt)} muted />
          {run.log === null ? null : ' · última línea '}
          {run.log === null ? null : <RelativeTime at={run.updatedAt} muted />}
        </Text>
        {run.sessionId ? (
          <Text muted size="xs">
            Sesión en el registro del Conductor: <Code>{run.sessionId}</Code>
          </Text>
        ) : null}
        {run.log === null ? (
          <Text muted size="xs">
            sin log
          </Text>
        ) : (
          <RunTextView
            name={run.log}
            text={{ log: run.tail, notes: run.notes }}
            empty="(sin salida todavía)"
          />
        )}
      </Stack>
    </Card>
  );
}

function SandboxRunsView({ value }: { value: Live }) {
  if (!value.runs.length) {
    return (
      <EmptyState
        icon="agent"
        title="Ningún sandbox en marcha"
        description="Ningún tick corre un sandbox ahora."
      />
    );
  }
  return (
    <Stack gap="sm">
      {value.runs.map((run) => (
        <SandboxRunView
          key={`${run.role}:${run.ticket}:${run.reviewer}:${run.startedAt}`}
          run={run}
        />
      ))}
    </Stack>
  );
}

const runLogTitle = (log: RunLog): string =>
  log.role === 'agent'
    ? 'Log del agente'
    : `Log del revisor ${log.reviewer} · ${log.sha.slice(0, 12)}`;

/** The logs of the ticket's runs, folded; each one is read as it unfolds. */
function RunLogsView({ number, logs }: { number: number; logs: readonly RunLog[] }) {
  if (!logs.length) return null;
  const reads = read(runLogReads);
  return (
    <Stack gap="xs">
      <Heading level={3}>Logs del agente y los revisores</Heading>
      {logs.map((log) => {
        const shown = reads[log.name];
        return (
          <Collapsible
            key={log.name}
            title={runLogTitle(log)}
            description="Lo último que escribió"
            open={isOpen(runLogsOpen, log.name, false)}
            onChange={(unfolded) => {
              choose(runLogsOpen, log.name, unfolded);
              if (unfolded) void loadRunLog(number, log.name);
            }}
          >
            {shown === undefined ? (
              <Skeleton lines={3} label="Leyendo el log" />
            ) : shown.ok ? (
              <RunTextView name={log.name} text={shown.value} empty="(sin salida)" />
            ) : (
              <Callout tone="danger" title="No se pudo leer el log">
                <Text>{shown.problem}</Text>
              </Callout>
            )}
          </Collapsible>
        );
      })}
    </Stack>
  );
}

/** Why the ticket waits for a decision: the prose as Markdown, each command and path list as code. */
/** Why the ticket waits, cut to its beginning when long, with a button to show it whole. */
function ReasonView({ number, text }: { number: number; text: string }) {
  const cut = excerpt(text);
  const whole = cut === null || (read(wholeReasons)[number] ?? false);
  return (
    <Stack gap="xs">
      {reasonParts(whole ? text : cut).map((part, index) =>
        part.kind === 'code' ? (
          <CodeView key={`${index}`} code={part.code} wrap maxHeight="sm" />
        ) : (
          <Markdown key={`${index}`} content={part.text} />
        ),
      )}
      {cut === null ? null : (
        <WholeButton
          whole={whole}
          onPress={() => update(wholeReasons, (previous) => ({ ...previous, [number]: !whole }))}
        />
      )}
    </Stack>
  );
}

/** What the tracker says of the ticket: its title, its state and, in needs-decision, why. */
function IssueView({ number, issue }: { number: number; issue: TicketDetail['issue'] }) {
  if (!issue.ok) {
    return (
      <Callout tone="warning" title="No se pudo leer el ticket en el tracker">
        <Text>{issue.problem}</Text>
      </Callout>
    );
  }
  const { title, state, conflict, decisionReason } = issue.value;
  return (
    <Stack gap="xs">
      <Text weight="medium">{title}</Text>
      <Row gap="xs" wrap>
        {conflict ? (
          <Badge tone="danger">en conflicto: {conflict.join(' + ')}</Badge>
        ) : (
          <Badge tone={state === 'needs-decision' ? 'warning' : 'neutral'}>
            {state ?? 'sin estado'}
          </Badge>
        )}
      </Row>
      {state === 'needs-decision' ? (
        <Callout tone="warning" title="Por qué espera una decisión">
          {decisionReason === null ? (
            <Text muted>El Conductor no dejó escrito el motivo en el ticket.</Text>
          ) : (
            <ReasonView number={number} text={decisionReason} />
          )}
        </Callout>
      ) : null}
    </Stack>
  );
}

function DetailView({ value }: { value: TicketDetail }) {
  return (
    <Stack gap="sm">
      <Row gap="sm" wrap>
        <Link href={value.url}>{`Issue #${value.number}`}</Link>
        {value.pullRequest ? (
          <Link href={value.pullRequest.url}>{`PR #${value.pullRequest.number}`}</Link>
        ) : null}
      </Row>
      <IssueView number={value.number} issue={value.issue} />
      <ConversationView
        number={value.number}
        url={value.url}
        afterHandBack={
          value.issue.ok && value.issue.value.state === 'needs-decision'
            ? () => readAfterHandBack(value.number)
            : null
        }
      />
      <KeyValue
        items={[
          { label: 'Rama', value: value.branch ?? '—' },
          { label: 'Sesión', value: value.sessionId ?? '—' },
          {
            label: 'Fallos seguidos',
            value: `${value.failures} de ${value.maxFailures}`,
            tone: value.failures ? 'danger' : undefined,
          },
        ]}
      />
      {value.problem ? (
        <Callout tone="danger" title="El registro del Conductor se deja de leer aquí">
          <Text>{value.problem}</Text>
        </Callout>
      ) : null}
      {value.entries.length ? (
        value.entries.map((entry, index) => (
          <Card key={`${index}`}>
            <Stack gap="xs">
              <Row gap="xs" wrap>
                <Badge tone={entry.tone}>{entry.title}</Badge>
                {entry.sha ? <Code>{entry.sha.slice(0, 12)}</Code> : null}
                <Text muted size="xs">
                  {entry.at === null ? (
                    'sin hora (registro anterior al log de eventos)'
                  ) : (
                    <RelativeTime at={Date.parse(entry.at)} muted />
                  )}
                </Text>
              </Row>
              {entry.details.map((line, lineIndex) => (
                <Text key={`${lineIndex}`} size="sm">
                  {line}
                </Text>
              ))}
            </Stack>
          </Card>
        ))
      ) : (
        <EmptyState
          icon="book"
          title="Sin registro del Conductor"
          description="El Conductor no ha trabajado este ticket."
        />
      )}
      <RunLogsView number={value.number} logs={value.logs} />
    </Stack>
  );
}

/** The tickets of `numbers` as the text names them: #5, #5 y #9, or #5, #7 y #9. */
const ticketList = (numbers: readonly number[]): string => {
  const names = numbers.map((number) => `#${number}`);
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} y ${names.at(-1)}`;
};

/**
 * The host's slots, when the host has a cap (jhancarlosmj/conductor#51). With every one
 * held while the project still has a free slot, a ready ticket waits for the host, not
 * for its project, and the badge says so.
 */
const hostSlotsBadge = ({ slots, hostSlots }: Live) => {
  if (!hostSlots) return null;
  const full = hostSlots.used >= hostSlots.cap;
  if (full && slots.used < slots.cap) {
    return (
      <Badge tone="warning">
        {`Esperando hueco de la máquina: ${hostSlots.used} de ${hostSlots.cap} ocupados`}
      </Badge>
    );
  }
  return (
    <Badge tone={full ? 'warning' : 'neutral'}>
      {`Huecos de la máquina: ${hostSlots.used} de ${hostSlots.cap}`}
    </Badge>
  );
};

/** How long `seconds` is, as a person says it. */
const spanOf = (seconds: number): string =>
  seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;

/**
 * What each notice of a Conductor with no ticks adds when its job is an old one, loaded or
 * not (jhancarlosmj/conductor#78): loading it would start no tick either.
 */
function OldJob({ label, project }: { label: string; project: string | null }) {
  return (
    <Text>
      {`El job ${label} es antiguo: ejecuta src/main.ts de un checkout, no el ejecutable conductor, y así no corre ningún tick aunque esté cargado. En una terminal, `}
      <Code>{`conductor doctor ${project ?? '<proyecto>'}`}</Code>
      {' dice cómo arreglarlo. Este panel no cambia el job.'}
    </Text>
  );
}

/**
 * Why the Conductor is not doing what it would, in the header: launchd does not have its
 * job, no tick has ended in two intervals with tickets waiting, or it holds pull requests
 * back for the Actions minutes (jhancarlosmj/conductor#47).
 */
function StopNotices({
  boardValue,
  liveValue,
}: {
  boardValue: Board | null;
  liveValue: Live | null;
}) {
  const stall = stallOf(boardValue, liveValue, Date.now());
  const tick = liveValue?.lastTick ?? null;
  const oldJob = liveValue?.launchd?.oldJob ? (
    <OldJob label={liveValue.launchd.label} project={boardValue?.project ?? null} />
  ) : null;
  const minutes = minutesRead(tick);
  const held = tick?.heldForMinutes ?? [];
  const waiting = held.length
    ? `${ticketList(held)} ${held.length === 1 ? 'espera' : 'esperan'} en agent:review con su GO, sin subir la rama ni abrir la PR.`
    : 'El último tick no tenía ninguna PR que abrir; la próxima esperará en agent:review con su GO.';
  return (
    <>
      {stall?.kind === 'unloaded' && stall.braked ? (
        <Callout
          tone="warning"
          icon="pause"
          title="El Conductor está frenado y launchd no tiene su job"
        >
          <Text>
            {`El freno global lo para, y además el job ${stall.label} no está cargado: al quitar el freno no correrá ningún tick hasta que se cargue. Este panel no lo carga.`}
          </Text>
          {oldJob}
        </Callout>
      ) : stall?.kind === 'unloaded' ? (
        <Callout tone="danger" icon="pause" title="launchd no tiene cargado el job del Conductor">
          <Text>
            {`El job ${stall.label} no está cargado: no corre ningún tick, así que el Conductor no lanza, revisa ni fusiona nada hasta que se cargue. Este panel no lo carga.`}
          </Text>
          {oldJob}
        </Callout>
      ) : stall?.kind === 'silent' ? (
        <Callout tone="warning" title="El Conductor no hace ticks">
          <Text>
            {stall.at === null ? (
              'El registro no tiene ningún tick terminado, y hay tickets que esperan al Conductor sin ningún tick en marcha.'
            ) : (
              <>
                {'El último tick terminó '}
                <RelativeTime at={stall.at} />
                {`, hace más de dos intervalos (uno cada ${spanOf(stall.intervalSeconds)}), y hay tickets que esperan al Conductor sin ningún tick en marcha.`}
              </>
            )}
          </Text>
          {oldJob}
        </Callout>
      ) : null}
      {minutes && (tick?.actionsMinutesShort || held.length) ? (
        <Callout tone="warning" title="El Conductor no abre PRs: faltan minutos de Actions">
          <Text>
            {`Usados ${minutes.used} de ${minutes.budget} minutos este mes, con una reserva de ${minutes.reserve}. ${waiting} Los agentes, los recorridos y los revisores siguen.`}
          </Text>
        </Callout>
      ) : null}
    </>
  );
}

function Overview({ boardValue, liveValue }: { boardValue: Board | null; liveValue: Live | null }) {
  const tick = liveValue?.lastTick ?? null;
  return (
    <Stack gap="xs">
      {boardValue?.brake.global ? (
        <Callout tone="danger" icon="pause" title={OVERVIEW_TEXT.brakeOn}>
          <Text>
            <Link
              href={boardValue.brake.pinnedIssue.url}
            >{`#${boardValue.brake.pinnedIssue.number}`}</Link>{' '}
            {OVERVIEW_TEXT.brakeStops}
          </Text>
        </Callout>
      ) : boardValue ? (
        <Text muted size="xs">
          {`${OVERVIEW_TEXT.noBrake} (`}
          <Link
            href={boardValue.brake.pinnedIssue.url}
          >{`#${boardValue.brake.pinnedIssue.number}`}</Link>
          )
        </Text>
      ) : null}
      {liveValue ? (
        <Row gap="xs" wrap>
          <Badge tone={liveValue.slots.used >= liveValue.slots.cap ? 'warning' : 'neutral'}>
            {`Huecos ocupados: ${liveValue.slots.used} de ${liveValue.slots.cap}`}
          </Badge>
          {hostSlotsBadge(liveValue)}
          {tick?.running ? <Badge tone="accent">{OVERVIEW_TEXT.tickRunning}</Badge> : null}
          {minutesRead(tick) ? (
            <Badge tone={tick?.actionsMinutesShort ? 'danger' : 'neutral'}>
              {`Minutos de Actions: ${minutesRead(tick)?.used} de ${minutesRead(tick)?.budget}`}
            </Badge>
          ) : minutesProblem(tick) !== null ? (
            <Badge tone="warning">Minutos de Actions sin leer</Badge>
          ) : null}
        </Row>
      ) : null}
      {minutesProblem(tick) !== null ? (
        <Text muted size="xs">
          {`El último tick no pudo leer los minutos de Actions y abre las PRs como siempre: ${minutesProblem(tick)}`}
        </Text>
      ) : null}
      {tick ? (
        <Stack gap="xs">
          <Text size="sm" weight="medium">
            {tick.at === null ? (
              OVERVIEW_TEXT.noTickEnded
            ) : (
              <>
                {`${OVERVIEW_TEXT.lastTickEnded} `}
                <RelativeTime at={tick.at} muted />
              </>
            )}
          </Text>
          {tick.summary.length ? (
            <CodeView
              code={summaryText(tick, boardValue)}
              label="Lo que movió el último tick"
              wrap
              maxHeight="sm"
            />
          ) : null}
          {tick.progress.length ? (
            <CodeView
              code={tick.progress.join('\n')}
              // Lines with no summary after them are a tick at work only while one runs:
              // a tick that died part way left them too (jhancarlosmj/conductor#43).
              label={tick.running ? 'El tick en curso' : 'Después del último resumen'}
              wrap
              maxHeight="sm"
            />
          ) : null}
        </Stack>
      ) : liveValue ? (
        <Text muted size="xs">
          {OVERVIEW_TEXT.noTickLog}
        </Text>
      ) : null}
    </Stack>
  );
}

export default function Panel() {
  const boardValue = read(board);
  const liveValue = read(live);
  const number = read(selected);
  const detailValue = read(detail);
  const boardError = read(boardProblem);
  const detailError = read(detailProblem);
  const listing = read(projects);
  const project = read(chosen);
  // The tab outlives a reload of the panel; with no ticket to show in it, the board shows.
  const shownTab = number === null && read(tab) === 'ticket' ? 'board' : read(tab);
  // With none chosen, the picker says what to do, and the worker's «Falta el proyecto» is
  // no news.
  const choosing = waitsForChoice(listing, project);
  const problem = choosing ? null : boardError;
  const liveError = choosing ? null : read(liveProblem);
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>{boardValue ? `Conductor · ${boardValue.project}` : 'Conductor'}</Heading>
        <IconButton
          icon="refresh"
          label="Leer de nuevo"
          disabled={read(loadingBoard)}
          onPress={readBoardNow}
        />
      </Row>
      <ProjectPicker
        listing={listing}
        chosen={project}
        notice={projectNotice}
        onChoose={(path) => void chooseProject(path)}
      />
      {read(saveProblem) ? (
        <Callout tone="danger" title="No se pudo guardar el proyecto">
          <Text>{`Settings no guardó el proyecto elegido: ${read(saveProblem)}`}</Text>
        </Callout>
      ) : null}
      {boardValue ? (
        <Row gap="xs" wrap>
          <Text muted size="xs">
            {'Tablero leído '}
            <RelativeTime key="board-read-at" at={boardValue.readAt} muted />
          </Text>
          {read(loadingBoard) ? <Badge tone="accent">Actualizando el tablero…</Badge> : null}
        </Row>
      ) : null}
      {problem ? (
        <Callout tone="danger" title="No se pudo leer el proyecto">
          <Text>{problem}</Text>
        </Callout>
      ) : null}
      {liveValue?.codeChanged ? (
        <Callout tone="warning" title="El código del Conductor cambió">
          <Text>
            El complemento sigue con el que cargó al arrancar. Reinícialo para leer con el nuevo:
          </Text>
          <Code block>orca plugin restart local.conductor-flow</Code>
        </Callout>
      ) : null}
      {liveError && !problem ? (
        <Callout tone="warning" title="No se pudo seguir el clon">
          <Text>{liveError}</Text>
        </Callout>
      ) : null}
      <StopNotices boardValue={boardValue} liveValue={liveValue} />
      <Overview boardValue={boardValue} liveValue={liveValue} />
      <Separator />
      <Tabs label="Vista" value={shownTab} onChange={(value) => set(tab, value)}>
        <Tab value="board" label="Tablero" icon="layers">
          {boardValue ? (
            <BoardView value={boardValue} />
          ) : problem || choosing ? null : (
            <Skeleton lines={6} label="Leyendo el tracker" />
          )}
        </Tab>
        <Tab
          value="triage"
          label={TRIAGE_TEXT.title(boardValue?.triage.issues.length ?? 0)}
          icon="flag"
        >
          {boardValue ? (
            <TriageView value={boardValue.triage} afterwards={readAfterTriage} />
          ) : problem || choosing ? null : (
            <Skeleton lines={3} label="Leyendo el tracker" />
          )}
        </Tab>
        <Tab value="agents" label={`Agentes (${liveValue?.runs.length ?? 0})`} icon="agent">
          {liveValue ? (
            <SandboxRunsView value={liveValue} />
          ) : (
            <Skeleton lines={3} label="Leyendo el clon" />
          )}
        </Tab>
        <Tab
          value="ticket"
          label={number === null ? 'Ticket' : `Ticket #${number}`}
          icon="file-text"
          disabled={number === null}
        >
          {detailError ? (
            <Callout tone="danger" title="No se pudo leer el registro del Conductor">
              <Text>{detailError}</Text>
            </Callout>
          ) : detailValue ? (
            <DetailView value={detailValue} />
          ) : (
            <Skeleton lines={4} label="Leyendo el registro del Conductor" />
          )}
        </Tab>
      </Tabs>
    </Stack>
  );
}
