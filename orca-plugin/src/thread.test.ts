// A ticket's conversation in the worker (jhancarlosmj/conductor#39): the issue and its
// comments, read only when the panel unfolds them, and a person's comment, the panel's one
// write on the tracker (ADR 0013). It runs on the demonstration project, with a stand-in
// `gh` that notes each call and keeps what a comment sends on its standard input.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before } from 'node:test';
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing';
import { loadConductor, type Conductor } from './conductor.ts';
import {
  createDemo,
  DEMO_REPO,
  DEMO_TICKETS,
  restComment,
  writeDemoComments,
  type Demo,
} from './demo.ts';
import { readOnly, WriteRefusedError } from './github.ts';
import type { Answer, Board, Conversation, HandBackAnswer, TicketDetail } from './protocol.ts';
import * as main from './worker.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

let conductor: Conductor;
let demo: Demo;
let worker: TestWorker;

const settingsOf = (demo: Demo) => ({
  projectConfig: demo.configPath,
  conductorPath: root,
  tickLog: demo.tickLogPath,
  ghPath: demo.ghPath,
});

const value = <T>(answer: Answer<T>): T => {
  if (!answer.ok) assert.fail(answer.problem);
  return answer.value;
};

/** Each call the stand-in `gh` got, as its arguments; none before the first. */
const ghCalls = async (demo: Demo): Promise<string[][]> => {
  const log = await readFile(demo.ghCallsPath, 'utf8').catch(() => '');
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/\t$/, '').split('\t'));
};

/** What the stand-in `gh` read on its standard input, every comment after the last. */
const ghInput = (demo: Demo): Promise<string> => readFile(demo.ghInputPath, 'utf8').catch(() => '');

/** The fields a `gh issue view` call asked for. */
const fieldsOf = (args: readonly string[]) => args[args.indexOf('--json') + 1] ?? '';

before(async () => {
  conductor = await loadConductor(root);
  demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-thread-')), conductor);
  worker = await mountWorker(main, { host: mockHost({ settings: settingsOf(demo) }) });
  value((await worker.request('board.get')) as Answer<Board>);
});

after(async () => {
  await worker.deactivate();
  await rm(demo.dir, { recursive: true, force: true });
});

test('the conversation gives the body and the comments in order, with author and time, the Conductor’s marked and without mark or footer (jhancarlosmj/conductor#39)', async () => {
  const conversation = value(
    (await worker.request('ticket.thread', { number: 15 })) as Answer<Conversation>,
  );
  assert.deepEqual(conversation, {
    url: `https://github.com/${DEMO_REPO}/issues/15`,
    posts: [
      {
        kind: 'issue',
        author: 'demo',
        at: '2026-11-30T11:00:00Z',
        body: 'Que la lista vacía diga algo.',
        fromConductor: false,
      },
      {
        kind: 'comment',
        author: 'demo',
        at: '2026-12-13T09:50:00Z',
        body: 'Lanzo el agente.',
        fromConductor: true,
      },
      {
        kind: 'comment',
        author: 'demo',
        at: '2026-12-13T10:00:00Z',
        body: 'El agente pregunta: ¿El caso vacío muestra un aviso o nada?\n\n- Un aviso\n- Nada',
        fromConductor: true,
      },
      {
        kind: 'comment',
        author: 'demo',
        at: '2026-12-13T10:05:00Z',
        body: 'Lo miro mañana.',
        fromConductor: false,
      },
    ],
  });
  for (const post of conversation.posts) {
    assert.ok(!post.body.includes(conductor.CONDUCTOR_MARK), post.body);
    assert.ok(!post.body.includes(conductor.CONDUCTOR_FOOTER), post.body);
  }
});

test('opening the detail reads no thread; unfolding the conversation does (jhancarlosmj/conductor#39)', async () => {
  // #14 is in review: its detail reads no thread for a decision reason (jhancarlosmj/conductor#36).
  const before = (await ghCalls(demo)).length;
  value((await worker.request('ticket.get', { number: 14 })) as Answer<TicketDetail>);
  assert.deepEqual((await ghCalls(demo)).slice(before), []);

  value((await worker.request('ticket.thread', { number: 14 })) as Answer<Conversation>);
  const calls = (await ghCalls(demo)).slice(before);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.slice(0, 5), ['issue', 'view', '14', '-R', DEMO_REPO]);
  assert.ok(!fieldsOf(calls[0] ?? []).includes('comments'));
  // The comments by REST, every page, so an App's login keeps its [bot] (jhancarlosmj/conductor#63).
  assert.deepEqual(calls[1], [
    'api',
    conductor.commentsPath(DEMO_REPO, 14),
    '--paginate',
    '--slurp',
  ]);
});

