// A ticket in needs-decision handed back to its agent from the panel
// (jhancarlosmj/conductor#40): the worker reads the issue again, posts the person's comment
// if they wrote one, then removes the label, the panel's second write (ADR 0014). Each
// test runs on a demonstration project of its own, with a stand-in `gh` that notes each
// call, so a person's change to the issue can be written into its files.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { before } from 'node:test';
import { assert, mockHost, mountWorker, test } from 'orca/testing';
import { loadConductor, type Conductor } from './conductor.ts';
import {
  createDemo,
  DEMO_REPO,
  readDemoComments,
  restComment,
  writeDemoComments,
  type Demo,
} from './demo.ts';
import { readOnly, WriteRefusedError } from './github.ts';
import { NeedsDecisionRemover } from './hand-back.ts';
import type { Answer, Board, HandBackAnswer } from './protocol.ts';
import * as main from './worker.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

let conductor: Conductor;

before(async () => {
  conductor = await loadConductor(root);
});

const COMMENT = ['issue', 'comment', '15', '-R', DEMO_REPO, '--body-file', '-'];
const REMOVE = ['issue', 'edit', '15', '-R', DEMO_REPO, '--remove-label', 'needs-decision'];

/** Each call the stand-in `gh` got, as its arguments; none before the first. */
const ghCalls = async (demo: Demo): Promise<string[][]> => {
  const log = await readFile(demo.ghCallsPath, 'utf8').catch(() => '');
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/\t$/, '').split('\t'));
};

const ghInput = (demo: Demo): Promise<string> => readFile(demo.ghInputPath, 'utf8').catch(() => '');

/** The REST read of an issue's comments, every page (jhancarlosmj/conductor#63): a GET. */
const COMMENTS_READ =
  /^api\trepos\/demo\/conductor-demo\/issues\/\d+\/comments\?per_page=100\t--paginate\t--slurp$/;

const writes = (calls: readonly string[][]) =>
  calls.filter(
    (args) =>
      !['issue list', 'issue view', 'api graphql'].includes(args.slice(0, 2).join(' ')) &&
      !COMMENTS_READ.test(args.join('\t')),
  );

/** Rewrites what `gh issue view <number>` prints, as a person changing the issue would. */
const changeIssue = async (
  demo: Demo,
  number: number,
  change: (issue: { state: string; labels: { name: string }[] }) => void,
) => {
  const path = join(demo.dir, 'tracker', `issue-${number}.json`);
  const issue = JSON.parse(await readFile(path, 'utf8'));
  change(issue);
  await writeFile(path, JSON.stringify(issue));
};

/** A worker on a demo of its own that has read the board, and what `gh` got from then on. */
const withWorker = async (
  use: (
    request: (input: { number: number; body: string }) => Promise<HandBackAnswer>,
    demo: Demo,
    since: () => Promise<string[][]>,
  ) => Promise<void>,
) => {
  const demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-hand-back-')), conductor);
  const worker = await mountWorker(main, {
    host: mockHost({
      settings: {
        projectConfig: demo.configPath,
        conductorPath: root,
        tickLog: demo.tickLogPath,
        ghPath: demo.ghPath,
      },
    }),
  });
  try {
    const board = (await worker.request('board.get')) as Answer<Board>;
    assert.ok(board.ok);
    const before = (await ghCalls(demo)).length;
    await use(
      async (input) =>
        (await worker.request('ticket.handBack', {
          ...input,
          project: demo.configPath,
        })) as HandBackAnswer,
      demo,
      async () => (await ghCalls(demo)).slice(before),
    );
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
    await rm(demo.dir, { recursive: true, force: true });
  }
};

test('a hand-back reads the issue again, posts the comment and then removes needs-decision, with only those two writes (jhancarlosmj/conductor#40)', async () => {
  await withWorker(async (handBack, demo, since) => {
    const body = 'Un aviso, con el texto «Nada todavía».';
    assert.deepEqual(await handBack({ number: 15, body }), { ok: true, value: null });
    const calls = await since();
    assert.deepEqual(
      calls.map((args) => args.slice(0, 3).join(' ')),
      [
        'issue view 15',
        `api ${conductor.commentsPath(DEMO_REPO, 15)} --paginate`,
        'issue comment 15',
        'issue edit 15',
      ],
    );
    assert.deepEqual(writes(calls), [COMMENT, REMOVE]);
    assert.equal(await ghInput(demo), body);
  });
});

test('a hand-back without a comment only removes needs-decision (jhancarlosmj/conductor#40)', async () => {
  await withWorker(async (handBack, demo, since) => {
    assert.deepEqual(await handBack({ number: 15, body: '  \n' }), { ok: true, value: null });
    assert.deepEqual(writes(await since()), [REMOVE]);
    assert.equal(await ghInput(demo), '');
  });
});

