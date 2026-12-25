// A demonstration project for the Conductor panel (jhancarlosmj/conductor#3), with a
// ticket in every state, for the tests and for seeing the panel in Orca without a real
// tracker: a configuration, a clone holding only the
// `.sandcastle/` files the Conductor writes (journals in the event log and in the older
// snapshot form, run logs, locks and the declarations of the sandbox runs going on), a
// tick log, and a stand-in `gh` that answers the
// reads the panel makes from files, keeps what a comment sends it, and notes each
// call it gets.
// Each file the core has a writer for is written with it (see `src/panel-fixtures.ts`).
// What no core code writes stays a fixture here: the snapshot from before the event log
// (ADR 0001), the lines Sandcastle writes in a log, the answers of `gh`, the
// configuration's JSON, and the lock a dead tick left.
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SandboxRunStart, Withdraw } from '#conductor/panel-fixtures.ts';
import type { JournalEvent } from '#conductor/panel-reads.ts';
import { issueLink } from './board.ts';
import type { Conductor } from './conductor.ts';
import { TRIAGE_LABELS } from './triage.ts';

/** What the demo and the tests need of the Conductor beyond what the panel reads. */
export type Fixtures = typeof import('#conductor/panel-fixtures.ts');

/**
 * The Conductor's writers, from `src/panel-fixtures.ts` of the checkout
 * `conductor` was loaded from. The worker never loads them.
 */
export const loadFixtures = async (conductor: Conductor): Promise<Fixtures> =>
  (await import(pathToFileURL(join(conductor.root, 'src', 'panel-fixtures.ts')).href)) as Fixtures;

export interface Demo {
  readonly dir: string;
  readonly configPath: string;
  readonly clonePath: string;
  readonly ghPath: string;
  readonly tickLogPath: string;
  /** Every call the stand-in `gh` got, one per line, its arguments separated by tabs. */
  readonly ghCallsPath: string;
  /** What the stand-in `gh` read on its standard input, each comment after the last. */
  readonly ghInputPath: string;
  /** The log of the agent that is running. */
  readonly runningLogPath: string;
  /**
   * The running agent tells something, or runs a command: written in its log as Sandcastle
   * writes it, and handed to the Conductor's writer of its notes (jhancarlosmj/conductor#38).
   */
  agentStreams(event: DemoStreamEvent): Promise<void>;
  /** The log of the reviewer going on for the ticket in review. */
  readonly reviewingLogPath: string;
  /** Withdraws the declaration of the demo's sandbox run of `role`, as its site closes. */
  withdraw(role: SandboxRunStart['role']): Promise<void>;
  /** Lets go of the running agent's ticket lock, as its tick does; the slot stays held. */
  releaseTicket(): Promise<void>;
}

/** What a session tells, or a command it runs, as Sandcastle hands it to a run's handler. */
export type DemoStreamEvent =
  | { readonly type: 'text'; readonly message: string }
  | { readonly type: 'toolCall'; readonly name: string; readonly formattedArgs: string };

export const DEMO_REPO = 'demo/conductor-demo';
export const DEMO_PROJECT = 'demo';
const READY = 'ready-for-agent';

interface DemoTicket {
  readonly number: number;
  readonly title: string;
  readonly labels: readonly string[];
  readonly closedAt?: string;
  readonly blockedBy?: readonly number[];
  /** When its state last changed. */
  readonly since?: string;
  /** Its comments in order, the Conductor's marked as a move writes them. */
  readonly comments?: readonly DemoComment[];
  /** What the issue says, the start of its conversation. */
  readonly body?: string;
}

interface DemoComment {
  readonly fromConductor: boolean;
  readonly body: string;
  /** When it was written. */
  readonly createdAt: string;
}

