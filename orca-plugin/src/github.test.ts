// The read-only tracker of the Conductor panel (jhancarlosmj/conductor#3).
import { fileURLToPath } from 'node:url';
import { before } from 'node:test';
import { assert, test } from 'orca/testing';
import { loadConductor, type Conductor } from './conductor.ts';
import {
  GitHubReader,
  isReadCommand,
  LabelChanges,
  readOnly,
  WriteRefusedError,
  type Gh,
} from './github.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

let conductor: Conductor;

before(async () => {
  conductor = await loadConductor(root);
});

/** The panel's reader of label timelines, comparing names as the Conductor does. */
const readerOf = (gh: Gh) => new GitHubReader('o/r', gh, conductor.sameLabel);

test('accepts the listing, the view and a GraphQL query', () => {
  assert.ok(isReadCommand(['issue', 'list', '-R', 'o/r', '--state', 'all', '--json', 'number']));
  assert.ok(isReadCommand(['issue', 'view', '3', '-R', 'o/r', '--json', 'labels']));
  assert.ok(isReadCommand(['api', 'graphql', '-f', 'query=query { viewer { login } }']));
  assert.ok(isReadCommand(['api', 'graphql', '-f', 'query={ viewer { login } }', '-f', 'a=b']));
});

test("accepts the REST read of an issue's comments, every page, as GitHubIssues asks it (jhancarlosmj/conductor#63)", () => {
  assert.ok(isReadCommand(['api', conductor.commentsPath('o/r', 3), '--paginate', '--slurp']));
  assert.ok(isReadCommand(['api', 'repos/my-org/my.repo/issues/12/comments']));
});

test("refuses a write on an issue's comments, or a read of anything else by REST", () => {
  for (const args of [
    ['api', 'repos/o/r/issues/3/comments', '-f', 'body=x'],
    ['api', 'repos/o/r/issues/3/comments', '-F', 'body=x'],
    ['api', 'repos/o/r/issues/3/comments', '-X', 'POST'],
    ['api', 'repos/o/r/issues/3/comments', '--method', 'POST'],
    ['api', 'repos/o/r/issues/3/comments', '--method=POST'],
    ['api', 'repos/o/r/issues/3/comments', '--input', 'body.json'],
    ['api', 'repos/o/r/issues/3/comments', '--paginate', '-f', 'body=x'],
    ['api', '-X', 'POST', 'repos/o/r/issues/3/comments'],
    ['api', 'repos/o/r/issues/comments/9'],
    ['api', 'repos/o/r/issues/3/comments/9'],
    ['api', 'repos/o/r/issues/3/comments?per_page=100&x=1'],
    ['api', 'repos/o/r/issues/3/labels'],
    ['api', 'repos/../r/issues/3/comments'],
    ['api', '/repos/o/r/issues/3/comments'],
  ]) {
    assert.equal(isReadCommand(args), false, args.join(' '));
  }
});

test('refuses every command that writes or could', () => {
  for (const args of [
    ['issue', 'edit', '3', '--add-label', 'x'],
    ['issue', 'comment', '3', '--body', 'x'],
    ['issue', 'close', '3'],
    ['issue', 'reopen', '3'],
    ['issue', 'create', '--title', 'x'],
    ['pr', 'create'],
    ['pr', 'merge', '4'],
    ['pr', 'view', '4'],
    ['label', 'create', 'x'],
    ['api', 'repos/o/r/issues/3/labels', '-X', 'POST'],
    ['api', 'repos/o/r/issues/3'],
    ['api', 'graphql', '-f', 'query=mutation { addLabelsToLabelable { clientMutationId } }'],
    ['api', 'graphql', '-f', 'query=query a { viewer { login } } mutation b { x }'],
    ['api', 'graphql', '-f', 'query=query { viewer { login } }', '-X', 'POST'],
    ['api', 'graphql', '-f', 'query=query { viewer { login } }', '--input', 'body.json'],
    ['api', 'graphql', '-f', 'query=query { a }', '-f', 'operationName=b'],
    ['api', 'graphql', '-F', 'query=@mutation.graphql'],
    ['api', 'graphql', '-f', 'query=query { a }', '-F', 'x=@file'],
    ['api', 'graphql'],
    ['api', 'graphql', '-f', 'query=query { a }', '-f', 'query=query { b }'],
  ]) {
    assert.equal(isReadCommand(args), false, args.join(' '));
  }
});

