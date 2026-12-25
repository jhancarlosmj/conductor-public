// The Conductor panel's worker (jhancarlosmj/conductor#3) on the demonstration project:
// the Conductor's own code read from this checkout, a clone of real `.sandcastle/` files,
// and a stand-in `gh` that notes each call. The last test is the read-only guarantee: no
// write on the tracker, and the clone, the tick log and the Conductor's checkout as they
// were.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFile,
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { after, before } from 'node:test';
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing';
import type { JournalEvent } from '#conductor/panel-reads.ts';
import { loadConductor, type Conductor } from './conductor.ts';
import {
  createDemo,
  DEMO_REPO,
  DEMO_TICKETS,
  loadFixtures,
  type Demo,
  type Fixtures,
} from './demo.ts';
import { boardIssues, buildBoard, readTriageBoard, type RecordReading } from './board.ts';
import { journalReader } from './clone.ts';
import { execGh, GitHubReader, isReadCommand, LabelChanges, readOnly } from './github.ts';
import type { Answer, Board, Live, LoadedCode, RunText, TicketDetail } from './protocol.ts';
import { mergeListings } from './requests.ts';
import { readRunLog } from './run-logs.ts';
import * as main from './worker.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const pluginDir = fileURLToPath(new URL('..', import.meta.url));

/**
 * Each file outside the plugin that one of its files imported while these tests ran:
 * the Conductor's code, of this checkout or of a copy. Node resolves an import once per
 * importing file, so the hook sees every one made after this module runs, and no file
 * of the plugin imports the Conductor before then.
 */
const coreImports: { readonly from: string; readonly to: string }[] = [];
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const parent = context.parentURL;
    if (parent?.startsWith('file:') && resolved.url.startsWith('file:')) {
      const from = fileURLToPath(parent);
      const to = fileURLToPath(resolved.url);
      if (from.startsWith(pluginDir) && !to.startsWith(pluginDir) && to.endsWith('.ts')) {
        coreImports.push({ from: from.slice(pluginDir.length), to });
      }
    }
    return resolved;
  },
});

let conductor: Conductor;
let fixtures: Fixtures;
let demo: Demo;
let worker: TestWorker;

const settingsOf = (demo: Demo) => ({
  projectConfig: demo.configPath,
  conductorPath: root,
  tickLog: demo.tickLogPath,
  ghPath: demo.ghPath,
  // Never the real ~/.conductor.
  hostDir: demo.dir,
});

const value = <T>(answer: Answer<T>): T => {
  if (!answer.ok) assert.fail(answer.problem);
  return answer.value;
};

before(async () => {
  conductor = await loadConductor(root);
  fixtures = await loadFixtures(conductor);
  demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  worker = await mountWorker(main, { host: mockHost({ settings: settingsOf(demo) }) });
});

after(async () => {
  await worker.deactivate();
  await rm(demo.dir, { recursive: true, force: true });
});

const board = async () => value((await worker.request('board.get')) as Answer<Board>);
const column = (board: Board, id: string) =>
  board.columns.find((column) => column.id === id)?.cards.map((card) => card.number);

test('the board shows a ticket in every state, and the conflict in both of its columns', async () => {
  const shown = await board();
  assert.deepEqual(
    shown.columns.map((column) => [column.id, column.cards.map((card) => card.number)]),
    [
      ['ready', [10, 19]],
      ['blocked', [11]],
      ['agent:queued', [12]],
      ['agent:running', [13]],
      ['agent:review', [14, 17]],
      ['needs-decision', [15, 17, 18]],
      ['agent:done', [16]],
    ],
  );
  const review = shown.columns.find((column) => column.id === 'agent:review');
  assert.deepEqual(review?.cards[1]?.conflict, ['agent:review', 'needs-decision']);
  assert.equal(review?.cards[0]?.conflict, null);
});

test('each card carries its branch, time in state, blockers, question and pull request', async () => {
  const shown = await board();
  const card = (number: number) =>
    shown.columns.flatMap((column) => column.cards).find((card) => card.number === number);
  assert.equal(card(10)?.branch, 'agent/10-un-ticket-listo');
  assert.equal(card(10)?.since, Date.parse(DEMO_TICKETS.ready.since));
  assert.deepEqual(card(11)?.blockedBy, [9]);
  assert.equal(card(10)?.recordProblem, null);
  assert.equal(card(15)?.openQuestion, true);
  assert.equal(card(15)?.failures, 2);
  assert.deepEqual(card(14)?.pullRequest, {
    number: 40,
    url: 'https://github.com/demo/conductor-demo/pull/40',
  });
  assert.equal(column(shown, 'agent:done')?.length, 1);
});

test('the whole board, card by card, as the demo tracker and journal give it', async () => {
  const { readAt, ...shown } = await board();
  assert.equal(typeof readAt, 'number');
  type Ticket = (typeof DEMO_TICKETS)[keyof typeof DEMO_TICKETS];
  const card = (
    ticket: Ticket,
    branch: string,
    extra: Partial<Board['columns'][0]['cards'][0]>,
  ) => ({
    number: ticket.number,
    title: ticket.title,
    url: `https://github.com/demo/conductor-demo/issues/${ticket.number}`,
    branch,
    since: 'since' in ticket ? Date.parse(ticket.since) : null,
    conflict: null,
    braked: false,
    blockedBy: [],
    blockersComplete: true,
    recordProblem: null,
    openQuestion: false,
    failures: 0,
    pullRequest: null,
    ...extra,
  });
  const pull = (number: number) => ({
    number,
    url: `https://github.com/demo/conductor-demo/pull/${number}`,
  });
  const t = DEMO_TICKETS;
  const conflict = card(t.conflict, 'agent/17-dos-etiquetas-de-estado-a-la-vez', {
    conflict: ['agent:review', 'needs-decision'],
  });
  assert.deepEqual(shown, {
    project: 'demo',
    repo: 'demo/conductor-demo',
    brake: {
      global: false,
      pinnedIssue: { number: 1, url: 'https://github.com/demo/conductor-demo/issues/1' },
    },
    columns: [
      {
        id: 'ready',
        cards: [
          card(t.ready, 'agent/10-un-ticket-listo', {}),
          card(t.braked, 'agent/19-un-ticket-con-su-propio-freno', {
            braked: true,
            // The pause label is no state: its time is when the ready label came.
            since: Date.parse('2026-11-30T12:00:00Z'),
          }),
        ],
      },
      {
        id: 'blocked',
        cards: [card(t.blocked, 'agent/11-un-ticket-listo-pero-bloqueado', { blockedBy: [9] })],
      },
      { id: 'agent:queued', cards: [card(t.queued, 'agent/12-un-ticket-en-cola', {})] },
      { id: 'agent:running', cards: [card(t.running, 'agent/13-un-agente-trabaja-en-este', {})] },
      {
        id: 'agent:review',
        cards: [
          card(t.review, 'agent/14-un-ticket-esperando-los-checks', { pullRequest: pull(40) }),
          conflict,
        ],
      },
      {
        id: 'needs-decision',
        cards: [
          card(t.decision, 'agent/15-el-agente-tiene-una-pregunta', {
            openQuestion: true,
            failures: 2,
          }),
          conflict,
          card(t.legacy, 'agent/18-un-registro-de-antes-del-log-de-eventos', { failures: 2 }),
        ],
      },
      {
        id: 'agent:done',
        cards: [card(t.done, 'agent/16-un-ticket-fusionado-y-cerrado', { pullRequest: pull(39) })],
      },
    ],
    // The issues that wait for triage, with the journal's proposal (jhancarlosmj/conductor#59).
    triage: {
      labels: conductor.TRIAGE_LABELS.map((label) => ({ label, name: label })),
      issues: [
        {
          number: t.awaitingTriage.number,
          title: t.awaitingTriage.title,
          url: `https://github.com/demo/conductor-demo/issues/${t.awaitingTriage.number}`,
          proposal: {
            label: 'ready-for-agent',
            reason: 'Tiene criterios que un agente puede comprobar, y nada que decida una persona.',
            at: '2026-12-13T08:40:00.000Z',
          },
          proposalProblem: null,
        },
        {
          number: t.awaitingTriageBare.number,
          title: t.awaitingTriageBare.title,
          url: `https://github.com/demo/conductor-demo/issues/${t.awaitingTriageBare.number}`,
          proposal: null,
          proposalProblem: null,
        },
      ],
    },
  });
});