/** The tickets, one at least in each column, keyed by what they show. */
export const DEMO_TICKETS = {
  pinned: { number: 1, title: 'Freno del Conductor', labels: [] },
  blocker: { number: 9, title: 'Un ticket que otro espera', labels: [] },
  ready: {
    number: 10,
    title: 'Un ticket listo',
    labels: [READY],
    since: '2026-12-13T08:00:00Z',
  },
  blocked: {
    number: 11,
    title: 'Un ticket listo pero bloqueado',
    labels: [READY],
    blockedBy: [9],
    since: '2026-12-13T08:00:00Z',
  },
  queued: {
    number: 12,
    title: 'Un ticket en cola',
    labels: [READY, 'agent:queued'],
    since: '2026-12-13T09:00:00Z',
  },
  running: {
    number: 13,
    title: 'Un agente trabaja en este',
    labels: [READY, 'agent:running'],
    since: '2026-12-13T09:05:00Z',
  },
  review: {
    number: 14,
    title: 'Un ticket esperando los checks',
    labels: [READY, 'agent:review'],
    since: '2026-12-13T09:30:00Z',
  },
  decision: {
    number: 15,
    title: 'El agente tiene una pregunta',
    labels: [READY, 'needs-decision'],
    since: '2026-12-13T10:00:00Z',
    body: 'Que la lista vacía diga algo.',
    // A person writes after the Conductor's last comment: the reason is still the
    // Conductor's (jhancarlosmj/conductor#36).
    comments: [
      { fromConductor: true, body: 'Lanzo el agente.', createdAt: '2026-12-13T09:50:00Z' },
      {
        fromConductor: true,
        body: 'El agente pregunta: ¿El caso vacío muestra un aviso o nada?\n\n- Un aviso\n- Nada',
        createdAt: '2026-12-13T10:00:00Z',
      },
      { fromConductor: false, body: 'Lo miro mañana.', createdAt: '2026-12-13T10:05:00Z' },
    ],
  },
  done: {
    number: 16,
    title: 'Un ticket fusionado y cerrado',
    labels: [READY, 'agent:done'],
    closedAt: '2026-12-12T18:00:00Z',
    since: '2026-12-12T18:00:00Z',
  },
  conflict: {
    number: 17,
    title: 'Dos etiquetas de estado a la vez',
    labels: [READY, 'agent:review', 'needs-decision'],
    since: '2026-12-13T11:00:00Z',
  },
  legacy: {
    number: 18,
    title: 'Un registro de antes del log de eventos',
    labels: [READY, 'needs-decision'],
    since: '2026-12-01T12:00:00Z',
    // Its only comment of the Conductor's is older than the move: it says nothing of why
    // the ticket waits (jhancarlosmj/conductor#36).
    comments: [
      { fromConductor: true, body: 'Lanzo el agente.', createdAt: '2026-11-30T12:00:00Z' },
    ],
  },
  braked: {
    number: 19,
    title: 'Un ticket con su propio freno',
    labels: [READY, 'conductor:paused'],
    since: '2026-12-13T07:00:00Z',
  },
  // Two issues that wait for a person's triage (jhancarlosmj/conductor#59). The first has the
  // tick's proposal in the triage journal, and a comment of the Conductor's that someone
  // edited to propose another label: the panel shows the journal's.
  awaitingTriage: {
    number: 20,
    title: 'Una issue que espera triaje',
    labels: ['needs-triage'],
    body: 'Que el panel ponga la etiqueta de triaje.\n\n- [ ] Un clic la pone.',
    comments: [
      {
        fromConductor: true,
        body: 'Propongo **spec**: describe una pieza entera de trabajo.',
        createdAt: '2026-12-13T08:40:00Z',
      },
    ],
  },
  // The second carries needs-triage and another label, but the journal holds no proposal.
  awaitingTriageBare: {
    number: 21,
    title: 'Otra issue que espera triaje',
    labels: ['bug', 'needs-triage'],
  },
} as const satisfies Record<string, DemoTicket>;

const SHA = {
  a: 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344',
  b: 'b1b2c3d4e5f60718293a4b5c6d7e8f9011223344',
  base: 'c0ffee00e5f60718293a4b5c6d7e8f9011223344',
  next: 'd00d00d4e5f60718293a4b5c6d7e8f9011223344',
  wiki: 'e1e1e1e4e5f60718293a4b5c6d7e8f9011223344',
};

const at = (time: string) => `2026-12-13T${time}.000Z`;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const ghIssue = (ticket: DemoTicket, paused: boolean) => ({
  number: ticket.number,
  title: ticket.title,
  url: issueLink(DEMO_REPO, ticket.number).url,
  state: ticket.closedAt ? 'CLOSED' : 'OPEN',
  closedAt: ticket.closedAt ?? null,
  labels: [...ticket.labels, ...(paused && ticket.number === 1 ? ['conductor:paused'] : [])].map(
    (name) => ({ name }),
  ),
  blockedBy: {
    nodes: (ticket.blockedBy ?? []).map((number) => ({ number, state: 'OPEN' })),
    totalCount: ticket.blockedBy?.length ?? 0,
  },
});

