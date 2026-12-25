// The triage label a person picks in the panel (ADR 0017, jhancarlosmj/conductor#59): the
// third writer knows one command and a closed list of labels, and readOnly() still refuses
// that command and every other write. The worker reads the issue again, posts the person's
// comment if they wrote one, then puts the label. Each worker test runs on a demonstration
// project of its own, with a stand-in `gh` that notes each call, so a person's change to
// the issue can be written into its files.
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
  DEMO_TICKETS,
  loadFixtures,
  readDemoComments,
  restComment,
  writeDemoComments,
  type Demo,
} from './demo.ts';
import { readOnly, WriteRefusedError } from './github.ts';
import type { Answer, Board, TriageAnswer } from './protocol.ts';
import {
  PAUSE_LABEL,
  STATE_LABELS,
  TRIAGE_LABELS,
  TriageLabeller,
  TriageLabelRefusedError,
} from './triage.ts';
import * as main from './worker.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

let conductor: Conductor;

before(async () => {
  conductor = await loadConductor(root);
});

const edit = (label: string) => [
  'issue',
  'edit',
  '20',
  '-R',
  DEMO_REPO,
  '--add-label',
  label,
  '--remove-label',
  'needs-triage',
];

const labelList = ['label', 'list', '-R', DEMO_REPO, '--limit', '1000', '--json', 'name'];

/** A labeller for a project whose ready label is `readyLabel`, and the edits its `gh` ran. */
const labeller = (readyLabel = 'ready-for-agent') => {
  const ran: string[][] = [];
  const writer = new TriageLabeller(
    DEMO_REPO,
    readyLabel,
    async (args) => {
      // Every label is in the repository: the edits are what these tests look at.
      if (args[0] === 'label') {
        return JSON.stringify([...TRIAGE_LABELS, readyLabel].map((name) => ({ name })));
      }
      ran.push([...args]);
      return '';
    },
    conductor,
  );
  return { writer, ran };
};

const refusal = (work: () => unknown): Promise<unknown> =>
  Promise.resolve()
    .then(work)
    .then(
      () => null,
      (error: unknown) => error,
    );

test('the triage writer runs one command: it adds the label picked and removes needs-triage (jhancarlosmj/conductor#59)', async () => {
  const { writer, ran } = labeller();
  for (const label of TRIAGE_LABELS) await writer.put(20, label);
  assert.deepEqual(ran, TRIAGE_LABELS.map(edit));
});

test('the triage writer writes nothing when the repository lacks the label picked, and says how to make it', async () => {
  const ran: string[][] = [];
  const writer = new TriageLabeller(
    DEMO_REPO,
    'ready-for-agent',
    async (args) => {
      ran.push([...args]);
      // gh removes needs-triage before it finds the label to add missing.
      return args[0] === 'label'
        ? JSON.stringify([{ name: 'needs-triage' }, { name: 'ready-for-human' }])
        : '';
    },
    conductor,
  );
  const error = await refusal(() => writer.check('spec'));
  assert.ok(error instanceof Error);
  assert.equal(
    error.message,
    `${DEMO_REPO} no tiene la etiqueta spec, así que no he escrito nada en GitHub. La crea conductor init ${DEMO_REPO}, y conductor doctor dice si falta alguna más.`,
  );
  assert.deepEqual(ran, [labelList]);
});

test('the triage writer finds the label in other capitals, as GitHub does', async () => {
  const ran: string[][] = [];
  const writer = new TriageLabeller(
    DEMO_REPO,
    'ready-for-agent',
    async (args) => {
      ran.push([...args]);
      return args[0] === 'label' ? JSON.stringify([{ name: 'Spec' }]) : '';
    },
    conductor,
  );
  await writer.check('spec');
  await writer.put(20, 'spec');
  assert.deepEqual(ran, [labelList, edit('spec')]);
});

test('the triage writer puts the project’s own ready label for ready-for-agent (jhancarlosmj/conductor#59)', async () => {
  const { writer, ran } = labeller('listo');
  await writer.put(20, 'ready-for-agent');
  await writer.put(20, 'spec');
  assert.deepEqual(ran, [edit('listo'), edit('spec')]);
});

test('the triage writer’s list is the core’s closed list of triage labels (jhancarlosmj/conductor#59)', () => {
  assert.deepEqual([...TRIAGE_LABELS], [...conductor.TRIAGE_LABELS]);
});