test('a closed ticket with no state stays off; a cut blocker list waits; done shows the latest closed first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-panel-'));
  const other = await createDemo(dir, conductor);
  const issuesPath = join(dir, 'tracker', 'issues.json');
  const issue = (number: number, fields: Record<string, unknown>) => ({
    number,
    title: `Ticket ${number}`,
    url: `https://github.com/demo/conductor-demo/issues/${number}`,
    state: 'OPEN',
    closedAt: null,
    labels: [{ name: 'ready-for-agent' }],
    blockedBy: { nodes: [], totalCount: 0 },
    ...fields,
  });
  const listed = JSON.parse(await readFile(issuesPath, 'utf8')) as unknown[];
  await writeFile(
    issuesPath,
    JSON.stringify([
      ...listed,
      // Closed by a person before the Conductor touched it.
      issue(30, { state: 'CLOSED', closedAt: '2026-12-13T08:00:00Z' }),
      // GitHub gave one blocker of two, closed: the rest may be open.
      issue(31, { blockedBy: { nodes: [{ number: 9, state: 'CLOSED' }], totalCount: 2 } }),
      issue(32, {
        state: 'CLOSED',
        closedAt: '2026-12-13T07:00:00Z',
        labels: [{ name: 'agent:done' }],
      }),
      issue(33, { state: 'CLOSED', closedAt: null, labels: [{ name: 'agent:done' }] }),
    ]),
  );
  const mounted = await mountWorker(main, { host: mockHost({ settings: settingsOf(other) }) });
  try {
    const shown = value((await mounted.request('board.get')) as Answer<Board>);
    const all = shown.columns.flatMap((column) => column.cards.map((card) => card.number));
    assert.equal(all.includes(30), false);
    assert.deepEqual(column(shown, 'blocked'), [11, 31]);
    const cut = shown.columns.flatMap((c) => c.cards).find((card) => card.number === 31);
    assert.equal(cut?.blockersComplete, false);
    // #32 closed after #16; #33 has no closing time and goes last.
    assert.deepEqual(column(shown, 'agent:done'), [32, 16, 33]);
  } finally {
    await mounted.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a board says it was read when its listings started, not when the read ended (jhancarlosmj/conductor#43)', async () => {
  // A tick that moves a ticket while the listings run is after this board: a read time
  // taken at the end would make the panel take the board as newer than that move.
  const dir = await mkdtemp(join(tmpdir(), 'conductor-panel-'));
  const slow = await createDemo(dir, conductor);
  await writeFile(join(dir, 'tracker', 'list-delay'), '2');
  const mounted = await mountWorker(main, { host: mockHost({ settings: settingsOf(slow) }) });
  try {
    const started = Date.now();
    const shown = value((await mounted.request('board.get')) as Answer<Board>);
    assert.ok(Date.now() - started >= 2_000, 'the listing waited');
    assert.ok(shown.readAt < started + 1_000, `read at ${shown.readAt - started} ms`);
  } finally {
    await mounted.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the global brake and each ticket brake show', async () => {
  const shown = await board();
  assert.equal(shown.brake.global, false);
  const braked = shown.columns.flatMap((column) => column.cards).filter((card) => card.braked);
  assert.deepEqual(
    braked.map((card) => card.number),
    [19],
  );

  const paused = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor, {
    paused: true,
  });
  const other = await mountWorker(main, { host: mockHost({ settings: settingsOf(paused) }) });
  try {
    const answer = (await other.request('board.get')) as Answer<Board>;
    assert.equal(value(answer).brake.global, true);
  } finally {
    await other.deactivate();
    await rm(paused.dir, { recursive: true, force: true });
  }
});

test('the detail lists the journal in order, with the count of failures', async () => {
  const detail = value(
    (await worker.request('ticket.get', { number: 15 })) as Answer<TicketDetail>,
  );
  assert.deepEqual(
    detail.entries.map((entry) => [entry.title, entry.failures]),
    [
      ['Lanzamiento', 0],
      ['Veredicto STOP', 0],
      ['Fallo 1 de 3', 1],
      ['Reanudación', 1],
      ['Veredicto STOP', 1],
      ['Fallo 2 de 3', 2],
      ['Reanudación', 2],
      ['Pregunta del agente', 2],
    ],
  );
  assert.equal(detail.problem, null);
  assert.equal(detail.entries[0]?.sha, 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344');

  const done = value((await worker.request('ticket.get', { number: 16 })) as Answer<TicketDetail>);
  assert.deepEqual(
    done.entries.map((entry) => entry.type),
    [
      'attempt',
      'verdict',
      'pull-request',
      'checks-pending',
      'merged',
      'wiki-commit',
      'closed',
      'done',
    ],
  );
  assert.equal(done.pullRequest?.number, 39);

  const advanced = value(
    (await worker.request('ticket.get', { number: 17 })) as Answer<TicketDetail>,
  );
  assert.deepEqual(
    advanced.entries.map((entry) => entry.title),
    ['Lanzamiento', 'Veredicto GO', 'La base avanzó', 'Reanudación'],
  );
});

test('the detail reads a record older than the event log (ADR 0001)', async () => {
  const detail = value(
    (await worker.request('ticket.get', { number: 18 })) as Answer<TicketDetail>,
  );
  assert.deepEqual(
    detail.entries.map((entry) => [entry.title, entry.at]),
    [
      ['Lanzamiento', null],
      ['Fallo 1 de 3', null],
      ['Fallo 2 de 3', null],
      ['Veredicto STOP', '2026-12-01T11:00:00.000Z'],
    ],
  );
  assert.equal(detail.failures, 2);
  assert.equal(detail.sessionId, 'session-18');
});

test('the detail of a ticket with no journal is empty, with no problem', async () => {
  const detail = value(
    (await worker.request('ticket.get', {
      number: DEMO_TICKETS.ready.number,
    })) as Answer<TicketDetail>,
  );
  assert.deepEqual(detail.entries, []);
  assert.equal(detail.branch, null);
  assert.equal(detail.sessionId, null);
  assert.equal(detail.failures, 0);
  assert.equal(detail.problem, null);
});

/** The `gh` calls a demo got, each as its arguments. */
const ghCalls = async (demo: Demo): Promise<string[][]> =>
  (await readFile(demo.ghCallsPath, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/\t$/, '').split('\t'));

/** The fields a `gh issue view` call asked for. */
const fieldsOf = (args: readonly string[]) => args[args.indexOf('--json') + 1] ?? '';

test('the detail of a ticket in needs-decision gives the Conductor’s last comment, without mark or footer, and not a person’s written after (jhancarlosmj/conductor#36)', async () => {
  const detail = value(
    (await worker.request('ticket.get', { number: 15 })) as Answer<TicketDetail>,
  );
  assert.deepEqual(detail.issue, {
    ok: true,
    value: {
      title: 'El agente tiene una pregunta',
      state: 'needs-decision',
      conflict: null,
      decisionReason:
        'El agente pregunta: ¿El caso vacío muestra un aviso o nada?\n\n- Un aviso\n- Nada',
    },
  });
});

test('the detail of a ticket in another state gives its title and state and reads no thread (jhancarlosmj/conductor#36)', async () => {
  const fresh = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(fresh) }) });
  try {
    // Before any read of the board, the detail views its issue.
    for (const number of [14, 16, 17]) {
      value((await reader.request('ticket.get', { number })) as Answer<TicketDetail>);
    }
    const review = value(
      (await reader.request('ticket.get', { number: 14 })) as Answer<TicketDetail>,
    );
    assert.deepEqual(review.issue, {
      ok: true,
      value: {
        title: 'Un ticket esperando los checks',
        state: 'agent:review',
        conflict: null,
        decisionReason: null,
      },
    });
    const conflict = value(
      (await reader.request('ticket.get', { number: 17 })) as Answer<TicketDetail>,
    );
    assert.deepEqual(conflict.issue.ok && conflict.issue.value.conflict, [
      'agent:review',
      'needs-decision',
    ]);
    const views = (await ghCalls(fresh)).filter((args) => args[1] === 'view');
    assert.deepEqual(
      views.map((args) => args[2]),
      ['14', '16', '17', '14', '17'],
    );
    for (const args of views) assert.ok(!fieldsOf(args).includes('comments'), args.join(' '));
    // Once the board listed them, it asks GitHub nothing.
    value((await reader.request('board.get')) as Answer<Board>);
    const before = (await ghCalls(fresh)).length;
    for (const number of [14, 16, 17]) {
      value((await reader.request('ticket.get', { number })) as Answer<TicketDetail>);
    }
    assert.deepEqual((await ghCalls(fresh)).slice(before), []);
  } finally {
    await reader.deactivate();
    await rm(fresh.dir, { recursive: true, force: true });
  }
});