/**
 * What the stand-in `gh` answers a listing with, from the demo's issues as `gh issue list`
 * prints them: the open ones, the closed ones or every one, as `--state` says, or, for the
 * GraphQL listing of the closed issues with any of some labels (jhancarlosmj/conductor#42),
 * each page as `--paginate --slurp` prints them. A test that adds issues to the file
 * changes every listing with it. GitHub's filter takes label names regardless of case, so the
 * script compares them with the core's `labelKey`, written into it since it runs on its own
 * (jhancarlosmj/conductor#65).
 */
const listingScript = (
  labelKey: (name: string) => string,
) => `// The stand-in gh's listings, read from tracker/issues.json at each call.
import { readFileSync } from 'node:fs';
const labelKey = ${labelKey.toString()};
const [dir, ...args] = process.argv.slice(2);
const issues = JSON.parse(readFileSync(dir + '/tracker/issues.json', 'utf8'));
if (args[0] === 'issue') {
  const state = args[args.indexOf('--state') + 1];
  const listed = state === 'all' ? issues : issues.filter((i) => (i.state === 'OPEN') === (state === 'open'));
  process.stdout.write(JSON.stringify(listed));
} else {
  const query = args.find((arg) => arg.startsWith('query=')) ?? '';
  const labels = JSON.parse(/states: CLOSED, labels: (\\[[^\\]]*\\])/.exec(query)[1]).map(labelKey);
  const nodes = issues
    .filter((i) => i.state === 'CLOSED' && i.labels.some((label) => labels.includes(labelKey(label.name))))
    .map((i) => ({ ...i, closedAt: i.closedAt ?? null, updatedAt: i.updatedAt ?? null, labels: { nodes: i.labels } }));
  const pageInfo = { hasNextPage: false, endCursor: null };
  process.stdout.write(JSON.stringify([{ data: { repository: { issues: { pageInfo, nodes } } } }]));
}
`;

/**
 * The stand-in `gh`: the listings, a view and the GraphQL queries, each from a file, a
 * comment, whose body it keeps in a file of the demo's own, never in the tracker's files,
 * the label edit of a hand-back, which changes no file and fails while
 * `tracker/edit-fails` holds its message (jhancarlosmj/conductor#40), and the repository's
 * labels, the triage ones unless `tracker/labels.json` names others. The listings run
 * `listingScript` with the Node that made the demo; under Electron, as Node.
 */
const ghScript = (dir: string) => `#!/bin/sh
# Stand-in for gh in the Conductor panel's demonstration: it reads files, keeps the
# body of a comment where the tests can read it, and notes a label edit, a hand-back's or a
# triage's.
# One write per call, so two calls at once never mix their lines.
line=$(printf '%s\\t' "$@")
printf '%s\\n' "$line" >> '${dir}/gh-calls.log'
listing() { ELECTRON_RUN_AS_NODE=1 '${process.execPath}' '${dir}/bin/gh-listing.mjs' '${dir}' "$@"; }
case "$1 $2" in
  "issue list")
    if [ -f '${dir}/tracker/list-delay' ]; then sleep "$(cat '${dir}/tracker/list-delay')"; fi
    listing "$@" ;;
  "issue view") cat "${dir}/tracker/issue-$3.json" ;;
  "api repos/${DEMO_REPO}/issues/"*"/comments"*)
    number=\${2#repos/${DEMO_REPO}/issues/}
    cat "${dir}/tracker/comments-\${number%%/*}.json" ;;
  "api graphql") case "$*" in
    *"states: CLOSED"*) listing "$@" ;;
    *) cat '${dir}/tracker/timeline.json' ;;
  esac ;;
  "issue comment") cat >> '${dir}/gh-input.log'; echo "https://github.com/${DEMO_REPO}/issues/$3#issuecomment-1" ;;
  "label list")
    if [ -f '${dir}/tracker/labels.json' ]; then cat '${dir}/tracker/labels.json'
    else printf '%s' '${JSON.stringify([...TRIAGE_LABELS, READY, 'needs-triage'].map((name) => ({ name })))}'; fi ;;
  "issue edit")
    if [ -f '${dir}/tracker/edit-fails' ]; then cat '${dir}/tracker/edit-fails' >&2; exit 1; fi
    echo "https://github.com/${DEMO_REPO}/issues/$3" ;;
  *) echo "demo gh: $1 $2 is not a read" >&2; exit 1 ;;
esac
`;