test('a ticket closed, in another state or with two state labels since the board was read is not written on, and the answer says what the worker found (jhancarlosmj/conductor#40)', async () => {
  const cases: {
    change: (issue: { state: string; labels: { name: string }[] }) => void;
    found: RegExp;
  }[] = [
    {
      change: (issue) => {
        issue.state = 'CLOSED';
      },
      found: /cerrado/,
    },
    {
      change: (issue) => {
        issue.labels = [{ name: 'ready-for-agent' }, { name: 'agent:queued' }];
      },
      found: /agent:queued/,
    },
    {
      change: (issue) => {
        issue.labels = [{ name: 'ready-for-agent' }];
      },
      found: /sin estado/,
    },
    {
      change: (issue) => {
        issue.labels.push({ name: 'agent:review' });
      },
      found: /needs-decision \+ agent:review/,
    },
  ];
  for (const { change, found } of cases) {
    await withWorker(async (handBack, demo, since) => {
      await changeIssue(demo, 15, change);
      const answer = await handBack({ number: 15, body: 'Un aviso.' });
      assert.equal(answer.ok, false);
      if (answer.ok) return;
      assert.match(answer.problem, found);
      assert.equal(answer.posted, false);
      assert.deepEqual(writes(await since()), []);
      assert.equal(await ghInput(demo), '');
    });
  }
  // A ticket the board already lists in conflict, read again in conflict.
  await withWorker(async (handBack, _demo, since) => {
    const answer = await handBack({ number: 17, body: '' });
    assert.equal(answer.ok, false);
    assert.deepEqual(writes(await since()), []);
  });
});

test('a label removal that fails after the comment is posted says so, and the comment is not posted again (jhancarlosmj/conductor#40)', async () => {
  await withWorker(async (handBack, demo, since) => {
    await writeFile(join(demo.dir, 'tracker', 'edit-fails'), 'HTTP 502: Bad Gateway');
    const answer = await handBack({ number: 15, body: 'Un aviso.' });
    assert.equal(answer.ok, false);
    if (answer.ok) return;
    assert.equal(answer.posted, true);
    assert.match(answer.problem, /ya está en GitHub/);
    assert.match(answer.problem, /needs-decision sigue puesta/);
    assert.match(answer.problem, /HTTP 502: Bad Gateway/);
    assert.deepEqual(writes(await since()), [COMMENT, REMOVE]);
    assert.equal(await ghInput(demo), 'Un aviso.');
  });
});

test('a hand-back sent again after GitHub took its comment does not post the comment twice (jhancarlosmj/conductor#40)', async () => {
  await withWorker(async (handBack, demo, since) => {
    await writeFile(join(demo.dir, 'tracker', 'edit-fails'), 'HTTP 502: Bad Gateway');
    const body = 'Un aviso.';
    assert.equal((await handBack({ number: 15, body })).ok, false);
    // GitHub kept the comment; the person sends the same draft again, once the edit works.
    await writeDemoComments(demo.dir, 15, [
      ...(await readDemoComments(demo.dir, 15)),
      restComment('person', body, new Date().toISOString()),
    ]);
    await rm(join(demo.dir, 'tracker', 'edit-fails'));
    const before = (await since()).length;
    assert.deepEqual(await handBack({ number: 15, body }), { ok: true, value: null });
    assert.deepEqual(writes((await since()).slice(before)), [REMOVE]);
  });
});

test('a hand-back off the board, or with a comment that carries the Conductor’s mark, writes nothing (jhancarlosmj/conductor#40)', async () => {
  await withWorker(async (handBack, _demo, since) => {
    for (const request of [
      { number: 99, body: '' },
      { number: 15, body: `Hecho.\n\n${conductor.CONDUCTOR_MARK}` },
      { number: 15, body: `Hecho.\n\n${conductor.CONDUCTOR_FOOTER}` },
    ]) {
      const answer = await handBack(request);
      assert.equal(answer.ok, false, JSON.stringify(request));
    }
    assert.deepEqual(writes(await since()), []);
  });
});

test('the hand-back writer runs one command, and readOnly() still refuses it and every other write (jhancarlosmj/conductor#40)', async () => {
  const ran: string[][] = [];
  await new NeedsDecisionRemover(DEMO_REPO, async (args) => {
    ran.push([...args]);
    return '';
  }).remove(15);
  assert.deepEqual(ran, [REMOVE]);

  const refused: string[][] = [];
  const gh = readOnly(async (args) => {
    refused.push([...args]);
    return '';
  });
  for (const args of [
    REMOVE,
    COMMENT,
    ['issue', 'edit', '15', '-R', DEMO_REPO, '--remove-label', 'agent:review'],
    ['issue', 'edit', '15', '-R', DEMO_REPO, '--add-label', 'needs-decision'],
    ['issue', 'close', '15', '-R', DEMO_REPO],
    ['label', 'delete', 'needs-decision', '-R', DEMO_REPO],
    ['api', `repos/${DEMO_REPO}/issues/15/labels/needs-decision`, '-X', 'DELETE'],
    [
      'api',
      'graphql',
      '-f',
      'query=mutation { removeLabelsFromLabelable(input: {}) { clientMutationId } }',
    ],
  ]) {
    const refusal = await gh(args).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(refusal instanceof WriteRefusedError, args.join(' '));
  }
  assert.deepEqual(refused, []);
});