test('a ticket in needs-decision whose only comment of the Conductor’s is older than its move has no reason, and no problem (jhancarlosmj/conductor#36)', async () => {
  const detail = value(
    (await worker.request('ticket.get', {
      number: DEMO_TICKETS.legacy.number,
    })) as Answer<TicketDetail>,
  );
  assert.deepEqual(detail.issue, {
    ok: true,
    value: {
      title: 'Un registro de antes del log de eventos',
      state: 'needs-decision',
      conflict: null,
      decisionReason: null,
    },
  });
  assert.equal(detail.problem, null);
});

test('a ticket the tracker does not give still shows its journal, with why the issue is missing (jhancarlosmj/conductor#36)', async () => {
  const detail = value(
    (await worker.request('ticket.get', { number: 99 })) as Answer<TicketDetail>,
  );
  assert.equal(detail.issue.ok, false);
  assert.deepEqual(detail.entries, []);
});

test('the live view shows each sandbox run the host declared, the slots and the last tick', async () => {
  const live = value((await worker.request('live.next', { after: null })) as Answer<Live>);
  // The latest started first; the screen walk and the store fill write no log.
  assert.deepEqual(
    live.runs.map((run) => [run.ticket, run.role, run.reviewer, run.startedAt, run.log]),
    [
      [
        14,
        'reviewer',
        'release-reviewer',
        '2026-12-13T09:21:00.000Z',
        basename(demo.reviewingLogPath),
      ],
      [14, 'walk-stack', null, '2026-12-13T09:20:01.000Z', null],
      [14, 'walk-harness', null, '2026-12-13T09:20:00.000Z', null],
      [13, 'agent', null, '2026-12-13T09:05:00.000Z', basename(demo.runningLogPath)],
      [null, 'store-fill', null, '2026-12-13T09:01:00.000Z', null],
      [null, 'hooks-check', null, '2026-12-13T09:00:30.000Z', null],
    ],
  );
  assert.equal(live.runs[0]?.tail, 'Agent started\nRead(src/index.ts)\n');
  assert.deepEqual(
    live.runs.map((run) => run.sha.slice(0, 4)),
    ['a1b2', 'a1b2', 'c0ff', 'b1b2', 'c0ff', 'c0ff'],
  );
  const agent = live.runs.find((run) => run.role === 'agent');
  assert.match(agent?.tail ?? '', /^Iteration 1\/1\n[\s\S]*Bash\(pnpm run check\)\n$/);
  assert.deepEqual(
    live.runs.filter((run) => run.log === null).map((run) => run.tail),
    ['', '', '', ''],
  );
  assert.deepEqual(live.slots, { used: 1, cap: 2 });
  // The host folder Settings names holds no host.json: no host slots (jhancarlosmj/conductor#51).
  assert.equal(live.hostSlots, null);
  // Each move read with the core's own reader of the summary (jhancarlosmj/conductor#43).
  assert.deepEqual(live.lastTick?.summary, [
    { text: 'demo: #12 → agent:queued', move: { ticket: 12, state: 'agent:queued' } },
    { text: 'demo: #14 → agent:review', move: { ticket: 14, state: 'agent:review' } },
  ]);
  assert.equal(live.lastTick?.running, true);
  assert.deepEqual(live.lastTick?.progress, [
    '[#13] Started on branch agent/13-un-agente-trabaja-en-este',
  ]);
});

test('the last tick is working while a live tick holds the lock of a ticket, whatever sandbox runs it declared', async () => {
  const idle = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  const { locksDir } = conductor;
  const { lockFileName, ticketLock } = fixtures;
  const lock = join(
    locksDir(idle.clonePath),
    lockFileName(ticketLock(DEMO_TICKETS.running.number)),
  );
  // The live tick lets go of its ticket; its slot and its sandbox runs are still there.
  await idle.releaseTicket();
  await assert.rejects(
    stat(lock),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
  );
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(idle) }) });
  try {
    const live = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.ok(live.runs.length > 0);
    assert.equal(live.slots.used, 1);
    assert.equal(live.lastTick?.running, false);
  } finally {
    await reader.deactivate();
    await rm(idle.dir, { recursive: true, force: true });
  }
});

test('a line the agent writes reaches the live view without a reload', async () => {
  const first = value((await worker.request('live.next', { after: null })) as Answer<Live>);
  const waiting = worker.request('live.next', { after: first.version }) as Promise<Answer<Live>>;
  await appendFile(demo.runningLogPath, 'Bash(git commit -m "feat: x")\n');
  const next = value(await waiting);
  assert.notEqual(next.version, first.version);
  const agent = next.runs.find((run) => run.role === 'agent');
  assert.match(agent?.tail ?? '', /git commit -m "feat: x"\)\n$/);
});

test('a sandbox run that ends leaves the live view without a reload', async () => {
  const ending = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(ending) }) });
  try {
    const first = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    const waiting = reader.request('live.next', { after: first.version }) as Promise<Answer<Live>>;
    await ending.withdraw('store-fill');
    const next = value(await waiting);
    assert.deepEqual(
      next.runs.map((run) => run.role),
      ['reviewer', 'walk-stack', 'walk-harness', 'agent', 'hooks-check'],
    );
  } finally {
    await reader.deactivate();
    await rm(ending.dir, { recursive: true, force: true });
  }
});