/** A comment as `gh api repos/OWNER/REPO/issues/N/comments` prints it: an App's login ends in `[bot]`. */
export interface DemoRestComment {
  readonly user: { readonly login: string; readonly type: 'User' | 'Bot' } | null;
  readonly body: string;
  readonly created_at: string;
}

/** A comment by `login`, a bot when GitHub names it so, as REST prints it. */
export const restComment = (login: string, body: string, createdAt: string): DemoRestComment => ({
  user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' },
  body,
  created_at: createdAt,
});

/** Where the stand-in `gh` reads the comments of issue `number` from. */
const commentsFile = (dir: string, number: number) =>
  join(dir, 'tracker', `comments-${number}.json`);

/** The comments of issue `number`, in order, as the stand-in `gh` gives them now. */
export const readDemoComments = async (dir: string, number: number): Promise<DemoRestComment[]> =>
  (JSON.parse(await readFile(commentsFile(dir, number), 'utf8')) as DemoRestComment[][]).flat();

/**
 * Makes `comments` those of issue `number`, as `gh api --paginate --slurp` prints them:
 * a list of pages, two of them past the first comment, so a read that takes the first
 * page alone misses the rest.
 */
export const writeDemoComments = (
  dir: string,
  number: number,
  comments: readonly DemoRestComment[],
): Promise<void> =>
  writeFile(
    commentsFile(dir, number),
    json(comments.length > 1 ? [comments.slice(0, 1), comments.slice(1)] : [comments]),
  );

export interface DemoOptions {
  /** Whether the pinned issue carries the pause label. */
  readonly paused?: boolean;
  /** The home whose ~/.conductor/ the project's App key path names: the user's unless a test runs in another. */
  readonly home?: string;
}