test('the conversation of a number off the board is refused without calling gh (jhancarlosmj/conductor#39)', async () => {
  const before = (await ghCalls(demo)).length;
  const answer = (await worker.request('ticket.thread', { number: 99 })) as Answer<Conversation>;
  assert.equal(answer.ok, false);
  assert.deepEqual((await ghCalls(demo)).slice(before), []);
});

test('a comment runs only gh issue comment, with the number, the configuration’s repo and the body on standard input (jhancarlosmj/conductor#39)', async () => {
  const before = (await ghCalls(demo)).length;
  const inputBefore = await ghInput(demo);
  const body = 'Que muestre un aviso.\n\nCon el texto «Nada todavía».';
  const project = demo.configPath;
  assert.deepEqual(await worker.request('ticket.comment', { number: 15, body, project }), {
    ok: true,
    value: null,
  });
  assert.deepEqual((await ghCalls(demo)).slice(before), [
    ['issue', 'comment', '15', '-R', DEMO_REPO, '--body-file', '-'],
  ]);
  assert.equal((await ghInput(demo)).slice(inputBefore.length), body);
});

test('a comment on a number off the board, an empty one, or one that carries the Conductor’s mark or footer is refused without calling gh (jhancarlosmj/conductor#39)', async () => {
  const before = (await ghCalls(demo)).length;
  const refused = [
    { number: 99, body: 'Un ticket que no está en el tablero.' },
    { number: 15, body: '' },
    { number: 15, body: '  \n\t ' },
    { number: 15, body: `Hecho.\n\n${conductor.CONDUCTOR_MARK}` },
    { number: 15, body: `Hecho.\n\n${conductor.CONDUCTOR_FOOTER}` },
    { number: 15, body: `${conductor.CONDUCTOR_MARK} y después más texto` },
  ];
  for (const request of refused) {
    const answer = (await worker.request('ticket.comment', {
      ...request,
      project: demo.configPath,
    })) as Answer<null>;
    assert.equal(answer.ok, false, JSON.stringify(request));
  }
  assert.deepEqual((await ghCalls(demo)).slice(before), []);
});

test('the comment checks its body before it reads anything, in a worker that has not read the board (jhancarlosmj/conductor#39)', async () => {
  const fresh = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-thread-')), conductor);
  const reader = await mountWorker(main, { host: mockHost({ settings: settingsOf(fresh) }) });
  try {
    const empty = (await reader.request('ticket.comment', {
      number: 15,
      body: '',
      project: fresh.configPath,
    })) as Answer<null>;
    assert.equal(empty.ok, false);
    assert.deepEqual(await ghCalls(fresh), []);
    // With no board read yet, the worker lists the issues to tell whether one is on the board.
    const off = (await reader.request('ticket.comment', {
      number: 99,
      body: 'Hola.',
      project: fresh.configPath,
    })) as Answer<null>;
    assert.equal(off.ok, false);
    assert.deepEqual(
      (await ghCalls(fresh)).map((args) => args.slice(0, 2).join(' ')),
      ['issue list'],
    );
  } finally {
    await reader.deactivate();
    await rm(fresh.dir, { recursive: true, force: true });
  }
});

test('a comment or a hand-back written on another project than the one the worker has now writes nothing (jhancarlosmj/conductor#48)', async () => {
  const before = (await ghCalls(demo)).length;
  const other = join(dirname(demo.configPath), 'other.json');
  const comment = (await worker.request('ticket.comment', {
    number: 15,
    body: 'Para el otro proyecto.',
    project: other,
  })) as Answer<null>;
  assert.equal(comment.ok, false);
  assert.match(comment.ok ? '' : comment.problem, /El proyecto cambió/);
  const handBack = (await worker.request('ticket.handBack', {
    number: 15,
    body: 'Para el otro proyecto.',
    project: other,
  })) as HandBackAnswer;
  assert.deepEqual(handBack.ok ? null : handBack.posted, false);
  assert.deepEqual((await ghCalls(demo)).slice(before), []);
});

test('every other gh command is still refused by readOnly() (jhancarlosmj/conductor#39)', async () => {
  const ran: string[][] = [];
  const gh = readOnly(async (args) => {
    ran.push([...args]);
    return '';
  });
  for (const args of [
    ['issue', 'comment', '15', '-R', DEMO_REPO, '--body-file', '-'],
    ['issue', 'comment', '15', '-R', DEMO_REPO, '--body', 'Hola.'],
    ['issue', 'edit', '15', '-R', DEMO_REPO, '--remove-label', 'needs-decision'],
    ['issue', 'close', '15', '-R', DEMO_REPO],
    ['issue', 'create', '-R', DEMO_REPO, '--title', 'x'],
    ['pr', 'merge', '3', '-R', DEMO_REPO],
    ['api', `repos/${DEMO_REPO}/issues/15/comments`, '-f', 'body=Hola.'],
    ['api', 'graphql', '-f', 'query=mutation { addComment(input: {}) { clientMutationId } }'],
  ]) {
    const refusal = await gh(args).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(refusal instanceof WriteRefusedError, args.join(' '));
  }
  assert.deepEqual(ran, []);
});