test('the labels the triage writer refuses as a ready label are the core’s state labels and its brake (jhancarlosmj/conductor#59)', async () => {
  assert.deepEqual([...STATE_LABELS], [...conductor.TICKET_STATES]);
  assert.equal(PAUSE_LABEL, (await loadFixtures(conductor)).PAUSE_LABEL);
});

test('a label off the list is refused without calling gh (jhancarlosmj/conductor#59)', async () => {
  const { writer, ran } = labeller('listo');
  for (const label of [
    'needs-triage',
    'agent:running',
    'needs-decision',
    'conductor:paused',
    'bug',
    'listo',
    'spec,agent:running',
    ' spec',
    '',
  ]) {
    assert.ok(
      (await refusal(() => writer.put(20, label))) instanceof TriageLabelRefusedError,
      label,
    );
  }
  assert.deepEqual(ran, []);
});

test('a ready label that would put a state, the brake, needs-triage or two labels is refused (jhancarlosmj/conductor#59)', async () => {
  for (const readyLabel of [
    '',
    'needs-triage',
    'agent:running',
    'needs-decision',
    'conductor:paused',
    'spec',
    'listo,agent:running',
    // GitHub tells label names apart regardless of case, so these are the same labels.
    'Needs-Decision',
    'Agent:Running',
    'Conductor:Paused',
    'NEEDS-TRIAGE',
    'Spec',
    'Ready-For-Human',
    // A namespace of the Conductor's, whatever its case (jhancarlosmj/conductor#65).
    'Agent:Nuevo',
    'CONDUCTOR:otro',
  ]) {
    assert.ok(
      (await refusal(() => labeller(readyLabel))) instanceof TriageLabelRefusedError,
      readyLabel,
    );
  }
});

test('readOnly() still refuses the triage edit and every other write (jhancarlosmj/conductor#59)', async () => {
  const refused: string[][] = [];
  const gh = readOnly(async (args) => {
    refused.push([...args]);
    return '';
  });
  for (const args of [
    edit('ready-for-agent'),
    edit('spec'),
    ['issue', 'edit', '20', '-R', DEMO_REPO, '--add-label', 'ready-for-agent'],
    ['issue', 'edit', '20', '-R', DEMO_REPO, '--remove-label', 'needs-triage'],
    ['issue', 'comment', '20', '-R', DEMO_REPO, '--body-file', '-'],
    ['issue', 'close', '20', '-R', DEMO_REPO],
    ['label', 'create', 'spec', '-R', DEMO_REPO],
    ['api', `repos/${DEMO_REPO}/issues/20/labels`, '-f', 'labels[]=spec'],
    [
      'api',
      'graphql',
      '-f',
      'query=mutation { addLabelsToLabelable(input: {}) { clientMutationId } }',
    ],
  ]) {
    const error = await refusal(() => gh(args));
    assert.ok(error instanceof WriteRefusedError, args.join(' '));
  }
  assert.deepEqual(refused, []);
});

const AWAITING = DEMO_TICKETS.awaitingTriage.number;
const COMMENT = ['issue', 'comment', String(AWAITING), '-R', DEMO_REPO, '--body-file', '-'];
const EDIT = (label: string) => [
  'issue',
  'edit',
  String(AWAITING),
  '-R',
  DEMO_REPO,
  '--add-label',
  label,
  '--remove-label',
  'needs-triage',
];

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
      !['issue list', 'issue view', 'api graphql', 'label list'].includes(
        args.slice(0, 2).join(' '),
      ) && !COMMENTS_READ.test(args.join('\t')),
  );

type GhIssue = { state: string; labels: { name: string }[] };

/** Rewrites what `gh issue view <number>` prints, as a person changing the issue would. */
const changeIssue = async (demo: Demo, number: number, change: (issue: GhIssue) => void) => {
  const path = join(demo.dir, 'tracker', `issue-${number}.json`);
  const issue = JSON.parse(await readFile(path, 'utf8'));
  change(issue);
  await writeFile(path, JSON.stringify(issue));
};

interface TriageInput {
  readonly number: number;
  readonly label: string;
  readonly body: string;
}

