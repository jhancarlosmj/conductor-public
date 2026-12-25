// The worker of the Conductor panel (jhancarlosmj/conductor#3): it answers the panel with
// what it reads of one Conductor project, named in Settings by its configuration file. It loads the Conductor's code from the
// checkout that holds that file (src/conductor.ts), reads the tracker with the
// Conductor's GitHubIssues through a `gh` that refuses writes (src/github.ts) and the
// clone's files (src/clone.ts). It writes three things, each through a writer of its own that
// knows a single `gh` command: a person's comment on a ticket (src/comment.ts, ADR 0013),
// the removal of needs-decision that hands a ticket back (src/hand-back.ts, ADR 0014), and
// the triage label a person picks for an issue that waits for triage (src/triage.ts,
// ADR 0017). The board and the three writes are answered by src/requests.ts, which needs no
// Orca, so the core's `conductor status|answer|hand-back|triage` run the same code (ADR 0022).
// When Settings names the Conductor's launchd job, it reads that job with
// `launchctl print` alone (src/launchd.ts), and never loads or unloads it.
// It also lists the projects of the Conductor's checkout for the panel's picker, loading
// each configuration only to say whether it is valid (src/projects.ts,
// jhancarlosmj/conductor#48).
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { OrcaWorkerApi } from 'orca/worker';
import type { Issue } from '#conductor/panel-reads.ts';
import { issueLink, pullRequestLink } from './board.ts';
import { journalReader } from './clone.ts';
import { codeChanged, loadConductor, type Conductor } from './conductor.ts';
import { ghPath, LabelChanges } from './github.ts';
import { cachedLaunchd, readLaunchdJob } from './launchd.ts';
import { liveVersion, readLive, type LiveSources } from './live.ts';
import { listProjects } from './projects.ts';
import type {
  Conversation,
  HandBackAnswer,
  Live,
  LoadedCode,
  Post,
  TicketDetail,
  TicketIssue,
  TriageAnswer,
} from './protocol.ts';
import {
  answer,
  checkOnBoard,
  handBack,
  jobLabel,
  openProject,
  postComment,
  readBoard,
  triageIssue,
  type Listings,
  type Project,
} from './requests.ts';
// Brings in the requests' declaration to Orca, which types each `orca.panels.handle` below;
// it has no code, so the import leaves nothing in what Orca runs.
import type {} from './plugin-requests.ts';
import { readRunLog, ticketLogs } from './run-logs.ts';
import { timeline } from './timeline.ts';
import { wait } from './wait.ts';

/** How long live.next waits for a change before it answers with the same view. */
const LIVE_WAIT_MS = 25_000;
const LIVE_POLL_MS = 1_000;
/** How long what launchd said of the job is kept before it is asked again. */
const LAUNCHD_READ_EVERY_MS = 30_000;

/**
 * What the worker reaches of its host: the handlers it registers and the settings it reads.
 * Orca gives it all of OrcaWorkerApi; `conductor panel` gives it these two (ADR 0022).
 */
export type WorkerHost = {
  readonly panels: Pick<OrcaWorkerApi['panels'], 'handle'>;
  readonly settings: Pick<OrcaWorkerApi['settings'], 'get'>;
};

const text = async (orca: WorkerHost, key: string): Promise<string> => {
  const value = await orca.settings.get(key);
  return typeof value === 'string' ? value.trim() : '';
};

/** The checkout this panel ships in, two folders above this file. */
const OWN_CHECKOUT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

/**
 * The Conductor's checkout whose code the panel loads: `conductorPath`, or the one the panel
 * ships in. A project's JSON lives outside any checkout (jhancarlosmj/conductor#69), so its
 * path says nothing of where the code is.
 */
const checkoutOf = (conductorPath: string): string => conductorPath || OWN_CHECKOUT;

/** The host's folder Settings name, else ~/.conductor. */
const hostDirOf = async (orca: WorkerHost, conductor: Conductor): Promise<string> =>
  (await text(orca, 'hostDir')) || conductor.hostFolder(homedir());

/** The Conductor's code in `root`, or why it could not be loaded. */
const conductorAt = async (root: string): Promise<Conductor> => {
  try {
    return await loadConductor(root);
  } catch (error) {
    throw new Error(
      `No se pudo cargar el código del Conductor en ${root}/src: ${(error as Error).message}. Pon su checkout en «Checkout del Conductor», en los ajustes del complemento.`,
      { cause: error },
    );
  }
};

/**
 * The project Settings name, with the Conductor that runs it. With `shown`, the project the
 * panel showed as a person wrote, it is refused when Settings name another: a comment
 * written on one project's ticket never lands on another's of the same number (#48).
 */