test('once the project ticks as its App, a mark after the change is a person’s text, in the conversation and the reason alike (jhancarlosmj/conductor#63)', async () => {
  // The host keeps when the project's first tick as the App ran: here, between the two
  // comments #15 got with the mark, both written by the demo's trusted author.
  const hostDir = await mkdtemp(join(tmpdir(), 'conductor-thread-host-'));
  const record = conductor.appRecordPath(hostDir, 'demo');
  await mkdir(dirname(record), { recursive: true });
  await writeFile(
    record,
    JSON.stringify({ since: '2026-12-13T09:55:00Z', apps: ['conductor-demo[bot]'] }),
  );
  const reader = await mountWorker(main, {
    host: mockHost({ settings: { ...settingsOf(demo), hostDir } }),
  });
  try {
    value((await reader.request('board.get')) as Answer<Board>);
    const conversation = value(
      (await reader.request('ticket.thread', {
        number: DEMO_TICKETS.decision.number,
      })) as Answer<Conversation>,
    );
    assert.deepEqual(
      conversation.posts.map((post) => [post.at, post.fromConductor]),
      [
        ['2026-11-30T11:00:00Z', false],
        ['2026-12-13T09:50:00Z', true],
        ['2026-12-13T10:00:00Z', false],
        ['2026-12-13T10:05:00Z', false],
      ],
    );
    // Kept whole, its mark and footer included: it is no longer the Conductor's.
    assert.ok(conversation.posts[2]?.body.endsWith(conductor.CONDUCTOR_MARK));
    const detail = value(
      (await reader.request('ticket.get', {
        number: DEMO_TICKETS.decision.number,
      })) as Answer<TicketDetail>,
    );
    assert.equal(detail.issue.ok && detail.issue.value.decisionReason, null);
  } finally {
    await reader.deactivate();
    await rm(hostDir, { recursive: true, force: true });
  }
});

test('a comment GitHub’s REST API names `<slug>[bot]` is the Conductor’s; a person whose login is the slug is not, mark or none (jhancarlosmj/conductor#63)', async () => {
  const own = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-thread-app-')), conductor);
  const hostDir = await mkdtemp(join(tmpdir(), 'conductor-thread-host-'));
  const record = conductor.appRecordPath(hostDir, 'demo');
  await mkdir(dirname(record), { recursive: true });
  const APP = 'conductor-demo[bot]';
  await writeFile(record, JSON.stringify({ since: '2026-12-13T09:55:00Z', apps: [APP] }));
  const marked = (text: string) =>
    `${text}\n\n${conductor.CONDUCTOR_FOOTER}\n\n${conductor.CONDUCTOR_MARK}`;
  const { number } = DEMO_TICKETS.decision;
  await writeDemoComments(own.dir, number, [
    restComment('demo', marked('Lanzo el agente.'), '2026-12-13T09:50:00Z'),
    restComment(APP, marked('El agente pregunta: ¿A o B?'), '2026-12-13T10:00:00Z'),
    restComment(
      'conductor-demo',
      marked('Me hago pasar por el Conductor.'),
      '2026-12-13T10:02:00Z',
    ),
    restComment('conductor-demo', 'Sin marca.', '2026-12-13T10:03:00Z'),
  ]);
  const reader = await mountWorker(main, {
    host: mockHost({ settings: { ...settingsOf(own), hostDir } }),
  });
  try {
    value((await reader.request('board.get')) as Answer<Board>);
    const conversation = value(
      (await reader.request('ticket.thread', { number })) as Answer<Conversation>,
    );
    assert.deepEqual(
      conversation.posts.map((post) => [post.author, post.body, post.fromConductor]),
      [
        ['demo', 'Que la lista vacía diga algo.', false],
        ['demo', 'Lanzo el agente.', true],
        [APP, 'El agente pregunta: ¿A o B?', true],
        ['conductor-demo', marked('Me hago pasar por el Conductor.'), false],
        ['conductor-demo', 'Sin marca.', false],
      ],
    );
    // The reason it waits is the App's last comment, never the one that only looks like it.
    const detail = value((await reader.request('ticket.get', { number })) as Answer<TicketDetail>);
    assert.equal(
      detail.issue.ok && detail.issue.value.decisionReason,
      'El agente pregunta: ¿A o B?',
    );
  } finally {
    await reader.deactivate();
    await rm(hostDir, { recursive: true, force: true });
    await rm(own.dir, { recursive: true, force: true });
  }
});