/** A worker on a demo of its own that has read the board, and what `gh` got from then on. */
const withWorker = async (
  use: (
    request: (input: TriageInput) => Promise<TriageAnswer>,
    demo: Demo,
    since: () => Promise<string[][]>,
    board: Board,
  ) => Promise<void>,
  /** A change to the demo before the worker reads it, as another project's configuration. */
  setup: (demo: Demo) => Promise<void> = async () => {},
) => {
  const demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-triage-')), conductor);
  await setup(demo);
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
    assert.ok(board.ok, board.ok ? '' : board.problem);
    if (!board.ok) return;
    const before = (await ghCalls(demo)).length;
    await use(
      async (input) =>
        (await worker.request('ticket.triage', {
          ...input,
          project: demo.configPath,
        })) as TriageAnswer,
      demo,
      async () => (await ghCalls(demo)).slice(before),
      board.value,
    );
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
    await rm(demo.dir, { recursive: true, force: true });
  }
};

test('the board lists the issues waiting for triage with the proposal of the triage journal, not of the comment (jhancarlosmj/conductor#59)', async () => {
  await withWorker(async (_triage, _demo, _since, board) => {
    const { awaitingTriage, awaitingTriageBare } = DEMO_TICKETS;
    assert.deepEqual(
      board.triage.labels.map(({ label, name }) => [label, name]),
      TRIAGE_LABELS.map((label) => [label, label]),
    );
    assert.deepEqual(
      board.triage.issues.map((issue) => issue.number),
      [awaitingTriage.number, awaitingTriageBare.number],
    );
    const [proposed, bare] = board.triage.issues;
    // The Conductor's comment on the issue proposes spec; the journal, which nobody who can
    // edit the issue can change, holds ready-for-agent.
    assert.equal(proposed?.proposal?.label, 'ready-for-agent');
    assert.match(proposed?.proposal?.reason ?? '', /criterios que un agente puede comprobar/);
    assert.equal(proposed?.title, awaitingTriage.title);
    assert.equal(bare?.proposal, null);
    assert.equal(bare?.proposalProblem, null);
    // An issue waiting for triage is no ticket of the board.
    const onBoard = board.columns.flatMap((column) => column.cards.map((card) => card.number));
    assert.ok(!onBoard.includes(awaitingTriage.number));
  });
});

test('a triage with a label the repository lacks writes nothing, so the issue still waits for triage and the problem stays shown', async () => {
  await withWorker(
    async (triage, _demo, since) => {
      const answer = await triage({
        number: AWAITING,
        label: 'spec',
        body: 'Es una especificación.',
      });
      assert.deepEqual(answer, {
        ok: false,
        problem: `La etiqueta no se puso y needs-triage sigue puesta: ${DEMO_REPO} no tiene la etiqueta spec, así que no he escrito nada en GitHub. La crea conductor init ${DEMO_REPO}, y conductor doctor dice si falta alguna más.`,
        posted: false,
      });
      assert.deepEqual(writes(await since()), []);
    },
    async (demo) => {
      await writeFile(
        join(demo.dir, 'tracker', 'labels.json'),
        JSON.stringify([{ name: 'needs-triage' }, { name: 'ready-for-agent' }]),
      );
    },
  );
});

test('a triage reads the issue again, posts the comment and then puts the label and removes needs-triage, with only those two writes (jhancarlosmj/conductor#59)', async () => {
  await withWorker(async (triage, demo, since) => {
    const body = 'Lo dejo para un agente.';
    assert.deepEqual(await triage({ number: AWAITING, label: 'ready-for-agent', body }), {
      ok: true,
      value: null,
    });
    const calls = await since();
    assert.deepEqual(
      calls.map((args) => args.slice(0, 3).join(' ')),
      [
        `issue view ${AWAITING}`,
        `api ${conductor.commentsPath(DEMO_REPO, AWAITING)} --paginate`,
        'label list -R',
        `issue comment ${AWAITING}`,
        `issue edit ${AWAITING}`,
      ],
    );
    assert.deepEqual(writes(calls), [COMMENT, EDIT('ready-for-agent')]);
    assert.equal(await ghInput(demo), body);
  });
});

test('a triage without a comment only puts the label, whichever of the four it is (jhancarlosmj/conductor#59)', async () => {
  for (const label of TRIAGE_LABELS) {
    await withWorker(async (triage, demo, since) => {
      assert.deepEqual(await triage({ number: AWAITING, label, body: '  \n' }), {
        ok: true,
        value: null,
      });
      const calls = await since();
      assert.deepEqual(
        calls.map((args) => args.slice(0, 3).join(' ')),
        [`issue view ${AWAITING}`, 'label list -R', `issue edit ${AWAITING}`],
      );
      assert.deepEqual(writes(calls), [EDIT(label)]);
      assert.equal(await ghInput(demo), '');
    });
  }
});