const project = async (orca: WorkerHost, shown?: string): Promise<Project> => {
  const configPath = await text(orca, 'projectConfig');
  if (shown !== undefined && shown !== configPath) {
    throw new Error(
      'El proyecto cambió mientras se enviaba: no se ha escrito nada. Vuelve a escribirlo en el ticket del proyecto que se muestra ahora.',
    );
  }
  if (!configPath) {
    throw new Error(
      'Falta el proyecto: elígelo en la cabecera del panel, o pon la ruta de su projects/<proyecto>.json en los ajustes del complemento.',
    );
  }
  const conductor = await conductorAt(checkoutOf(await text(orca, 'conductorPath')));
  return openProject({
    conductor,
    configPath,
    tickLog: await text(orca, 'tickLog'),
    ghPath: ghPath(await text(orca, 'ghPath')),
    hostDir: await hostDirOf(orca, conductor),
    launchdLabel: await text(orca, 'launchdLabel'),
  });
};

/** What launchd says of each job, by its label, each asked at most every LAUNCHD_READ_EVERY_MS. */
type LaunchdReads = Map<string, NonNullable<LiveSources['launchd']>>;

/** What launchd says of job `label`, asked at most every LAUNCHD_READ_EVERY_MS. */
const launchdReader = (launchd: LaunchdReads, conductor: Conductor, label: string) => {
  let read = launchd.get(label);
  if (!read) {
    const uid = process.getuid?.() ?? 0;
    read = cachedLaunchd(LAUNCHD_READ_EVERY_MS, () => readLaunchdJob(label, uid, conductor));
    launchd.set(label, read);
  }
  return read;
};

/** The live view's sources for `project_`, with its launchd job when it has one. */
const liveSources = (project_: Project, launchd: LaunchdReads): LiveSources =>
  project_.launchdLabel
    ? { ...project_, launchd: launchdReader(launchd, project_.conductor, project_.launchdLabel) }
    : project_;

/** What the detail shows of `issue`, with `decisionReason` for one in needs-decision. */
const ticketIssue = (
  conductor: Conductor,
  issue: Issue,
  decisionReason: string | null,
): TicketIssue => {
  const conflicted = conductor.isConflict(issue.state);
  return {
    title: issue.title,
    state: conflicted ? null : issue.state,
    conflict: conflicted ? issue.state.conflict : null,
    decisionReason,
  };
};

/**
 * The ticket on the tracker and, in needs-decision, why: the comment the Conductor wrote
 * when it moved the ticket there. The journal does not keep that reason, only the comment
 * of the move does. The thread is read only for a ticket in needs-decision, the one whose
 * detail shows it (jhancarlosmj/conductor#36).
 */
const readIssue = async (
  { conductor, config, hostDir, issues, timelines }: Project,
  listed: ReadonlyMap<number, Issue> | undefined,
  number: number,
): Promise<TicketIssue> => {
  const issue = listed?.get(number) ?? (await issues.view(number));
  if (issue.state !== 'needs-decision') return ticketIssue(conductor, issue, null);
  const thread = await issues.viewThread(number);
  // A person may have moved it since the board's read: the thread's labels are the newer.
  if (thread.state !== 'needs-decision') return ticketIssue(conductor, thread, null);
  // The move labels the ticket, then comments: only a comment of the Conductor's written
  // since its state last changed says why it waits. An older one is the reason of another
  // move, or the launch; a label a person put by hand has none.
  const since = (await timelines.lastLabelChange([number], conductor.TICKET_STATES)).get(number);
  // Told apart as the tick tells them (jhancarlosmj/conductor#63).
  const authors = await conductor.readConductorAuthors(hostDir, config);
  const fromConductor = thread.comments
    .filter((comment) => since === undefined || Date.parse(comment.createdAt) >= since)
    .map((comment) =>
      conductor.conductorComment(
        { author: comment.author?.login ?? '', body: comment.body, createdAt: comment.createdAt },
        authors,
      ),
    )
    .filter((comment) => comment.fromConductor);
  return ticketIssue(conductor, thread, fromConductor.at(-1)?.body ?? null);
};

/**
 * The ticket's record as the detail shows it, and the logs of its sandbox runs. It reads
 * only the clone, so reading a log through it never asks the tracker.
 */
const readRecord = async ({ conductor, config }: Project, number: number) => {
  const events = await journalReader(conductor, config.clonePath).events(number);
  const { entries, record, problem } = timeline(conductor, number, events);
  // Only the events the record was replayed from: one the Conductor refuses names nothing.
  const logs = await ticketLogs(
    conductor,
    config.clonePath,
    number,
    record,
    events.slice(0, entries.length),
  );
  return { entries, record, problem, logs };
};

const readTicket = async (
  project_: Project,
  listings: Listings,
  number: number,
): Promise<TicketDetail> => {
  const { conductor, config } = project_;
  const { entries, record, problem, logs } = await readRecord(project_, number);
  const repo = config.tracker.repo;
  return {
    number,
    url: issueLink(repo, number).url,
    branch: record?.branch ?? null,
    sessionId: record?.sessionId ?? null,
    pullRequest: pullRequestLink(repo, record?.pullRequest),
    failures: record?.failures ?? 0,
    maxFailures: conductor.MAX_FAILURES,
    entries,
    problem,
    logs,
    // The journal is the Conductor's own: a tracker that does not answer leaves it shown.
    issue: await answer(() => readIssue(project_, listings.get(config.tracker.repo), number)),
  };
};