test('a journal the Conductor would refuse stops the detail, and nothing else', async () => {
  const broken = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  // The running agent's journal: a launch, then a merge with no pull request.
  await writeFile(
    join(conductor.journalDir(broken.clonePath), '13.json'),
    JSON.stringify({
      ticket: 13,
      events: [
        {
          type: 'attempt',
          at: null,
          kind: 'launch',
          branch: 'agent/13-x',
          sessionId: 's',
          completed: false,
        },
        { type: 'merged', at: null, sha: 'abc' },
      ],
    }),
  );
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(broken) }) });
  try {
    const live = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.deepEqual(
      live.runs.filter((run) => run.role === 'agent').map((run) => [run.ticket, run.sessionId]),
      [[13, null]],
    );
    const shown = value((await reader.request('board.get')) as Answer<Board>);
    assert.deepEqual(column(shown, 'agent:running'), [13]);
    const running = shown.columns.find((column) => column.id === 'agent:running')?.cards[0];
    assert.match(running?.recordProblem ?? '', /merge needs a pull request/);
    assert.equal(
      shown.columns.flatMap((column) => column.cards).filter((card) => card.recordProblem).length,
      1,
    );
    const detail = value(
      (await reader.request('ticket.get', { number: 13 })) as Answer<TicketDetail>,
    );
    assert.deepEqual(
      detail.entries.map((entry) => entry.type),
      ['attempt'],
    );
    assert.match(detail.problem ?? '', /merge needs a pull request/);
  } finally {
    await reader.deactivate();
    await rm(broken.dir, { recursive: true, force: true });
  }
});

test('a declaration a dead tick left, or one whose pid another process got since, is no run going on', async () => {
  const stale = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  const ticket = DEMO_TICKETS.review.number;
  const reviewed = 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344';
  const { FileSandboxRuns } = fixtures;
  const dir = conductor.sandboxRunsDir(stale.clonePath);
  const declare = (process: string, reviewer: string) =>
    new FileSandboxRuns(dir, { identity: async () => process }).declare({
      ticket,
      role: 'reviewer',
      reviewer,
      sha: reviewed,
      log: null,
    });
  // A pid no process has, and launchd's pid with a start it never had.
  await declare('2147483646', 'database');
  await declare('1@Thu Jan  1 00:00:00 1970', 'security');
  await declare((await fixtures.identityOf(process.pid)) ?? String(process.pid), 'privacy');
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(stale) }) });
  try {
    const live = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.deepEqual(
      live.runs
        .filter((run) => run.ticket === ticket && run.role === 'reviewer')
        .map((run) => run.reviewer),
      // The demo's own reviewer, and the one a live process declared now.
      ['privacy', 'release-reviewer'],
    );
  } finally {
    await reader.deactivate();
    await rm(stale.dir, { recursive: true, force: true });
  }
});

test('a log a declaration names outside the run logs is never read', async () => {
  const odd = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  const outside = join(odd.dir, 'outside.log');
  await writeFile(outside, '--- Run started: 2026-12-13T09:00:00.000Z ---\nsecret line\n');
  await new fixtures.FileSandboxRuns(conductor.sandboxRunsDir(odd.clonePath)).declare({
    ticket: 14,
    role: 'reviewer',
    reviewer: 'odd',
    sha: 'f'.repeat(40),
    log: outside,
  });
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(odd) }) });
  try {
    const live = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    const run = live.runs.find((found) => found.reviewer === 'odd');
    assert.equal(run?.log, null);
    assert.equal(run?.tail, '');
  } finally {
    await reader.deactivate();
    await rm(odd.dir, { recursive: true, force: true });
  }
});

/** A demonstration project of its own, read by a worker of its own, removed after `work`. */
const withOwnDemo = async (
  work: (demo: Demo, reader: TestWorker) => Promise<void>,
): Promise<void> => {
  const own = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(own) }) });
  try {
    await work(own, reader);
  } finally {
    await reader.deactivate();
    await rm(own.dir, { recursive: true, force: true });
  }
};

const RUN = (at: string) => `--- Run started: ${at} ---`;

test('the detail lists the agent’s log and one per reviewer of the latest sha reviewed, none of an older sha (jhancarlosmj/conductor#37)', async () => {
  await withOwnDemo(async (own, reader) => {
    const { agentRunName, logsDir, RELEASE_REVIEWER, reviewBranch, reviewerRunName } = conductor;
    const { runLogFileName } = conductor;
    const ticket = DEMO_TICKETS.review.number;
    const branch = 'agent/14-un-ticket-esperando-los-checks';
    const [older, latest] = ['1'.repeat(40), '2'.repeat(40)];
    const at = (time: string) => `2026-12-13T${time}.000Z`;
    const pathReview = (time: string, sha: string, reviewer: string) =>
      ({ type: 'path-review', at: at(time), sha, reviewer, valid: true, defects: [] }) as const;
    const events: JournalEvent[] = [
      { type: 'attempt', at: at('09:00:00'), kind: 'launch', branch, sha: older, completed: true },
      pathReview('09:01:00', older, 'styles'),
      pathReview('09:02:00', older, 'database'),
      { type: 'verdict', at: at('09:03:00'), sha: older, verdict: 'STOP', reasons: ['Falta.'] },
      { type: 'failure', at: at('09:03:01'), summary: 'STOP', reasons: ['Falta.'] },
      { type: 'attempt', at: at('09:10:00'), kind: 'resume', branch, sha: latest, completed: true },
      pathReview('09:11:00', latest, 'database'),
      // A reviewer the journal names whose log is gone lists nothing.
      pathReview('09:11:30', latest, 'docs'),
      { type: 'verdict', at: at('09:12:00'), sha: latest, verdict: 'GO', reasons: ['Cumple.'] },
    ];
    await new fixtures.FileStore(conductor.journalDir(own.clonePath)).write(ticket, events);
    const reviewLog = (sha: string, reviewer: string) =>
      runLogFileName(reviewBranch(ticket, sha), reviewerRunName(ticket, reviewer));
    const agentLog = runLogFileName(branch, agentRunName(ticket));
    for (const name of [
      agentLog,
      reviewLog(older, 'styles'),
      reviewLog(older, 'database'),
      reviewLog(older, RELEASE_REVIEWER),
      reviewLog(latest, 'database'),
      reviewLog(latest, RELEASE_REVIEWER),
    ]) {
      await writeFile(join(logsDir(own.clonePath), name), `\n${RUN(at('09:00:00'))}\n${name}\n`);
    }
    const detail = value(
      (await reader.request('ticket.get', { number: ticket })) as Answer<TicketDetail>,
    );
    assert.deepEqual(detail.logs, [
      { name: agentLog, role: 'agent' },
      { name: reviewLog(latest, 'database'), role: 'reviewer', reviewer: 'database', sha: latest },
      {
        name: reviewLog(latest, RELEASE_REVIEWER),
        role: 'reviewer',
        reviewer: RELEASE_REVIEWER,
        sha: latest,
      },
    ]);
  });
});

test('a ticket with no branch and no verdict lists no log, with no problem (jhancarlosmj/conductor#37)', async () => {
  const detail = value(
    (await worker.request('ticket.get', {
      number: DEMO_TICKETS.ready.number,
    })) as Answer<TicketDetail>,
  );
  assert.deepEqual(detail.logs, []);
  assert.equal(detail.problem, null);
});

test('the demo’s ticket in review lists its agent’s log and its release reviewer’s, by the name the Conductor gives it (jhancarlosmj/conductor#37)', async () => {
  const detail = value(
    (await worker.request('ticket.get', {
      number: DEMO_TICKETS.review.number,
    })) as Answer<TicketDetail>,
  );
  assert.deepEqual(
    detail.logs.map((log) => [log.role, log.role === 'reviewer' ? log.reviewer : null]),
    [
      ['agent', null],
      ['reviewer', conductor.RELEASE_REVIEWER],
    ],
  );
  assert.equal(detail.logs[1]?.name, basename(demo.reviewingLogPath));
});

