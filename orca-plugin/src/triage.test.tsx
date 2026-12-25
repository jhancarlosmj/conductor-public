// The issues that wait for triage in the panel (ADR 0017, jhancarlosmj/conductor#59): each with
// the journal's proposal and its reason, and the four triage labels, the proposed one first.
// One press puts the label, with nothing to confirm, and the board is read again after it.
// There is no way to put the proposals of several issues at once.
import {
  afterEach,
  assert,
  hostError,
  mockHost,
  mount,
  stored,
  test,
  type TestPanel,
} from 'orca/testing';
import { boardFixture, triageFixture } from './fixtures.ts';
import * as panel from './panel.tsx';
import type { AwaitingTriage, Board, TriageAnswer } from './protocol.ts';

let view: TestPanel | undefined;
afterEach(() => view?.unmount());

/** The project the panel shows, which a triage names (jhancarlosmj/conductor#48). */
const PROJECT = '/conductor/projects/demo.json';

interface Sent {
  readonly number: number;
  readonly label: string;
  readonly body: string;
  readonly project: string;
}

/** The panel on its triage tab, counting each read of the board and each triage sent. */
const openTriage = async (
  board: Board = boardFixture(),
  triage: (input: Sent) => TriageAnswer = () => ({ ok: true, value: null }),
) => {
  const reads = { board: 0 };
  const sent: Sent[] = [];
  const host = mockHost({
    settings: { projectConfig: PROJECT },
    requests: {
      'board.get': () => {
        reads.board++;
        return { ok: true as const, value: board };
      },
      'live.next': () => {
        throw hostError('timeout');
      },
      'ticket.triage': (input: Sent) => {
        sent.push(input);
        return triage(input);
      },
    },
  });
  view = await mount(panel, { host });
  await view.settled();
  await view.select({ label: 'Vista' }, 'triage');
  await view.settled();
  return { view, reads, sent };
};

/** The label buttons of issue `number`, in the order the panel draws them. */
const labelButtons = (view: TestPanel, number: number): string[] =>
  view
    .findAll({ type: 'Button' })
    .filter((button) => button.key?.startsWith(`triage-${number}-`))
    .map((button) => button.text);

const BOX = (number: number) => ({ type: 'Textarea', label: `Comentario en #${number}` }) as const;

test('each issue that waits for triage shows its proposal and reason, and the four labels with the proposed one first (jhancarlosmj/conductor#59)', async () => {
  const { view } = await openTriage();
  assert.match(view.summary().join('\n'), /Triaje/);
  assert.ok(view.find({ text: /Sería un ticket, pero no dice cómo se comprueba/ }));
  assert.ok(view.find({ type: 'Badge', text: 'propone needs-info' }));
  assert.deepEqual(labelButtons(view, 20), [
    'needs-info',
    'spec',
    'ready-for-human',
    'ready-for-agent',
  ]);
  // With no proposal in the journal the four come in the core's order.
  assert.ok(view.find({ text: /no tiene propuesta/ }));
  assert.deepEqual(labelButtons(view, 21), [
    'spec',
    'ready-for-human',
    'ready-for-agent',
    'needs-info',
  ]);
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
});

test('the project’s own ready label stands for ready-for-agent (jhancarlosmj/conductor#59)', async () => {
  const board = boardFixture();
  const triage = triageFixture('listo');
  const { view, sent } = await openTriage({
    ...board,
    triage: {
      ...triage,
      issues: triage.issues.map((issue) =>
        issue.proposal
          ? { ...issue, proposal: { ...issue.proposal, label: 'ready-for-agent' } }
          : issue,
      ),
    },
  });
  assert.deepEqual(labelButtons(view, 20), ['listo', 'spec', 'ready-for-human', 'needs-info']);
  assert.ok(view.find({ type: 'Badge', text: 'propone listo' }));
  await view.press({ testId: 'triage-20-ready-for-agent' });
  await view.settled();
  assert.deepEqual(sent, [{ number: 20, label: 'ready-for-agent', body: '', project: PROJECT }]);
});

test('one press without a comment puts the label at once, with nothing to confirm, and the board is read again (jhancarlosmj/conductor#59)', async () => {
  const { view, reads, sent } = await openTriage();
  const before = reads.board;
  await view.press({ testId: 'triage-20-spec' });
  await view.settled();
  assert.deepEqual(sent, [{ number: 20, label: 'spec', body: '', project: PROJECT }]);
  assert.ok(
    !view.summary().some((line) => /Callout warning/.test(line)),
    view.summary().join('\n'),
  );
  assert.ok(reads.board > before, JSON.stringify({ before, reads }));
  assert.deepEqual(view.errors, []);
});