/**
 * The ticket's issue and its comments, in order, the Conductor's told apart and shown
 * without their mark and footer, as the decision reason is (jhancarlosmj/conductor#36).
 * Only the conversation unfolding reads it, never the detail opening (jhancarlosmj/conductor#39).
 */
const readThread = async (
  project_: Project,
  listings: Listings,
  number: number,
): Promise<Conversation> => {
  const { conductor, config, hostDir, issues } = project_;
  await checkOnBoard(project_, listings, number);
  const thread = await issues.viewThread(number);
  // Told apart as the tick tells them (jhancarlosmj/conductor#63).
  const authors = await conductor.readConductorAuthors(hostDir, config);
  const post = (
    kind: Post['kind'],
    author: { login: string } | null,
    at: string | null,
    body: string,
  ): Post => {
    const { body: text, fromConductor } = conductor.conductorComment(
      { author: author?.login ?? '', body, createdAt: at },
      authors,
    );
    return { kind, author: author?.login ?? null, at, body: text, fromConductor };
  };
  return {
    url: issueLink(config.tracker.repo, number).url,
    posts: [
      post('issue', thread.author, thread.createdAt, thread.body),
      ...thread.comments.map((comment) =>
        post('comment', comment.author, comment.createdAt, comment.body),
      ),
    ],
  };
};

/** The live view once it differs from `after`, or the same one once the wait is over. */
const nextLive = async (
  sources: LiveSources,
  after: string | null,
  signal?: AbortSignal,
): Promise<Live> => {
  const deadline = Date.now() + LIVE_WAIT_MS;
  while (after !== null && Date.now() < deadline && !signal?.aborted) {
    if ((await liveVersion(sources)) !== after) break;
    await wait(LIVE_POLL_MS, signal);
  }
  return readLive(sources);
};

const loadedCode = async ({ conductor }: Project): Promise<LoadedCode> => ({
  root: conductor.root,
  codeFiles: conductor.codeFiles,
  codeChanged: await codeChanged(conductor),
});

export default function activate(orca: WorkerHost): void {
  // Lives as long as this worker: one that restarts asks GitHub about every issue once.
  const labelChanges = new LabelChanges();
  const listings: Listings = new Map();
  const launchd: LaunchdReads = new Map();
  orca.panels.handle('board.get', () =>
    answer(async () => readBoard(await project(orca), labelChanges, listings)),
  );
  orca.panels.handle('ticket.get', ({ number }) =>
    answer(async () => readTicket(await project(orca), listings, number)),
  );
  orca.panels.handle('ticket.log', ({ number, name }) =>
    answer(async () => {
      const project_ = await project(orca);
      // Only a log the ticket's detail lists is read, so no name reaches another file.
      const { logs } = await readRecord(project_, number);
      if (!logs.some((log) => log.name === name)) {
        throw new Error(`#${number} no tiene ningún log llamado ${JSON.stringify(name)}.`);
      }
      return readRunLog(project_.conductor, project_.config.clonePath, name);
    }),
  );
  orca.panels.handle('ticket.thread', ({ number }) =>
    answer(async () => readThread(await project(orca), listings, number)),
  );
  orca.panels.handle('ticket.comment', ({ number, body, project: shown }) =>
    answer(async () => postComment(await project(orca, shown), listings, number, body)),
  );
  orca.panels.handle(
    'ticket.handBack',
    async ({ number, body, project: shown }): Promise<HandBackAnswer> => {
      try {
        return await handBack(await project(orca, shown), listings, number, body);
      } catch (error) {
        // The project could not be loaded: nothing was written.
        return { ok: false, problem: (error as Error).message, posted: false };
      }
    },
  );
  orca.panels.handle(
    'ticket.triage',
    async ({ number, label, body, project: shown }): Promise<TriageAnswer> => {
      try {
        return await triageIssue(await project(orca, shown), listings, number, label, body);
      } catch (error) {
        // The project could not be loaded: nothing was written.
        return { ok: false, problem: (error as Error).message, posted: false };
      }
    },
  );
  orca.panels.handle('live.next', ({ after }, { signal }) =>
    answer(async () => nextLive(liveSources(await project(orca), launchd), after, signal)),
  );
  orca.panels.handle('code.get', () => answer(async () => loadedCode(await project(orca))));
  orca.panels.handle('projects.list', () =>
    answer(async () => {
      const chosen = await text(orca, 'projectConfig');
      const conductor = await conductorAt(checkoutOf(await text(orca, 'conductorPath')));
      // The tick log and the job Settings name are the chosen project's alone.
      const tickLog = await text(orca, 'tickLog');
      const label = await text(orca, 'launchdLabel');
      return listProjects(conductor, conductor.projectsFolder(await hostDirOf(orca, conductor)), {
        tickLogOf: (path, config) =>
          (path === chosen && tickLog) || conductor.tickLogPath(config.name),
        launchdOf: async (path, config) => {
          const job = await jobLabel(conductor, path === chosen ? label : '', config.name);
          return job ? launchdReader(launchd, conductor, job)() : null;
        },
      });
    }),
  );
}