test('reading a log gives its latest run alone, cut to 12 KB (jhancarlosmj/conductor#37)', async () => {
  await withOwnDemo(async (own, reader) => {
    const name = 'agent-14-un-ticket-esperando-los-checks--14.log';
    const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index}`);
    await writeFile(
      join(conductor.logsDir(own.clonePath), name),
      [
        '',
        RUN('2026-12-13T08:00:00.000Z'),
        'an earlier run',
        '',
        RUN('2026-12-13T09:00:00.000Z'),
        ...lines,
        '',
      ].join('\n'),
    );
    const { log } = value(
      (await reader.request('ticket.log', { number: 14, name })) as Answer<RunText>,
    );
    assert.ok(log.length <= 12 * 1024, `${log.length}`);
    assert.ok(log.endsWith('line 1999\n'));
    // Cut at the start of a line, and nothing of the run before.
    assert.match(log, /^line \d+\n/);
    assert.ok(!log.includes('an earlier run'));
    assert.ok(!log.includes('Run started'));
  });
});

test('a log name that would leave the run logs is never read (jhancarlosmj/conductor#37)', async () => {
  await withOwnDemo(async (own, reader) => {
    const outside = join(own.dir, 'outside.log');
    await writeFile(outside, `${RUN('2026-12-13T09:00:00.000Z')}\nsecret line\n`);
    const logs = conductor.logsDir(own.clonePath);
    // A link in the run logs leaves them too.
    await symlink(outside, join(logs, 'linked.log'));
    for (const name of [
      '../outside.log',
      '../../outside.log',
      outside,
      'linked.log',
      '',
      '.',
      `../${basename(logs)}/linked.log`,
    ]) {
      const answer = (await reader.request('ticket.log', { number: 14, name })) as Answer<RunText>;
      assert.equal(answer.ok, false, name);
      assert.ok(!JSON.stringify(answer).includes('secret line'), name);
      // Read by name alone, the path guard refuses it too.
      await assert.rejects(
        readRunLog(conductor, own.clonePath, name),
        (error) => error instanceof Error,
      );
    }
  });
});

test('a reviewer cut short before it left a review in the journal still has its log listed (jhancarlosmj/conductor#37)', async () => {
  await withOwnDemo(async (own, reader) => {
    const { logsDir, reviewBranch, reviewerRunName, runLogFileName } = conductor;
    const ticket = DEMO_TICKETS.review.number;
    const detail = value(
      (await reader.request('ticket.get', { number: ticket })) as Answer<TicketDetail>,
    );
    const agent = detail.logs.find((log) => log.role === 'agent');
    assert.ok(agent);
    const record = value(
      (await reader.request('ticket.get', { number: ticket })) as Answer<TicketDetail>,
    );
    const sha = record.entries.findLast((entry) => entry.sha !== null)?.sha;
    assert.ok(sha);
    const cut = runLogFileName(reviewBranch(ticket, sha), reviewerRunName(ticket, 'styles'));
    await writeFile(join(logsDir(own.clonePath), cut), `${RUN('2026-12-13T09:00:00.000Z')}\ncut\n`);
    const again = value(
      (await reader.request('ticket.get', { number: ticket })) as Answer<TicketDetail>,
    );
    assert.ok(
      again.logs.some((log) => log.name === cut && log.role === 'reviewer' && log.sha === sha),
      JSON.stringify(again.logs),
    );
  });
});

test('a log another ticket lists is not read through this one (jhancarlosmj/conductor#37)', async () => {
  await withOwnDemo(async (_own, reader) => {
    const review = value(
      (await reader.request('ticket.get', {
        number: DEMO_TICKETS.review.number,
      })) as Answer<TicketDetail>,
    );
    const name = review.logs[0]?.name;
    assert.ok(name);
    const answer = (await reader.request('ticket.log', {
      number: DEMO_TICKETS.ready.number,
      name,
    })) as Answer<RunText>;
    assert.equal(answer.ok, false);
  });
});

test('a log with no line break in its last 12 KB, or written with CRLF, is still cut to one run of 12 KB (jhancarlosmj/conductor#37)', async () => {
  await withOwnDemo(async (own, reader) => {
    const name = 'agent-14-un-ticket-esperando-los-checks--14.log';
    const path = join(conductor.logsDir(own.clonePath), name);
    await writeFile(
      path,
      `${RUN('2026-12-13T08:00:00.000Z')}\r\nan earlier run\r\n${RUN('2026-12-13T09:00:00.000Z')}\r\n${'x'.repeat(40_000)}`,
    );
    const { log } = value(
      (await reader.request('ticket.log', { number: 14, name })) as Answer<RunText>,
    );
    assert.equal(log.length, 12 * 1024);
    assert.ok(!log.includes('an earlier run'));
  });
});

test('the live view gives the notes of each run’s latest part and its whole log (jhancarlosmj/conductor#38)', async () => {
  const live = value((await worker.request('live.next', { after: null })) as Answer<Live>);
  const agent = live.runs.find((run) => run.role === 'agent');
  assert.equal(agent?.notes, 'Reproduzco el fallo antes de tocar nada.\n');
  // The whole log still comes, commands and all.
  assert.match(agent?.tail ?? '', /Reproduzco el fallo[\s\S]*Bash\(pnpm run check\)\n/);
  // The reviewer's run has no notes: the panel shows its log.
  const reviewer = live.runs.find((run) => run.role === 'reviewer');
  assert.equal(reviewer?.notes, null);
  assert.equal(reviewer?.tail, 'Agent started\nRead(src/index.ts)\n');
  assert.deepEqual(
    live.runs.filter((run) => run.log === null).map((run) => run.notes),
    [null, null, null, null],
  );
});

test('what the agent tells reaches the live view’s notes without a reload, and a command only its log (jhancarlosmj/conductor#38)', async () => {
  await withOwnDemo(async (own, reader) => {
    const first = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    const told = reader.request('live.next', { after: first.version }) as Promise<Answer<Live>>;
    await own.agentStreams({ type: 'text', message: 'Ahora edito el saludo.\n' });
    const next = value(await told);
    const agentOf = (live: Live) => live.runs.find((run) => run.role === 'agent');
    assert.equal(
      agentOf(next)?.notes,
      'Reproduzco el fallo antes de tocar nada.\nAhora edito el saludo.\n',
    );
    const ran = reader.request('live.next', { after: next.version }) as Promise<Answer<Live>>;
    await own.agentStreams({ type: 'toolCall', name: 'Edit', formattedArgs: 'src/saludo.ts' });
    const last = value(await ran);
    assert.equal(agentOf(last)?.notes, agentOf(next)?.notes);
    assert.match(agentOf(last)?.tail ?? '', /Edit\(src\/saludo\.ts\)\n$/);
  });
});

test('reading a log of the detail gives its notes with it (jhancarlosmj/conductor#38)', async () => {
  await withOwnDemo(async (own, reader) => {
    const number = DEMO_TICKETS.running.number;
    // The running agent's launch, as its journal records it once the run ends.
    const branch = conductor.branchName('agent/', number, DEMO_TICKETS.running.title);
    await new fixtures.FileStore(conductor.journalDir(own.clonePath)).write(number, [
      { type: 'attempt', at: '2026-12-13T09:05:00.000Z', kind: 'launch', branch, completed: false },
    ]);
    const detail = value((await reader.request('ticket.get', { number })) as Answer<TicketDetail>);
    const name = detail.logs.find((log) => log.role === 'agent')?.name;
    assert.equal(name, basename(own.runningLogPath));
    const text = value((await reader.request('ticket.log', { number, name })) as Answer<RunText>);
    assert.equal(text.notes, 'Reproduzco el fallo antes de tocar nada.\n');
    assert.match(text.log, /Reproduzco el fallo[\s\S]*Bash\(pnpm run check\)\n$/);
  });
});

test('a run with no notes of its own gives none: one before them, one whose notes stopped, notes that are a link (jhancarlosmj/conductor#38)', async () => {
  await withOwnDemo(async (own, reader) => {
    const name = 'agent-14-un-ticket-esperando-los-checks--14.log';
    const logs = conductor.logsDir(own.clonePath);
    const notesPath = join(logs, conductor.runNotesFileName(name));
    const [earlier, latest] = [RUN('2026-12-13T08:00:00.000Z'), RUN('2026-12-13T09:00:00.000Z')];
    const read = async (log: string, notes: string | null) => {
      await writeFile(join(logs, name), log);
      await rm(notesPath, { force: true });
      if (notes !== null) await writeFile(notesPath, notes);
      return value((await reader.request('ticket.log', { number: 14, name })) as Answer<RunText>);
    };
    const twoRuns = `\n${earlier}\nBash(ls)\n\n${latest}\nAgent started\nBash(pnpm test)\n`;

    // The notes of the same run as the log's latest: that run's part alone.
    assert.deepEqual(await read(twoRuns, `\n${earlier}\nAntes.\n\n${latest}\nAhora.\n`), {
      log: 'Agent started\nBash(pnpm test)\n',
      notes: 'Ahora.\n',
    });
    // No notes at all, as a run before this change.
    assert.equal((await read(twoRuns, null)).notes, null);
    // Notes of an earlier run only: the latest has none.
    assert.equal((await read(twoRuns, `\n${earlier}\nAntes.\n`)).notes, null);
    // Notes that stopped part way through the run leave out the rest.
    const stopped = `\n${latest}\nBash(ls)\n\n${conductor.RUN_NOTES_STOPPED}ENOSPC\n`;
    assert.equal((await read(stopped, `\n${latest}\nAhora.\n`)).notes, null);
    // A link in the notes' place is never followed.
    const outside = join(own.dir, 'outside.notes');
    await writeFile(outside, `\n${latest}\nsecret line\n`);
    await writeFile(join(logs, name), twoRuns);
    await rm(notesPath, { force: true });
    await symlink(outside, notesPath);
    const linked = value(
      (await reader.request('ticket.log', { number: 14, name })) as Answer<RunText>,
    );
    assert.equal(linked.notes, null);
    assert.ok(!JSON.stringify(linked).includes('secret line'));
  });
});

test('a long run keeps its notes: past 64 KiB of them, and past the end read of both files (jhancarlosmj/conductor#38)', async () => {
  await withOwnDemo(async (own, reader) => {
    const name = 'agent-14-un-ticket-esperando-los-checks--14.log';
    const logs = conductor.logsDir(own.clonePath);
    const latest = RUN('2026-12-13T09:00:00.000Z');
    const read = async (log: string, notes: string) => {
      await writeFile(join(logs, name), log);
      await writeFile(join(logs, conductor.runNotesFileName(name)), notes);
      return value((await reader.request('ticket.log', { number: 14, name })) as Answer<RunText>);
    };
    // 100 KiB told: more than 64 KiB, so the notes' opening line is that far from their end.
    const told = 'Sigo con el siguiente paso.\n'.repeat(3800);
    const longNotes = await read(`\n${latest}\n${told}Bash(ls)\n`, `\n${latest}\n${told}`);
    assert.ok(longNotes.notes?.endsWith('Sigo con el siguiente paso.\n'), 'the notes show');
    // 400 KiB told: neither end read reaches the line that opened the run.
    const more = told.repeat(4);
    const longer = await read(`\n${latest}\n${more}`, `\n${latest}\n${more}`);
    assert.ok(longer.notes?.endsWith('Sigo con el siguiente paso.\n'), 'the notes show');
  });
});

/** A copy of this checkout's `src/`, as another Conductor checkout. */
const conductorCopy = async (): Promise<string> => {
  const copy = await mkdtemp(join(tmpdir(), 'conductor-checkout-'));
  await cp(join(root, 'src'), join(copy, 'src'), { recursive: true });
  return copy;
};

test('the panel says when the Conductor’s code changed under the worker', async () => {
  const checkout = await conductorCopy();
  const reader = await mountWorker(main, {
    host: mockHost({ settings: { ...settingsOf(demo), conductorPath: checkout } }),
  });
  try {
    const first = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.equal(first.codeChanged, false);
    // A `git pull` that changes the journal.
    await appendFile(join(checkout, 'src', 'journal.ts'), '\n// a newer journal\n');
    const next = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.equal(next.codeChanged, true);
  } finally {
    await reader.deactivate();
    await rm(checkout, { recursive: true, force: true });
  }
});

test('the panel asks for no restart when a file the worker did not load changes', async () => {
  const checkout = await conductorCopy();
  const reader = await mountWorker(main, {
    host: mockHost({ settings: { ...settingsOf(demo), conductorPath: checkout } }),
  });
  try {
    const first = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.equal(first.codeChanged, false);
    // A pull that changes only the review and a test: neither is loaded by the worker.
    await appendFile(join(checkout, 'src', 'review.ts'), '\n// a newer review\n');
    await appendFile(join(checkout, 'src', 'journal.test.ts'), '\n// a newer test\n');
    const unchanged = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.equal(unchanged.codeChanged, false);
    // site-roles.ts is loaded, through sandbox-runs.ts.
    await appendFile(join(checkout, 'src', 'site-roles.ts'), '\n// newer roles\n');
    const changed = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    assert.equal(changed.codeChanged, true);
  } finally {
    await reader.deactivate();
    await rm(checkout, { recursive: true, force: true });
  }
});

/**
 * The files of the checkout's `src/` that Node loads for `panel-reads.ts` in a process
 * of its own, with no hook but the one that lists them.
 */
const loadedInOwnProcess = async (): Promise<string[]> => {
  const script = `
    import { registerHooks } from 'node:module';
    const seen = new Set();
    registerHooks({
      resolve(specifier, context, next) {
        const resolved = next(specifier, context);
        seen.add(resolved.url);
        return resolved;
      },
    });
    await import(process.argv.at(-1));
    process.stdout.write(JSON.stringify([...seen]));
  `;
  const src = pathToFileURL(join(root, 'src') + sep).href;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '--eval', script, `${src}panel-reads.ts`],
    { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
  );
  return (JSON.parse(stdout) as string[])
    .filter((url) => url.startsWith(src))
    .map((url) => url.slice(src.length))
    .sort();
};

test('the worker says which files of the Conductor it loaded: all that panel-reads.ts brings in', async () => {
  const code = value((await worker.request('code.get')) as Answer<LoadedCode>);
  assert.equal(code.root, root);
  assert.deepEqual(code.codeFiles, await loadedInOwnProcess());
  assert.ok(code.codeFiles.includes('ticket.ts'));
  assert.ok(!code.codeFiles.some((name) => name.endsWith('.test.ts')));
  assert.equal(code.codeChanged, false);
});

test('nothing the worker runs imports node:module, which the Bun of Orca’s worker lacks', async () => {
  // Orca 1.4.319 runs the worker on Bun: an import of registerHooks stopped it from starting.
  const code = value((await worker.request('code.get')) as Answer<LoadedCode>);
  const plugin = (await readdir(join(root, 'orca-plugin', 'src')))
    .filter((name) => /\.tsx?$/.test(name) && !/\.(test|check)\.tsx?$/.test(name))
    .map((name) => join(root, 'orca-plugin', 'src', name));
  const core = code.codeFiles.map((name) => join(root, 'src', name));
  const importing: string[] = [];
  for (const path of [...plugin, ...core]) {
    if (
      /from\s+['"]node:module['"]|import\(\s*['"]node:module['"]/.test(await readFile(path, 'utf8'))
    ) {
      importing.push(relative(root, path));
    }
  }
  assert.deepEqual(importing, []);
});

test('a project that is not set says what is missing', async () => {
  const empty = await mountWorker(main, { host: mockHost({ settings: {} }) });
  try {
    const answer = (await empty.request('board.get')) as Answer<Board>;
    assert.equal(answer.ok, false);
    assert.match(answer.ok ? '' : answer.problem, /Falta el proyecto/);
  } finally {
    await empty.deactivate();
  }
});

/** Every file under `dir` with its size and content hash. */
const snapshot = async (dir: string): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isDirectory()) {
      found.push(`${path}/`);
      continue;
    }
    const content = await readFile(path);
    const { mtimeMs } = await stat(path);
    found.push(`${path} ${mtimeMs} ${createHash('sha1').update(content).digest('hex')}`);
  }
  return found.sort();
};

test('a label in other case puts the ticket in the column the tick gives it (jhancarlosmj/conductor#65)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-panel-'));
  const other = await createDemo(dir, conductor);
  const issuesPath = join(dir, 'tracker', 'issues.json');
  const open = (number: number, labels: string[]) => ({
    number,
    title: `Ticket ${number}`,
    url: `https://github.com/demo/conductor-demo/issues/${number}`,
    state: 'OPEN',
    labels: labels.map((name) => ({ name })),
    blockedBy: { nodes: [], totalCount: 0 },
  });
  const listed = JSON.parse(await readFile(issuesPath, 'utf8')) as unknown[];
  await writeFile(
    issuesPath,
    JSON.stringify([
      ...listed,
      open(40, ['Ready-For-Agent']),
      open(41, ['READY-FOR-AGENT', 'Agent:Review']),
      open(42, ['Ready-For-Agent', 'Conductor:Paused']),
      // Closed: the listing of closed issues by state label finds it as GitHub's filter does.
      { ...open(43, ['Agent:Done']), state: 'CLOSED', closedAt: '2026-12-13T09:00:00Z' },
    ]),
  );
  const config = await conductor.loadConfig(other.configPath);
  assert.equal(config.readyLabel, 'ready-for-agent');
  const mounted = await mountWorker(main, { host: mockHost({ settings: settingsOf(other) }) });
  try {
    const shown = value((await mounted.request('board.get')) as Answer<Board>);
    const issues = await new conductor.GitHubIssues(
      config.tracker.repo,
      readOnly(execGh(other.ghPath)),
    ).list({ state: 'open' });
    const issue = (number: number) => {
      const found = issues.find((each) => each.number === number);
      if (!found) assert.fail(`#${number} is not listed`);
      return found;
    };
    // What the tick decides on each: 40 and 42 ready, 41 in agent:review.
    assert.equal(conductor.isReady(issue(40), config.readyLabel), true);
    assert.equal(issue(41).state, 'agent:review');
    assert.equal(conductor.isBraked(issue(42)), true);
    assert.ok(column(shown, 'ready')?.includes(40), JSON.stringify(column(shown, 'ready')));
    assert.ok(column(shown, 'agent:review')?.includes(41));
    const cards = shown.columns.flatMap((each) => each.cards);
    assert.deepEqual(
      cards.filter((card) => card.number === 42).map((card) => card.braked),
      [true],
    );
    assert.ok(column(shown, 'ready')?.includes(42));
    assert.ok(
      column(shown, 'agent:done')?.includes(43),
      JSON.stringify(column(shown, 'agent:done')),
    );
  } finally {
    await mounted.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the board lists the open issues and the closed ones with a state label, and views the pinned one only when the listings lack it (jhancarlosmj/conductor#42)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-panel-'));
  const other = await createDemo(dir, conductor, { paused: true });
  const issuesPath = join(dir, 'tracker', 'issues.json');
  const listed = JSON.parse(await readFile(issuesPath, 'utf8')) as { number: number }[];
  await writeFile(issuesPath, JSON.stringify(listed.filter((issue) => issue.number !== 1)));
  const mounted = await mountWorker(main, { host: mockHost({ settings: settingsOf(other) }) });
  try {
    const shown = value((await mounted.request('board.get')) as Answer<Board>);
    // The pause label came from the view of the pinned issue.
    assert.equal(shown.brake.global, true);
    const calls = (await readFile(other.ghCallsPath, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => line.replace(/\t$/, '').split('\t'));
    const list = calls.find((args) => args[0] === 'issue' && args[1] === 'list') ?? [];
    assert.equal(list[list.indexOf('--state') + 1], 'open');
    assert.equal(list[list.indexOf('--limit') + 1], '2000');
    assert.deepEqual(
      calls.filter((args) => args[1] === 'view').map((args) => args.slice(0, 3)),
      [['issue', 'view', '1']],
    );
  } finally {
    await mounted.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an issue that moves between the two listings of a board read is shown once, and one that falls between them is read on its own (jhancarlosmj/conductor#42)', async () => {
  type Issue = Parameters<typeof mergeListings>[2][number];
  const issue = (number: number, open: boolean, state: string | null, updatedAt: string) =>
    ({ number, open, state, updatedAt, title: `#${number}` }) as unknown as Issue;
  const viewed: number[] = [];
  const reader = {
    view: async (number: number) => {
      viewed.push(number);
      // #7 was reopened between the listings; #8 was closed with its state label taken off.
      return number === 7
        ? issue(7, true, 'agent:review', '2026-12-22T10:05:00Z')
        : issue(8, false, null, '2026-12-22T10:05:00Z');
    },
  } as unknown as Parameters<typeof mergeListings>[0];
  const previous = new Map([7, 8, 9].map((number) => [number, issue(number, true, null, 'x')]));
  const merged = await mergeListings(
    reader,
    previous,
    [issue(5, true, 'agent:review', '2026-12-22T10:00:00Z'), issue(9, true, null, 'y')],
    [issue(5, false, 'agent:done', '2026-12-22T10:01:00Z')],
  );
  const byNumber = new Map(merged.map((one) => [one.number, one]));
  assert.deepEqual([...byNumber.keys()].sort(), [5, 7, 9]);
  assert.equal(merged.filter((one) => one.number === 5).length, 1);
  assert.equal(byNumber.get(5)?.state, 'agent:done');
  assert.equal(byNumber.get(7)?.open, true);
  assert.deepEqual(viewed.sort(), [7, 8]);
});

test('the board lists no closed issue without a state label, and is the board a listing of every issue gives (jhancarlosmj/conductor#42)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-panel-'));
  const other = await createDemo(dir, conductor);
  const issuesPath = join(dir, 'tracker', 'issues.json');
  const issue = (number: number, labels: string[], fields: Record<string, unknown> = {}) => ({
    number,
    title: `Ticket ${number}`,
    url: `https://github.com/demo/conductor-demo/issues/${number}`,
    state: 'CLOSED',
    closedAt: `2026-12-13T0${number % 10}:00:00Z`,
    labels: labels.map((name) => ({ name })),
    blockedBy: { nodes: [], totalCount: 0 },
    ...fields,
  });
  const listed = JSON.parse(await readFile(issuesPath, 'utf8')) as unknown[];
  await writeFile(
    issuesPath,
    JSON.stringify([
      ...listed,
      issue(30, ['ready-for-agent']),
      issue(31, []),
      issue(32, ['agent:done']),
      issue(33, ['needs-decision']),
      issue(34, ['agent:review', 'needs-decision']),
      // A closed card still shows an open blocker, as the full listing gave it.
      issue(35, ['agent:done'], {
        blockedBy: { nodes: [{ number: 10, state: 'OPEN' }], totalCount: 1 },
      }),
    ]),
  );
  const config = await conductor.loadConfig(other.configPath);
  /** The board as readBoard read it before jhancarlosmj/conductor#42: every issue in one listing. */
  const everyIssue = async (): Promise<Board> => {
    const gh = readOnly(execGh(other.ghPath));
    const reader = new conductor.GitHubIssues(config.tracker.repo, gh);
    const issues = await reader.list({ state: 'all' });
    const shown = boardIssues(conductor, config, issues);
    const pinned =
      issues.find((issue) => issue.number === config.pinnedIssue) ??
      (await reader.view(config.pinnedIssue));
    const journal = journalReader(conductor, config.clonePath);
    const records = new Map<number, RecordReading>();
    for (const issue of shown) records.set(issue.number, await journal.record(issue.number));
    const since = await new LabelChanges().since(
      new GitHubReader(config.tracker.repo, gh, conductor.sameLabel),
      shown,
      [...conductor.TICKET_STATES, config.readyLabel],
    );
    const triage = await readTriageBoard(conductor, config, issues);
    return buildBoard(conductor, config, { issues, pinned, records, since, readAt: 0, triage });
  };
  const mounted = await mountWorker(main, { host: mockHost({ settings: settingsOf(other) }) });
  try {
    const shown = value((await mounted.request('board.get')) as Answer<Board>);
    const calls = (await readFile(other.ghCallsPath, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => line.replace(/\t$/, '').split('\t'));
    // Only when each was read differs.
    assert.deepEqual({ ...shown, readAt: 0 }, await everyIssue());
    assert.deepEqual(column(shown, 'agent:done'), [35, 32, 16]);
    assert.deepEqual(column(shown, 'needs-decision'), [15, 17, 18, 33, 34]);
    // No listing of the closed issues as a whole: the open ones, then the closed ones that
    // carry a state label, through GraphQL.
    const lists = calls.filter((args) => args[1] === 'list');
    assert.deepEqual(
      lists.map((args) => args[args.indexOf('--state') + 1]),
      ['open'],
    );
    const closed = calls.filter((args) => args.some((arg) => arg.includes('states: CLOSED')));
    assert.equal(closed.length, 1);
    const query = closed[0]?.find((arg) => arg.startsWith('query=')) ?? '';
    assert.ok(query.includes(`labels: ${JSON.stringify(conductor.TICKET_STATES)}`), query);
  } finally {
    await mounted.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a second read of the board asks GitHub for no label timeline while the labels stay; a worker that restarts asks again (jhancarlosmj/conductor#35)', async () => {
  const fresh = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  // The two listings run at once, so their order in the log is not fixed: each read's
  // calls are compared sorted (jhancarlosmj/conductor#42).
  const calls = async () =>
    (await readFile(fresh.ghCallsPath, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) =>
        line.includes('states: CLOSED') ? 'closed listing' : line.split('\t').slice(0, 2).join(' '),
      );
  let reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(fresh) }) });
  try {
    const first = value((await reader.request('board.get')) as Answer<Board>);
    const afterFirst = (await calls()).length;
    const second = value((await reader.request('board.get')) as Answer<Board>);
    const read = async (from: number, to?: number) => (await calls()).slice(from, to).sort();
    assert.deepEqual(await read(0, afterFirst), ['api graphql', 'closed listing', 'issue list']);
    assert.deepEqual(await read(afterFirst), ['closed listing', 'issue list']);
    assert.deepEqual(second.columns, first.columns);
    const beforeRestart = (await calls()).length;
    await reader.deactivate();
    reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(fresh) }) });
    value((await reader.request('board.get')) as Answer<Board>);
    assert.deepEqual(await read(beforeRestart), ['api graphql', 'closed listing', 'issue list']);
  } finally {
    await reader.deactivate();
    await rm(fresh.dir, { recursive: true, force: true });
  }
});