test('a label off the list is not written, and asks GitHub nothing (jhancarlosmj/conductor#59)', async () => {
  await withWorker(async (triage, _demo, since) => {
    for (const label of ['agent:queued', 'needs-triage', 'conductor:paused', 'bug', 'spec,bug']) {
      const answer = await triage({ number: AWAITING, label, body: 'Un aviso.' });
      assert.equal(answer.ok, false, label);
      if (answer.ok) return;
      assert.equal(answer.posted, false);
    }
    assert.deepEqual(await since(), []);
  });
});

test('a number off the board, or one that waits for no triage, is not written on (jhancarlosmj/conductor#59)', async () => {
  await withWorker(async (triage, demo, since) => {
    for (const number of [99, DEMO_TICKETS.decision.number, DEMO_TICKETS.blocker.number, 1]) {
      const answer = await triage({ number, label: 'spec', body: 'Un aviso.' });
      assert.equal(answer.ok, false, String(number));
      if (answer.ok) return;
      assert.match(answer.problem, /no espera triaje/);
    }
    assert.deepEqual(writes(await since()), []);
    assert.equal(await ghInput(demo), '');
  });
});

test('an issue closed, already triaged or in a state since the board was read is not written on, and the answer says what the worker found (jhancarlosmj/conductor#59)', async () => {
  const cases: { change: (issue: GhIssue) => void; found: RegExp }[] = [
    {
      change: (issue) => {
        issue.state = 'CLOSED';
      },
      found: /cerrada/,
    },
    {
      change: (issue) => {
        issue.labels.push({ name: 'spec' });
      },
      found: /ya lleva spec/,
    },
    {
      change: (issue) => {
        issue.labels = [{ name: 'ready-for-human' }];
      },
      found: /ya lleva ready-for-human/,
    },
    {
      change: (issue) => {
        issue.labels = [];
      },
      found: /no lleva needs-triage/,
    },
    {
      change: (issue) => {
        issue.labels.push({ name: 'agent:queued' });
      },
      found: /está en agent:queued/,
    },
  ];
  for (const { change, found } of cases) {
    await withWorker(async (triage, demo, since) => {
      await changeIssue(demo, AWAITING, change);
      for (const body of ['Un aviso.', '']) {
        const answer = await triage({ number: AWAITING, label: 'spec', body });
        assert.equal(answer.ok, false);
        if (answer.ok) return;
        assert.match(answer.problem, found);
        assert.match(answer.problem, /No he escrito nada en GitHub/);
        assert.equal(answer.posted, false);
      }
      assert.deepEqual(writes(await since()), []);
      assert.equal(await ghInput(demo), '');
    });
  }
});

test('a triage with a comment that carries the Conductor’s mark writes nothing (jhancarlosmj/conductor#59)', async () => {
  await withWorker(async (triage, _demo, since) => {
    for (const body of [
      `Hecho.\n\n${conductor.CONDUCTOR_MARK}`,
      `Hecho.\n\n${conductor.CONDUCTOR_FOOTER}`,
    ]) {
      const answer = await triage({ number: AWAITING, label: 'spec', body });
      assert.equal(answer.ok, false);
    }
    assert.deepEqual(writes(await since()), []);
  });
});

test('a label edit that fails after the comment is posted says so, and the comment is not posted again (jhancarlosmj/conductor#59)', async () => {
  await withWorker(async (triage, demo, since) => {
    await writeFile(join(demo.dir, 'tracker', 'edit-fails'), 'HTTP 502: Bad Gateway');
    const body = 'Un aviso.';
    const answer = await triage({ number: AWAITING, label: 'spec', body });
    assert.equal(answer.ok, false);
    if (answer.ok) return;
    assert.equal(answer.posted, true);
    assert.match(answer.problem, /ya está en GitHub/);
    assert.match(answer.problem, /HTTP 502: Bad Gateway/);
    assert.deepEqual(writes(await since()), [COMMENT, EDIT('spec')]);

    // GitHub kept the comment; the person picks the label again once the edit works.
    await writeDemoComments(demo.dir, AWAITING, [
      ...(await readDemoComments(demo.dir, AWAITING)),
      restComment('person', body, new Date().toISOString()),
    ]);
    await rm(join(demo.dir, 'tracker', 'edit-fails'));
    const before = (await since()).length;
    assert.deepEqual(await triage({ number: AWAITING, label: 'spec', body }), {
      ok: true,
      value: null,
    });
    assert.deepEqual(writes((await since()).slice(before)), [EDIT('spec')]);
  });
});