test('a comment written goes with the label, and the box empties once it is on GitHub (jhancarlosmj/conductor#59)', async () => {
  const { view, sent } = await openTriage();
  await view.type(BOX(20), 'Le faltan los criterios.');
  await view.press({ testId: 'triage-20-needs-info' });
  await view.settled();
  assert.deepEqual(sent, [
    { number: 20, label: 'needs-info', body: 'Le faltan los criterios.', project: PROJECT },
  ]);
  assert.equal(view.valueOf(BOX(20)), '');
  // The other issue's box is its own.
  assert.equal(view.valueOf(BOX(21)), '');
});

test('there is no button that triages several issues at once (jhancarlosmj/conductor#59)', async () => {
  const { view, sent } = await openTriage();
  const buttons = view.findAll({ type: 'Button' });
  const issues = triageFixture().issues.length;
  // Four labels per issue, and no other button on the tab.
  assert.equal(buttons.length, 4 * issues, buttons.map((button) => button.text).join(', '));
  assert.ok(buttons.every((button) => /^triage-\d+-/.test(button.key ?? '')));
  assert.ok(!view.find({ text: /todas|todos|aceptar las propuestas/i }));
  await view.press({ testId: 'triage-20-needs-info' });
  await view.settled();
  // One press, one issue.
  assert.equal(sent.length, 1);
});

test('a triage the worker refused keeps the comment, says what it found and reads the board again (jhancarlosmj/conductor#59)', async () => {
  const { view, reads } = await openTriage(boardFixture(), () => ({
    ok: false,
    posted: false,
    problem: '#20 ya no espera triaje: ya lleva spec. No he escrito nada en GitHub.',
  }));
  const before = reads.board;
  await view.type(BOX(20), 'Un aviso.');
  await view.press({ testId: 'triage-20-needs-info' });
  await view.settled();
  assert.match(view.summary().join('\n'), /Callout danger "No se puso la etiqueta"/);
  assert.ok(view.find({ text: /ya lleva spec/ }));
  assert.equal(view.valueOf(BOX(20)), 'Un aviso.');
  assert.ok(reads.board > before);
});

test('a comment posted with the label not put empties the box, so it is not sent again (jhancarlosmj/conductor#59)', async () => {
  const { view } = await openTriage(boardFixture(), () => ({
    ok: false,
    posted: true,
    problem: 'Tu respuesta ya está en GitHub, pero la etiqueta no se puso: HTTP 502',
  }));
  await view.type(BOX(20), 'Un aviso.');
  await view.press({ testId: 'triage-20-spec' });
  await view.settled();
  assert.ok(view.find({ text: /HTTP 502/ }));
  assert.equal(view.valueOf(BOX(20)), '');
});

test('with no issue waiting for triage the tab says so (jhancarlosmj/conductor#59)', async () => {
  const board = boardFixture();
  const { view } = await openTriage({ ...board, triage: { ...board.triage, issues: [] } });
  assert.ok(view.find({ text: /Ninguna issue espera triaje/ }));
  assert.deepEqual(view.findAll({ type: 'Button' }), []);
});

test('a board kept by an earlier panel, from before the triage, draws with no issue waiting for triage (jhancarlosmj/conductor#59)', async () => {
  const earlier: Partial<Board> = boardFixture();
  delete earlier.triage;
  const host = mockHost({
    settings: { projectConfig: PROJECT },
    requests: {
      // The worker cannot read the tracker: the kept board is what shows.
      'board.get': () => ({ ok: false as const, problem: 'gh issue list failed' }),
      'live.next': () => {
        throw hostError('timeout');
      },
    },
  });
  view = await mount(panel, {
    host,
    persisted: { plugin: { lastProjectBoard: stored({ [PROJECT]: earlier }, 2) } },
  });
  await view.select({ label: 'Vista' }, 'triage');
  await view.settled();
  assert.ok(view.find({ text: /Ninguna issue espera triaje/ }));
  assert.deepEqual(view.errors, []);
});