test('the panel writes nothing: no tracker write; clone, tick log and checkout as they were', async () => {
  const fresh = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  const checkout = await conductorCopy();
  const everything = async () => [
    ...(await snapshot(fresh.clonePath)),
    ...(await snapshot(checkout)),
    ...(await snapshot(dirname(fresh.tickLogPath))).filter((line) =>
      line.startsWith(`${fresh.tickLogPath} `),
    ),
  ];
  const before = await everything();
  assert.ok(before.some((line) => line.startsWith(`${fresh.tickLogPath} `)));
  const reader = await mountWorker(main, {
    host: mockHost({ settings: { ...settingsOf(fresh), conductorPath: checkout } }),
  });
  try {
    value((await reader.request('board.get')) as Answer<Board>);
    for (const number of [10, 13, 14, 15, 16, 17, 18, 99]) {
      const detail = value(
        (await reader.request('ticket.get', { number })) as Answer<TicketDetail>,
      );
      // Each log the detail lists, read as the panel reads one it unfolds.
      for (const { name } of detail.logs) {
        value((await reader.request('ticket.log', { number, name })) as Answer<RunText>);
      }
    }
    const live = value((await reader.request('live.next', { after: null })) as Answer<Live>);
    // A stale version goes through the wait's own reads before it answers.
    value((await reader.request('live.next', { after: `${live.version}-old` })) as Answer<Live>);
    assert.deepEqual(reader.refusals, []);
  } finally {
    await reader.deactivate();
  }
  assert.deepEqual(await everything(), before);

  const calls = (await readFile(fresh.ghCallsPath, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/\t$/, '').split('\t'));
  // A detail takes its issue from the board's listing; one in needs-decision views its
  // thread and when its state last changed, and one the listing lacks views its issue
  // (jhancarlosmj/conductor#36). The board's two listings run at once, in either order
  // (jhancarlosmj/conductor#42).
  // A thread's comments are read by REST (jhancarlosmj/conductor#63).
  const named = calls.map((args) =>
    args[0] === 'api' && args[1] !== 'graphql'
      ? args.join(' ')
      : args.slice(0, args[1] === 'view' ? 3 : 2).join(' '),
  );
  const comments = (number: number) =>
    `api ${conductor.commentsPath(DEMO_REPO, number)} --paginate --slurp`;
  assert.deepEqual(named.slice(0, 2).sort(), ['api graphql', 'issue list']);
  assert.deepEqual(named.slice(2), [
    'api graphql',
    'issue view 15',
    comments(15),
    'api graphql',
    'issue view 18',
    comments(18),
    'api graphql',
    'issue view 99',
  ]);
  for (const args of calls) assert.ok(isReadCommand(args), args.join(' '));
  // Every write the Conductor's tracker makes goes through one of these gh commands.
  // The REST read of a thread's comments, with no option but its pages, is the one GET.
  const writes =
    /^(issue (edit|comment|close|reopen|create)|pr |label |api (?!graphql |repos\/[\w.-]+\/[\w.-]+\/issues\/\d+\/comments\?per_page=100 --paginate --slurp$))/;
  for (const args of calls) assert.ok(!writes.test(args.join(' ')), args.join(' '));
  await rm(fresh.dir, { recursive: true, force: true });
  await rm(checkout, { recursive: true, force: true });
});

test('the plugin imports the Conductor only through panel-reads.ts, and the demo its fixtures', () => {
  // The worker loaded the checkout and its copies in the tests above.
  assert.ok(
    coreImports.some(
      ({ from, to }) =>
        from === `src${sep}conductor.ts` && to === join(root, 'src', 'panel-reads.ts'),
    ),
    JSON.stringify(coreImports),
  );
  const fixturesMay = (from: string) => from === `src${sep}demo.ts`;
  for (const { from, to } of coreImports) {
    const allowed =
      basename(to) === 'panel-reads.ts' ||
      (basename(to) === 'panel-fixtures.ts' && fixturesMay(from));
    assert.ok(allowed && basename(dirname(to)) === 'src', `${from} imports ${to}`);
  }
});