/** The demo as a project whose ready label is `listo` (jhancarlosmj/conductor#59). */
const readyLabelListo = async (demo: Demo) => {
  const config = JSON.parse(await readFile(demo.configPath, 'utf8'));
  await writeFile(demo.configPath, JSON.stringify({ ...config, readyLabel: 'listo' }));
};

/** Puts `labels` beside needs-triage on the issue that waits, in the listing and the view. */
const labelAwaiting = async (demo: Demo, labels: readonly string[]) => {
  const listing = join(demo.dir, 'tracker', 'issues.json');
  const issues = JSON.parse(await readFile(listing, 'utf8')) as (GhIssue & { number: number })[];
  for (const issue of issues) {
    if (issue.number === AWAITING) issue.labels.push(...labels.map((name) => ({ name })));
  }
  await writeFile(listing, JSON.stringify(issues));
  await changeIssue(demo, AWAITING, (issue) => {
    issue.labels.push(...labels.map((name) => ({ name })));
  });
};

test('in a project whose ready label is another, an issue that already carries it waits for no triage and is not written on (jhancarlosmj/conductor#59)', async () => {
  // Carried when the board is read: the board does not list it, and the worker refuses it.
  for (const label of ['listo', 'Listo']) {
    await withWorker(
      async (triage, demo, since, board) => {
        assert.ok(!board.triage.issues.some((issue) => issue.number === AWAITING), label);
        const answer = await triage({ number: AWAITING, label: 'spec', body: 'Un aviso.' });
        assert.equal(answer.ok, false);
        if (answer.ok) return;
        assert.match(answer.problem, /no espera triaje/);
        assert.deepEqual(writes(await since()), []);
        assert.equal(await ghInput(demo), '');
      },
      async (demo) => {
        await readyLabelListo(demo);
        await labelAwaiting(demo, [label]);
      },
    );
  }
  // Put after the board was read: the worker's own reading of the issue finds it.
  await withWorker(async (triage, demo, since, board) => {
    assert.ok(board.triage.issues.some((issue) => issue.number === AWAITING));
    assert.equal(
      board.triage.labels.find((each) => each.label === 'ready-for-agent')?.name,
      'listo',
    );
    await changeIssue(demo, AWAITING, (issue) => {
      issue.labels.push({ name: 'Listo' });
    });
    const answer = await triage({ number: AWAITING, label: 'ready-for-agent', body: '' });
    assert.equal(answer.ok, false);
    if (answer.ok) return;
    assert.match(answer.problem, /ya lleva Listo/);
    assert.deepEqual(writes(await since()), []);
  }, readyLabelListo);
});

test('a state label, needs-triage or the ready label in another case reads as the same label (jhancarlosmj/conductor#59)', async () => {
  const cases: { labels: string[]; found: RegExp }[] = [
    { labels: ['Agent:Queued'], found: /está en Agent:Queued/ },
    { labels: ['Ready-For-Agent'], found: /ya lleva Ready-For-Agent/ },
    { labels: ['SPEC'], found: /ya lleva SPEC/ },
  ];
  for (const { labels, found } of cases) {
    await withWorker(async (triage, demo, since) => {
      await changeIssue(demo, AWAITING, (issue) => {
        issue.labels.push(...labels.map((name) => ({ name })));
      });
      const answer = await triage({ number: AWAITING, label: 'spec', body: '' });
      assert.equal(answer.ok, false, labels.join());
      if (answer.ok) return;
      assert.match(answer.problem, found);
      assert.deepEqual(writes(await since()), []);
    });
  }
  // needs-triage as GitHub may print it still waits for triage.
  await withWorker(async (triage, demo, since) => {
    await changeIssue(demo, AWAITING, (issue) => {
      issue.labels = [{ name: 'Needs-Triage' }];
    });
    assert.deepEqual(await triage({ number: AWAITING, label: 'spec', body: '' }), {
      ok: true,
      value: null,
    });
    assert.deepEqual(writes(await since()), [EDIT('spec')]);
  });
});