test('a triage request that throws says so and still reads the board again (jhancarlosmj/conductor#59)', async () => {
  const { view, reads } = await openTriage(boardFixture(), () => {
    throw hostError('worker_unavailable');
  });
  const before = reads.board;
  await view.type(BOX(20), 'Un aviso.');
  await view.press({ testId: 'triage-20-spec' });
  await view.settled();
  assert.match(view.summary().join('\n'), /Callout danger "No se puso la etiqueta"/);
  assert.ok(reads.board > before, JSON.stringify({ before, reads }));
  // Nothing says the comment reached GitHub: it stays in the box.
  assert.equal(view.valueOf(BOX(20)), 'Un aviso.');
});

const waiting = (
  number: number,
  title: string,
  proposal: [label: NonNullable<AwaitingTriage['proposal']>['label'], reason: string] | null,
): AwaitingTriage => ({
  number,
  title,
  url: `https://github.com/demo/conductor-demo/issues/${number}`,
  proposal: proposal && {
    label: proposal[0],
    reason: proposal[1],
    at: '2026-12-13T08:40:00.000Z',
  },
  proposalProblem: null,
});

/** A board where five issues wait for triage, and no proposal is `spec`. */
const longBoard = (readyLabel?: string): Board => ({
  ...boardFixture(),
  triage: {
    ...triageFixture(readyLabel),
    issues: [
      waiting(48, 'Exportación a CSV', ['ready-for-agent', 'Dice cómo se comprueba.']),
      waiting(77, 'Abrir la cuenta del banco', ['ready-for-human', 'La firma es de una persona.']),
      waiting(148, 'El menú tapa el título', ['ready-for-agent', 'Un fallo de la interfaz.']),
      waiting(205, 'Gráfico vacío', null),
      waiting(484, 'Mejorar el rendimiento', ['needs-info', 'No dice qué página va lenta.']),
    ],
  },
});

const SEARCH = { type: 'Input', label: 'Buscar' } as const;
const PROPOSAL = { type: 'Select', label: 'Propuesta' } as const;