test('readOnly never runs a refused command', async () => {
  const calls: string[][] = [];
  const gh = readOnly(async (args) => {
    calls.push([...args]);
    return '';
  });
  await assert.rejects(gh(['issue', 'edit', '3']), (error) => error instanceof WriteRefusedError);
  assert.deepEqual(calls, []);
  await gh(['issue', 'view', '3']);
  assert.equal(calls.length, 1);
});

test('a change of a state label in other case counts, as GitHub takes it for the same label (jhancarlosmj/conductor#65)', async () => {
  const gh: Gh = async () =>
    JSON.stringify({
      data: {
        repository: {
          i5: {
            timelineItems: {
              nodes: [{ createdAt: '2026-12-13T11:00:00Z', label: { name: 'Agent:Running' } }],
            },
          },
        },
      },
    });
  const changes = await readerOf(gh).lastLabelChange([5], ['agent:running']);
  assert.deepEqual([...changes], [[5, Date.parse('2026-12-13T11:00:00Z')]]);
});

test('the time a ticket entered its state is its latest change of a state label', async () => {
  const gh: Gh = async (args) => {
    assert.equal(args[1], 'graphql');
    return JSON.stringify({
      data: {
        repository: {
          i5: {
            timelineItems: {
              nodes: [
                { createdAt: '2026-12-13T10:00:00Z', label: { name: 'agent:queued' } },
                { createdAt: '2026-12-13T11:00:00Z', label: { name: 'agent:running' } },
                { createdAt: '2026-12-13T12:00:00Z', label: { name: 'documentation' } },
                {},
              ],
            },
          },
          i6: { timelineItems: { nodes: [] } },
          i7: null,
        },
      },
    });
  };
  const changes = await readerOf(gh).lastLabelChange([5, 6, 7], ['agent:queued', 'agent:running']);
  assert.deepEqual([...changes], [[5, Date.parse('2026-12-13T11:00:00Z')]]);
});

/** A `gh` that answers each GraphQL query with a label change per issue it asks about, and records which. */
const timelineGh = () => {
  const asked: number[][] = [];
  const gh: Gh = async (args) => {
    const query = args.find((arg) => arg.startsWith('query=')) ?? '';
    const numbers = [...query.matchAll(/i(\d+): issue/g)].map((match) => Number(match[1]));
    asked.push(numbers);
    const repository = Object.fromEntries(
      numbers.map((number) => [
        `i${number}`,
        {
          timelineItems: {
            nodes: [
              { createdAt: `2026-12-13T1${asked.length}:00:00Z`, label: { name: 'agent:queued' } },
            ],
          },
        },
      ]),
    );
    return JSON.stringify({ data: { repository } });
  };
  return { gh, asked };
};

const STATE_LABELS = ['agent:queued', 'agent:running'];

test('a second read with the same labels asks GitHub nothing; an issue whose labels changed is asked alone (jhancarlosmj/conductor#35)', async () => {
  const { gh, asked } = timelineGh();
  const reader = readerOf(gh);
  const changes = new LabelChanges();
  const issues = [
    { number: 5, labels: ['agent:queued'] },
    { number: 6, labels: ['agent:running'] },
    { number: 7, labels: [] },
  ];

  const first = await changes.since(reader, issues, STATE_LABELS);
  assert.deepEqual(asked, [[5, 6, 7]]);
  assert.deepEqual([...first].sort(), [
    [5, Date.parse('2026-12-13T11:00:00Z')],
    [6, Date.parse('2026-12-13T11:00:00Z')],
    [7, Date.parse('2026-12-13T11:00:00Z')],
  ]);

  // The same labels, in another order: nothing to ask, and the same answer.
  const again = await changes.since(
    reader,
    issues.map((issue) => ({ ...issue, labels: [...issue.labels].reverse() })).reverse(),
    STATE_LABELS,
  );
  assert.deepEqual(asked, [[5, 6, 7]]);
  assert.deepEqual([...again].sort(), [...first].sort());

  const moved = await changes.since(
    reader,
    [issues[0]!, { number: 6, labels: ['agent:queued'] }, issues[2]!],
    STATE_LABELS,
  );
  assert.deepEqual(asked, [[5, 6, 7], [6]]);
  assert.equal(moved.get(6), Date.parse('2026-12-13T12:00:00Z'));
  assert.equal(moved.get(5), first.get(5));
});