/** Write the demonstration project into `dir`, which should be empty. */
export const createDemo = async (
  dir: string,
  conductor: Conductor,
  { paused = false, home = homedir() }: DemoOptions = {},
): Promise<Demo> => {
  const fixtures = await loadFixtures(conductor);
  const { branchName } = conductor;
  const branch = (ticket: DemoTicket) => branchName('agent/', ticket.number, ticket.title);
  const clonePath = join(dir, 'clone');
  const { journalDir, locksDir, logsDir, sandboxRunsDir } = conductor;
  const { agentRunName, reviewBranch, reviewerRunName, runLogFileName } = conductor;
  const { acquireLock, FileStore, lockFileName, slotLock, ticketLock, tickSummary } = fixtures;
  for (const dir of [journalDir, logsDir, locksDir]) {
    await mkdir(dir(clonePath), { recursive: true });
  }
  const lockPath = (name: string) => join(locksDir(clonePath), lockFileName(name));
  /** The log Sandcastle names after a run's branch and the name the Conductor gives it. */
  const logPath = (branchName: string, runName: string) =>
    join(logsDir(clonePath), runLogFileName(branchName, runName));
  await mkdir(join(dir, 'tracker'), { recursive: true });
  await mkdir(join(dir, 'bin'), { recursive: true });

  const configPath = join(dir, `${DEMO_PROJECT}.json`);
  await writeFile(
    configPath,
    json({
      name: DEMO_PROJECT,
      tracker: { kind: 'github', repo: DEMO_REPO },
      clonePath,
      baseBranch: 'main',
      branchPrefix: 'agent/',
      readyLabel: READY,
      maxParallelTickets: 2,
      pinnedIssue: DEMO_TICKETS.pinned.number,
      trustedAuthors: ['demo'],
      // The demo writes nothing on GitHub: its App is a name, its key a path under ~/.conductor/.
      githubApp: { appId: 1, privateKeyPath: join(home, '.conductor', 'github-app.pem') },
      notify: 'demo',
      agent: { model: 'claude-opus-5-5', effort: 'high' },
    }),
  );

  // The tracker.
  const tickets: DemoTicket[] = Object.values(DEMO_TICKETS);
  await writeFile(
    join(dir, 'tracker', 'issues.json'),
    json(tickets.map((ticket) => ghIssue(ticket, paused))),
  );
  // What `gh issue view` prints of each, with its body for a thread, and its comments as
  // the REST read of every page prints them (jhancarlosmj/conductor#63).
  const { CONDUCTOR_FOOTER, CONDUCTOR_MARK } = conductor;
  for (const ticket of tickets) {
    await writeFile(
      join(dir, 'tracker', `issue-${ticket.number}.json`),
      json({
        ...ghIssue(ticket, paused),
        author: { login: 'demo' },
        createdAt: '2026-11-30T11:00:00Z',
        body: ticket.body ?? '',
      }),
    );
    await writeDemoComments(
      dir,
      ticket.number,
      (ticket.comments ?? []).map((comment) =>
        restComment(
          'demo',
          comment.fromConductor
            ? `${comment.body}\n\n${CONDUCTOR_FOOTER}\n\n${CONDUCTOR_MARK}`
            : comment.body,
          comment.createdAt,
        ),
      ),
    );
  }
  const repository = Object.fromEntries(
    tickets.map((ticket) => [
      `i${ticket.number}`,
      {
        timelineItems: {
          nodes: ticket.since
            ? [
                { createdAt: '2026-11-30T12:00:00Z', label: { name: READY } },
                {},
                {
                  createdAt: ticket.since,
                  label: { name: ticket.labels.at(-1) ?? READY },
                },
              ]
            : [],
        },
      },
    ]),
  );
  await writeFile(join(dir, 'tracker', 'timeline.json'), json({ data: { repository } }));
  const ghPath = join(dir, 'bin', 'gh');
  await writeFile(ghPath, ghScript(dir));
  await writeFile(join(dir, 'bin', 'gh-listing.mjs'), listingScript(conductor.labelKey));
  await chmod(ghPath, 0o755);

  // The journals.
  const journals = new FileStore(journalDir(clonePath));
  const journal = (number: number, events: readonly JournalEvent[]) =>
    journals.write(number, events);
  type AttemptEvent = Extract<JournalEvent, { type: 'attempt' }>;
  const launch = (ticket: DemoTicket, time: string, sha?: string): AttemptEvent => ({
    type: 'attempt',
    at: at(time),
    kind: 'launch',
    branch: branch(ticket),
    sessionId: `session-${ticket.number}`,
    ...(sha ? { sha } : {}),
    completed: sha !== undefined,
    closingRequest: { criteria: ['Hace lo que pide el ticket.'] },
  });
  const resume = (ticket: DemoTicket, time: string, sha?: string): AttemptEvent => ({
    ...launch(ticket, time, sha),
    kind: 'resume',
  });

  const { review, decision, done, conflict, legacy } = DEMO_TICKETS;
  await journal(review.number, [
    launch(review, '09:10:00', SHA.a),
    {
      type: 'path-review',
      at: at('09:15:00'),
      sha: SHA.a,
      reviewer: 'database',
      valid: true,
      defects: [],
    },
    { type: 'verdict', at: at('09:20:00'), sha: SHA.a, verdict: 'GO', reasons: ['Cumple.'] },
    { type: 'pull-request', at: at('09:21:00'), number: 40, sha: SHA.a },
    { type: 'checks-pending', at: at('09:21:01'), sha: SHA.a },
  ]);
  await journal(decision.number, [
    launch(decision, '09:00:00', SHA.a),
    {
      type: 'verdict',
      at: at('09:10:00'),
      sha: SHA.a,
      verdict: 'STOP',
      reasons: ['Falta la prueba del criterio 2.'],
    },
    {
      type: 'failure',
      at: at('09:10:01'),
      summary: 'El revisor dio STOP.',
      reasons: ['Falta la prueba del criterio 2.'],
    },
    resume(decision, '09:30:00', SHA.b),
    {
      type: 'verdict',
      at: at('09:40:00'),
      sha: SHA.b,
      verdict: 'STOP',
      reasons: ['La prueba no cubre el caso vacío.'],
    },
    {
      type: 'failure',
      at: at('09:40:01'),
      summary: 'El revisor dio STOP.',
      reasons: ['La prueba no cubre el caso vacío.'],
    },
    resume(decision, '09:59:00'),
    {
      type: 'question',
      at: at('09:59:01'),
      question: '¿El caso vacío muestra un aviso o nada?',
      options: ['Un aviso', 'Nada'],
      recommendation: 'Un aviso, como el resto del panel.',
    },
  ]);
  await journal(done.number, [
    {
      ...launch(done, '08:00:00', SHA.a),
      at: '2026-12-12T15:00:00.000Z',
      report: { proofs: ['Una prueba.'] },
    },
    {
      type: 'verdict',
      at: '2026-12-12T15:30:00.000Z',
      sha: SHA.a,
      verdict: 'GO',
      reasons: ['Cumple.'],
    },
    { type: 'pull-request', at: '2026-12-12T15:31:00.000Z', number: 39, sha: SHA.a },
    { type: 'checks-pending', at: '2026-12-12T15:31:01.000Z', sha: SHA.a },
    { type: 'merged', at: '2026-12-12T17:50:00.000Z', sha: SHA.a },
    { type: 'wiki-commit', at: '2026-12-12T17:55:00.000Z', sha: SHA.wiki },
    { type: 'closed', at: '2026-12-12T18:00:00.000Z' },
    { type: 'done', at: '2026-12-12T18:00:01.000Z' },
  ]);
  await journal(conflict.number, [
    launch(conflict, '10:00:00', SHA.a),
    { type: 'verdict', at: at('10:10:00'), sha: SHA.a, verdict: 'GO', reasons: ['Cumple.'] },
    { type: 'base-advanced', at: at('10:11:00'), from: SHA.base, to: SHA.next },
    resume(conflict, '10:30:00', SHA.b),
  ]);
  // The tick's proposal for the issue that waits for triage, in the triage journal, with
  // the needs-triage it added for it (jhancarlosmj/conductor#59).
  const { awaitingTriage } = DEMO_TICKETS;
  const triageJournal = new fixtures.FileTriageJournal(conductor.triageJournalDir(clonePath), () =>
    at('08:40:00'),
  );
  await triageJournal.record(awaitingTriage.number, {
    type: 'proposal',
    label: 'ready-for-agent',
    reason: 'Tiene criterios que un agente puede comprobar, y nada que decida una persona.',
    title: awaitingTriage.title,
    digest: 'demo',
  });
  await triageJournal.record(awaitingTriage.number, { type: 'labelled', digest: 'demo' });

  // The snapshot ticks wrote before the event log (ADR 0001).
  await writeFile(
    fixtures.journalFile(journalDir(clonePath), legacy.number),
    json({
      branch: branch(legacy),
      sessionId: `session-${legacy.number}`,
      sha: SHA.a,
      failures: 2,
      verdicts: [
        { at: '2026-12-01T11:00:00.000Z', sha: SHA.a, verdict: 'STOP', reasons: ['Sin pruebas.'] },
      ],
    }),
  );

  // The running agent: its log, its ticket's lock and a slot, held by this process, which
  // stands for its tick.
  const { running } = DEMO_TICKETS;
  const runningLogPath = logPath(branch(running), agentRunName(running.number));
  await writeFile(
    runningLogPath,
    [
      '',
      '--- Run started: 2026-12-13T08:00:00.000Z ---',
      'Iteration 1/1',
      'Agent stopped',
      'Run complete: agent finished after 1 iteration(s).',
      '',
      '--- Run started: 2026-12-13T09:05:00.000Z ---',
      'Iteration 1/1',
      'Setting up sandbox',
      'Setting up sandbox done (0.1s)',
      'Agent started',
      '',
    ].join('\n'),
  );
  // What the agent tells goes to its notes too, through the runner's own writer; the run
  // before has no notes, as one before them (jhancarlosmj/conductor#38).
  const notes = fixtures.runNotesWriter(runningLogPath);
  const agentStreams = async (event: DemoStreamEvent) => {
    await appendFile(
      runningLogPath,
      event.type === 'text' ? event.message : `${event.name}(${event.formattedArgs})\n`,
    );
    notes({ ...event, iteration: 1, timestamp: new Date() });
  };
  await agentStreams({ type: 'text', message: 'Reproduzco el fallo antes de tocar nada.\n' });
  await agentStreams({ type: 'toolCall', name: 'Bash', formattedArgs: 'pnpm run check' });
  // A reviewer of the same ticket that already ended: its site withdrew its declaration.
  await writeFile(
    logPath(reviewBranch(running.number, SHA.a), reviewerRunName(running.number, 'database')),
    '\n--- Run started: 2026-12-13T08:30:00.000Z ---\nAgent stopped\nRun complete: reached 1 iteration(s) without completion signal.\n',
  );
  // A reviewer of the ticket in review, going on while its screen walk runs.
  const reviewingLogPath = logPath(
    reviewBranch(review.number, SHA.a),
    reviewerRunName(review.number, conductor.RELEASE_REVIEWER),
  );
  await writeFile(
    reviewingLogPath,
    '\n--- Run started: 2026-12-13T09:21:00.000Z ---\nAgent started\nRead(src/index.ts)\n',
  );
  // A log with no declaration: no run of it is going on.
  await writeFile(
    logPath(branch(review), agentRunName(review.number)),
    '\n--- Run started: 2026-12-13T09:10:00.000Z ---\nAgent started\n',
  );
  const hold = async (name: string) => {
    const release = await acquireLock(lockPath(name));
    if (!release) throw new Error(`demo: ${name} is held`);
    return release;
  };
  const releaseTicket = await hold(ticketLock(running.number));
  await hold(slotLock(0));
  // A lock a dead tick left: launchd's pid with a start it never had, as when a pid is
  // reused. Written by hand, since acquireLock only ever writes the identity of the live
  // process that takes the lock, and what this stands for is a holder that is gone.
  await writeFile(lockPath(ticketLock(review.number)), '1@never');

  // The sandbox runs going on, as each run site declares them: the running agent, the
  // reviewer and the screen walk of the ticket in review, and a check of the git hooks and
  // a store fill, which, like the screen walk, write no run log.
  const withdrawals = new Map<SandboxRunStart['role'], Withdraw>();
  const declare = async (at: string, run: SandboxRunStart) => {
    const runs = new fixtures.FileSandboxRuns(sandboxRunsDir(clonePath), {
      now: () => new Date(at),
    });
    withdrawals.set(run.role, (await runs.declare(run)).withdraw);
  };
  const none = { reviewer: null, log: null } as const;
  await declare('2026-12-13T09:00:30.000Z', {
    ...none,
    ticket: null,
    role: 'hooks-check',
    sha: SHA.base,
  });
  await declare('2026-12-13T09:01:00.000Z', {
    ...none,
    ticket: null,
    role: 'store-fill',
    sha: SHA.base,
  });
  await declare('2026-12-13T09:05:00.000Z', {
    ticket: running.number,
    role: 'agent',
    reviewer: null,
    sha: SHA.b,
    log: runningLogPath,
  });
  await declare('2026-12-13T09:20:00.000Z', {
    ...none,
    ticket: review.number,
    role: 'walk-harness',
    sha: SHA.base,
  });
  await declare('2026-12-13T09:20:01.000Z', {
    ...none,
    ticket: review.number,
    role: 'walk-stack',
    sha: SHA.a,
  });
  await declare('2026-12-13T09:21:00.000Z', {
    ticket: review.number,
    role: 'reviewer',
    reviewer: conductor.RELEASE_REVIEWER,
    sha: SHA.a,
    log: reviewingLogPath,
  });

  const tickLogPath = join(dir, 'ticks.log');
  const summaryOf = (moved: Parameters<typeof tickSummary>[0]['report']['moved'], at: Date) =>
    tickSummary({
      project: DEMO_PROJECT,
      pinnedIssue: DEMO_TICKETS.pinned.number,
      report: { moved },
      failed: false,
      at,
    });
  await writeFile(
    tickLogPath,
    [
      ...summaryOf([], new Date('2026-12-13T08:50:00Z')),
      `[#${running.number}] Started on branch ${branch(running)}`,
      ...summaryOf(
        [
          { ticket: DEMO_TICKETS.queued.number, state: 'agent:queued' },
          { ticket: review.number, state: 'agent:review' },
        ],
        new Date('2026-12-13T08:55:00Z'),
      ),
      `[#${running.number}] Started on branch ${branch(running)}`,
      '',
    ].join('\n'),
  );

  return {
    dir,
    configPath,
    clonePath,
    ghPath,
    tickLogPath,
    ghCallsPath: join(dir, 'gh-calls.log'),
    ghInputPath: join(dir, 'gh-input.log'),
    runningLogPath,
    agentStreams,
    reviewingLogPath,
    withdraw: async (role) => {
      await withdrawals.get(role)?.();
    },
    releaseTicket,
  };
};