/** The numbers of the issues on screen, in order. */
const shownIssues = (view: TestPanel): number[] =>
  view.findAll({ type: 'Card' }).map((card) => Number(/^#(\d+) /.exec(card.label ?? '')?.[1]));

const search = (view: TestPanel, text: string) => view.type(SEARCH, text, { replace: true });

const optionsOf = (view: TestPanel): string[] =>
  (view.find(PROPOSAL)?.props['options'] as { label: string }[]).map((option) => option.label);

const ALL = [48, 77, 148, 205, 484];

test('the search finds by number, title and reason, whatever the case, the accents and the order of the words', async () => {
  const { view } = await openTriage(longBoard());
  assert.deepEqual(shownIssues(view), ALL);
  const found: [string, number[]][] = [
    ['48', [48, 148, 484]],
    ['#48', [48, 484]],
    ['#148', [148]],
    ['EXPORTACION', [48]],
    ['grafico', [205]],
    ['título', [148]],
    ['pagina LENTA', [484]],
    ['banco abrir', [77]],
    // One word in the title and another in the reason, and one in the number.
    ['firma cuenta', [77]],
    ['menu #14', [148]],
    ['banco lenta', []],
    ['   ', ALL],
  ];
  for (const [text, numbers] of found) {
    await search(view, text);
    assert.deepEqual(shownIssues(view), numbers, `«${text}»`);
  }
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
});

test('each proposal shows its own issues, with its count over all of them, a zero included', async () => {
  const { view } = await openTriage(longBoard('listo'));
  const options = [
    'Todas (5)',
    'spec (0)',
    'ready-for-human (1)',
    'listo (2)',
    'needs-info (1)',
    'Sin propuesta (1)',
  ];
  assert.deepEqual(optionsOf(view), options);
  const chosen: [string, number[]][] = [
    ['spec', []],
    ['ready-for-human', [77]],
    ['ready-for-agent', [48, 148]],
    ['needs-info', [484]],
    ['none', [205]],
    ['any', ALL],
  ];
  for (const [value, numbers] of chosen) {
    await view.select(PROPOSAL, value);
    assert.deepEqual(shownIssues(view), numbers, value);
    // The counts are of the issues that wait, not of those left on screen.
    assert.deepEqual(optionsOf(view), options, value);
  }
});

test('the search and the proposal apply together, say how many they leave, and «Quitar filtros» empties both', async () => {
  const { view, sent } = await openTriage(longBoard());
  const clear = { type: 'Button', text: 'Quitar filtros' } as const;
  assert.equal(view.find(clear), null);
  assert.equal(view.find({ text: /de 5 issues/ }), null);
  await search(view, '48');
  assert.ok(view.find({ type: 'Text', text: '3 de 5 issues' }));
  await view.select(PROPOSAL, 'ready-for-agent');
  assert.deepEqual(shownIssues(view), [48, 148]);
  assert.ok(view.find({ type: 'Text', text: '2 de 5 issues' }));
  await view.press(clear);
  assert.deepEqual(shownIssues(view), ALL);
  assert.equal(view.valueOf(SEARCH), '');
  assert.equal(view.valueOf(PROPOSAL), 'any');
  assert.equal(view.find(clear), null);
  assert.deepEqual(sent, [], 'the row writes nothing');
});

test('when no issue matches the tab says so under the row, and with none waiting there is no row', async () => {
  const { view } = await openTriage(longBoard());
  await search(view, 'nada de esto');
  assert.deepEqual(shownIssues(view), []);
  assert.ok(view.find({ type: 'EmptyState', label: 'Ninguna issue coincide' }));
  assert.ok(view.find({ type: 'Text', text: '0 de 5 issues' }));
  assert.equal(view.valueOf(SEARCH), 'nada de esto');
  await view.unmount();
  const board = boardFixture();
  const none = await openTriage({ ...board, triage: { ...board.triage, issues: [] } });
  assert.equal(none.view.find(SEARCH), null);
  assert.equal(none.view.find(PROPOSAL), null);
});

test('the filter stays after a triage and the read of the board that follows it', async () => {
  const board = longBoard();
  const issues = [...board.triage.issues];
  const { view, reads } = await openTriage(
    { ...board, triage: { ...board.triage, issues } },
    ({ number }) => {
      // The next read no longer lists it.
      issues.splice(
        issues.findIndex((issue) => issue.number === number),
        1,
      );
      return { ok: true, value: null };
    },
  );
  await search(view, '48');
  await view.select(PROPOSAL, 'ready-for-agent');
  const before = reads.board;
  await view.press({ testId: 'triage-48-ready-for-agent' });
  await view.settled();
  assert.ok(reads.board > before);
  assert.deepEqual(shownIssues(view), [148]);
  assert.equal(view.valueOf(SEARCH), '48');
  assert.equal(view.valueOf(PROPOSAL), 'ready-for-agent');
  assert.ok(view.find({ type: 'Text', text: '1 de 4 issues' }));
});

test('the filter stays through a read of the board with no triage, and applies to what it reads', async () => {
  const board = longBoard();
  const issues = [...board.triage.issues];
  const { view, reads, sent } = await openTriage({ ...board, triage: { ...board.triage, issues } });
  await search(view, '48');
  await view.select(PROPOSAL, 'ready-for-agent');
  assert.deepEqual(shownIssues(view), [48, 148]);
  // Someone else's tick proposes for one more issue before the next read.
  issues.push(waiting(1480, 'Otra exportación', ['ready-for-agent', 'Sigue a la 48.']));
  const before = reads.board;
  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.ok(reads.board > before);
  assert.deepEqual(sent, [], 'nothing was triaged');
  assert.equal(view.valueOf(SEARCH), '48');
  assert.equal(view.valueOf(PROPOSAL), 'ready-for-agent');
  assert.deepEqual(shownIssues(view), [48, 148, 1480]);
  assert.ok(view.find({ type: 'Text', text: '3 de 6 issues' }));
});

test('an issue whose triage failed stays on screen under a filter that would hide it', async () => {
  const { view } = await openTriage(longBoard(), () => ({
    ok: false,
    posted: false,
    problem: 'HTTP 502',
  }));
  await view.press({ testId: 'triage-77-spec' });
  await view.settled();
  await search(view, '#205');
  assert.deepEqual(shownIssues(view), [77, 205]);
  assert.ok(view.find({ text: /HTTP 502/ }));
  await view.select(PROPOSAL, 'spec');
  assert.deepEqual(shownIssues(view), [77]);
});

test('a comment being written stays with its issue while the filter hides it', async () => {
  const { view } = await openTriage(longBoard());
  await view.type(BOX(77), 'A medias');
  await search(view, '#205');
  assert.equal(view.find(BOX(77)), null);
  assert.equal(view.valueOf(BOX(205)), '');
  await search(view, '');
  assert.equal(view.valueOf(BOX(77)), 'A medias');
});