test('a label taken off and put back between two reads asks GitHub again, by the issue’s last change (jhancarlosmj/conductor#35)', async () => {
  const { gh, asked } = timelineGh();
  const reader = readerOf(gh);
  const changes = new LabelChanges();
  const before = { number: 5, labels: ['agent:queued'], updatedAt: '2026-12-13T10:00:00Z' };
  const first = await changes.since(reader, [before], STATE_LABELS);

  const again = await changes.since(
    reader,
    [{ ...before, updatedAt: '2026-12-13T10:30:00Z' }],
    STATE_LABELS,
  );
  assert.deepEqual(asked, [[5], [5]]);
  assert.notEqual(again.get(5), first.get(5));
});

test('an issue that left the board is forgotten, and asked again if it comes back (jhancarlosmj/conductor#35)', async () => {
  const { gh, asked } = timelineGh();
  const reader = readerOf(gh);
  const changes = new LabelChanges();
  const five = { number: 5, labels: ['agent:queued'] };
  const six = { number: 6, labels: ['agent:queued'] };
  await changes.since(reader, [five, six], STATE_LABELS);
  await changes.since(reader, [five], STATE_LABELS);
  await changes.since(reader, [five, six], STATE_LABELS);
  assert.deepEqual(asked, [[5, 6], [6]]);
});

test('an issue GitHub gives no label change for is not asked again while its labels stay (jhancarlosmj/conductor#35)', async () => {
  const asked: number[] = [];
  const gh: Gh = async () => {
    asked.push(asked.length);
    return JSON.stringify({ data: { repository: { i5: { timelineItems: { nodes: [] } } } } });
  };
  const reader = readerOf(gh);
  const changes = new LabelChanges();
  assert.deepEqual(
    [...(await changes.since(reader, [{ number: 5, labels: [] }], STATE_LABELS))],
    [],
  );
  assert.deepEqual(
    [...(await changes.since(reader, [{ number: 5, labels: [] }], STATE_LABELS))],
    [],
  );
  assert.equal(asked.length, 1);
});

test('a read that failed leaves nothing remembered, so the next one asks again (jhancarlosmj/conductor#35)', async () => {
  let fail = true;
  const { gh: answering, asked } = timelineGh();
  const gh: Gh = async (args) => {
    if (fail) throw new Error('gh api graphql failed: rate limited');
    return answering(args);
  };
  const reader = readerOf(gh);
  const changes = new LabelChanges();
  const issues = [{ number: 5, labels: ['agent:queued'] }];
  await assert.rejects(changes.since(reader, issues, STATE_LABELS), /rate limited/);
  fail = false;
  await changes.since(reader, issues, STATE_LABELS);
  assert.deepEqual(asked, [[5]]);
});

test('what one repository or set of labels remembers is not another’s (jhancarlosmj/conductor#35)', async () => {
  const { gh, asked } = timelineGh();
  const changes = new LabelChanges();
  const issues = [{ number: 5, labels: ['agent:queued'] }];
  await changes.since(readerOf(gh), issues, STATE_LABELS);
  await changes.since(new GitHubReader('o/other', gh, conductor.sameLabel), issues, STATE_LABELS);
  await changes.since(readerOf(gh), issues, ['agent:queued']);
  assert.deepEqual(asked, [[5], [5], [5]]);
});
