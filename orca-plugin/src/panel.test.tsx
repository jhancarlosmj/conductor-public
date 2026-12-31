// The Conductor panel (jhancarlosmj/conductor#3), run by `orca plugin test .` in Node
// with the same runtime and checks Orca uses.
import { afterEach, assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing';
import { boardFixture, detailFixture, liveFixture, PROTECTED_REASON, SHA_RUN } from './fixtures.ts';
import * as panel from './panel.tsx';
import type { Board, Card, ColumnId, Live, SummaryLine, TicketDetail } from './protocol.ts';
import { wait } from './wait.ts';

let view: TestPanel | undefined;
afterEach(() => view?.unmount());

/** live.next answers each of `views` in turn, then times out as a worker with nothing new would. */
const following = (views: Live[]) => {
  let index = 0;
  return () => {
    const next = views[index++];
    if (!next) throw hostError('timeout');
    return { ok: true as const, value: next };
  };
};

test('the board shows every column, the conflict marked in both of its columns', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([liveFixture('Agent started\n')]),
    },
  });
  view = await mount(panel, { host });
  for (const title of [
    'Listo (2)',
    'agent:queued (1)',
    'agent:running (1)',
    'agent:review (2)',
    'needs-decision (2)',
    'agent:done (1)',
  ]) {
    assert.ok(view.find({ text: title }) ?? view.find({ label: title }), title);
  }
  assert.equal(view.findAll({ text: 'en conflicto: agent:review + needs-decision' }).length, 2);
  assert.ok(view.find({ text: 'freno puesto' }));
  assert.ok(view.find({ text: 'Huecos ocupados: 1 de 2' }));
  assert.ok(view.find({ type: 'Text', text: /^Sin freno global \( ?#1 ?\)$/ }));
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
  assert.deepEqual(view.refusals, []);
});

test("the slots of the host show beside the project's, and say when a ticket waits for the host (jhancarlosmj/conductor#51)", async () => {
  const shown = async (hostSlots: Live['hostSlots']) => {
    const host = mockHost({
      requests: {
        'board.get': () => ({ ok: true, value: boardFixture() }),
        'live.next': following([{ ...liveFixture('x\n'), hostSlots }]),
      },
    });
    view = await mount(panel, { host });
    await view.settled();
    assert.ok(view.find({ text: 'Huecos ocupados: 1 de 2' }));
    const found = {
      waiting: view.find({ text: 'Esperando hueco de la máquina: 2 de 2 ocupados' }),
      host: view.find({ text: /^Huecos de la máquina/ }),
    };
    view.unmount();
    view = undefined;
    return found;
  };

  // The project has a free slot, but the host has none: that is why a ticket waits.
  const full = await shown({ used: 2, cap: 2 });
  assert.ok(full.waiting);
  assert.equal(full.host, null);
  const free = await shown({ used: 1, cap: 2 });
  assert.equal(free.waiting, null);
  assert.ok(free.host);
  const none = await shown(null);
  assert.equal(none.waiting, null);
  assert.equal(none.host, null);
});

test('the global brake shows above the board', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture(true) }),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  assert.match(view.summary().join('\n'), /Callout danger "Freno global puesto"/);
});

test('a ticket opens its journal', async () => {
  const asked: number[] = [];
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([]),
      'ticket.get': ({ number }: { number: number }) => {
        asked.push(number);
        return { ok: true, value: detailFixture };
      },
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  assert.deepEqual(asked, [15]);
  assert.equal(view.valueOf({ label: 'Vista' }), 'ticket');
  for (const text of ['Lanzamiento', 'Fallo 1 de 3', 'Pregunta del agente']) {
    assert.ok(view.find({ text }), text);
  }
  assert.ok(view.find({ text: 'sin hora (registro anterior al log de eventos)' }));
  assert.deepEqual(view.errors, []);
});

test("an agent's log follows without a reload", async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([
        liveFixture('Agent started\n', 'v1'),
        liveFixture('Agent started\nBash(pnpm run check)\n', 'v2'),
      ]),
    },
  });
  view = await mount(panel, { host });
  await view.select({ label: 'Vista' }, 'agents');
  await view.settled();
  const log = view.find({ type: 'CodeView', label: 'agent-13--13.log' });
  assert.equal(log?.props['code'], 'Agent started\nBash(pnpm run check)\n');
  assert.deepEqual(view.errors, []);
});

test('the screen walk, the store fill and the check of the git hooks show among the runs, with no log to follow', async () => {
  const fixture = liveFixture('Agent started\n');
  const runs: Live = {
    ...fixture,
    runs: [
      ...fixture.runs,
      {
        ticket: 14,
        role: 'walk-stack',
        reviewer: null,
        sha: SHA_RUN,
        log: null,
        startedAt: '2026-12-13T09:20:01.000Z',
        updatedAt: Date.parse('2026-12-13T09:20:01Z'),
        sessionId: null,
        tail: '',
        notes: null,
      },
      {
        ticket: 14,
        role: 'walk-harness',
        reviewer: null,
        sha: SHA_RUN,
        log: null,
        startedAt: '2026-12-13T09:20:00.000Z',
        updatedAt: Date.parse('2026-12-13T09:20:00Z'),
        sessionId: null,
        tail: '',
        notes: null,
      },
      {
        ticket: null,
        role: 'hooks-check',
        reviewer: null,
        sha: SHA_RUN,
        log: null,
        startedAt: '2026-12-13T09:00:30.000Z',
        updatedAt: Date.parse('2026-12-13T09:00:30Z'),
        sessionId: null,
        tail: '',
        notes: null,
      },
      {
        ticket: null,
        role: 'store-fill',
        reviewer: null,
        sha: SHA_RUN,
        log: null,
        startedAt: '2026-12-13T09:01:00.000Z',
        updatedAt: Date.parse('2026-12-13T09:01:00Z'),
        sessionId: null,
        tail: '',
        notes: null,
      },
    ],
  };
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([runs]),
    },
  });
  view = await mount(panel, { host });
  await view.select({ label: 'Vista' }, 'agents');
  await view.settled();
  assert.deepEqual(
    view.findAll({ type: 'Card' }).map((card) => card.props['title']),
    [
      '#13 · agente',
      '#14 · recorrido de pantallas: la pila',
      '#14 · recorrido de pantallas: el arnés',
      'comprobación de los git hooks',
      'relleno del store',
    ],
  );
  assert.ok(view.find({ type: 'CodeView', label: 'agent-13--13.log' }));
  assert.equal(view.findAll({ text: 'sin log' }).length, 4);
  assert.equal(view.findAll({ type: 'Code', text: SHA_RUN.slice(0, 12) }).length, 5);
  assert.deepEqual(view.errors, []);
});

/** Waits until `check` holds, failing after `ms` rather than hanging the run. */
const until = async (check: () => boolean, what: string, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`still waiting for ${what}`);
    await wait(10);
  }
};

/** A board.get that answers only when the test lets it, as a slow read of the tracker does. */
const held = () => {
  const answers: ((board: Board) => void)[] = [];
  return {
    handler: () =>
      new Promise<{ ok: true; value: Board }>((resolve) => {
        answers.push((value) => resolve({ ok: true, value }));
      }),
    /** Answers the read the panel is waiting for, and waits until the panel has drawn it. */
    answer: async (board: Board, panel: TestPanel) => {
      await until(() => answers.length > 0, 'the panel to ask for the board');
      answers.shift()?.(board);
      await panel.settled();
    },
  };
};

/** The board an earlier run of the panel read, with another title, to tell it from the new one. */
const earlierBoard = (readAt: number): Board => {
  const board = boardFixture();
  return {
    ...board,
    readAt,
    columns: board.columns.map((column) => ({
      ...column,
      cards: column.cards.map((card) =>
        card.number === 10 ? { ...card, title: 'Un ticket listo, como estaba' } : card,
      ),
    })),
  };
};

/** The elements of a tree a panel's component returned, depth first, its own components unexpanded. */
const elementsOf = (
  node: unknown,
): { type: unknown; key?: unknown; props: Record<string, unknown> }[] => {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (typeof node !== 'object' || node === null || !('props' in node)) return [];
  const element = node as { type: unknown; key?: unknown; props: Record<string, unknown> };
  return [element, ...Object.values(element.props).flatMap(elementsOf)];
};

test('the panel shows the last board read as it opens, with when it was read, and the new one once board.get answers (jhancarlosmj/conductor#42)', async () => {
  // mount() resolves only once every request has answered, so what the panel drew before
  // board.get answered is taken from its component, while board.get still waits.
  let drawn: unknown = null;
  const watched = { ...panel, default: () => (drawn = panel.default()) };
  const whileReading: { board?: unknown; readAt?: unknown } = {};
  const fresh = { ...boardFixture(), readAt: Date.parse('2026-12-22T09:30:00Z') };
  const host = mockHost({
    requests: {
      'board.get': async () => {
        await until(() => drawn !== null, 'the first drawing');
        await wait(100);
        const elements = elementsOf(drawn);
        // The board view is the one element given a whole board as its value.
        const shown = (element: { props: Record<string, unknown> }) => {
          const value = element.props['value'];
          return typeof value === 'object' && value !== null && 'columns' in value;
        };
        whileReading.board = elements.find(shown)?.props['value'];
        whileReading.readAt = elements.find((element) => element.key === 'board-read-at')?.props[
          'at'
        ];
        return { ok: true as const, value: fresh };
      },
      'live.next': following([]),
    },
    settings: { projectConfig: '/projects/webapp.json' },
  });
  const earlier = earlierBoard(Date.parse('2026-12-22T08:00:00Z'));
  view = await mount(watched, {
    host,
    persisted: {
      plugin: { lastProjectBoard: { projectConfig: '/projects/webapp.json', board: earlier } },
    },
  });
  assert.deepEqual(whileReading.board, earlier);
  assert.equal(whileReading.readAt, earlier.readAt);

  assert.ok(view.find({ type: 'ListItem', label: '#10 Un ticket listo' }));
  assert.equal(view.find({ type: 'ListItem', label: '#10 Un ticket listo, como estaba' }), null);
  assert.equal(view.find({ testId: 'board-read-at' })?.props['at'], fresh.readAt);
  // The next run of the panel opens on this read.
  assert.deepEqual(view.persisted.plugin['lastProjectBoard'], {
    '/projects/webapp.json': fresh,
  });
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.refusals, []);
});

test('the last board of another project configuration is not drawn while the board is read (jhancarlosmj/conductor#42)', async () => {
  let drawn: unknown = null;
  const watched = { ...panel, default: () => (drawn = panel.default()) };
  let shownWhileReading: unknown = 'not looked at';
  const fresh = { ...boardFixture(), readAt: Date.parse('2026-12-22T09:30:00Z') };
  const host = mockHost({
    requests: {
      'board.get': async () => {
        await until(() => drawn !== null, 'the first drawing');
        await wait(100);
        shownWhileReading =
          elementsOf(drawn).find((element) => {
            const value = element.props['value'];
            return typeof value === 'object' && value !== null && 'columns' in value;
          })?.props['value'] ?? null;
        return { ok: true as const, value: fresh };
      },
      'live.next': following([]),
    },
    settings: { projectConfig: '/projects/other.json' },
  });
  const earlier = earlierBoard(Date.parse('2026-12-22T08:00:00Z'));
  view = await mount(watched, {
    host,
    persisted: {
      plugin: { lastProjectBoard: { projectConfig: '/projects/webapp.json', board: earlier } },
    },
  });
  assert.equal(shownWhileReading, null);
  assert.ok(view.find({ type: 'ListItem', label: '#10 Un ticket listo' }));
  assert.deepEqual(view.persisted.plugin['lastProjectBoard'], {
    '/projects/webapp.json': earlier,
    '/projects/other.json': fresh,
  });
  assert.deepEqual(view.errors, []);
});

test('while board.get has not answered, the panel says it is updating and keeps the board it shows (jhancarlosmj/conductor#42)', async () => {
  const first = earlierBoard(Date.parse('2026-12-22T08:00:00Z'));
  const later = held();
  let reads = 0;
  const host = mockHost({
    requests: {
      // The first read answers at once; the one the person asks for waits for the test.
      'board.get': () => (reads++ === 0 ? { ok: true as const, value: first } : later.handler()),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  assert.equal(view.find({ text: 'Actualizando el tablero…' }), null);

  const pressed = view.press({ label: 'Leer de nuevo' });
  await until(() => view?.find({ text: 'Actualizando el tablero…' }) != null, 'the updating note');
  assert.ok(view.find({ type: 'ListItem', label: '#10 Un ticket listo, como estaba' }));
  assert.equal(view.find({ testId: 'board-read-at' })?.props['at'], first.readAt);

  await later.answer({ ...boardFixture(), readAt: Date.parse('2026-12-22T09:30:00Z') }, view);
  await pressed;
  assert.equal(view.find({ text: 'Actualizando el tablero…' }), null);
  assert.ok(view.find({ type: 'ListItem', label: '#10 Un ticket listo' }));
  assert.deepEqual(view.errors, []);
});

test('a problem of the worker shows instead of the board', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: false, problem: 'Falta el proyecto.' }),
      'live.next': () => ({ ok: false, problem: 'Falta el proyecto.' }),
    },
  });
  view = await mount(panel, { host });
  assert.match(view.summary().join('\n'), /Callout danger "No se pudo leer el proyecto"/);
});

test('every done ticket shows, in one table, and a broken record is marked', async () => {
  const fixture = boardFixture();
  const done = Array.from({ length: 30 }, (_, index) => ({
    ...(fixture.columns.at(-1)?.cards[0] as Card),
    number: 100 + index,
  }));
  const columns = fixture.columns.map((column) =>
    column.id === 'agent:done'
      ? { ...column, cards: done }
      : column.id === 'agent:running'
        ? {
            ...column,
            cards: column.cards.map((card) => ({ ...card, recordProblem: 'the journal refuses' })),
          }
        : column,
  );
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true as const, value: { ...fixture, columns } }),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  assert.ok(view.find({ label: 'agent:done (30)' }) ?? view.find({ text: 'agent:done (30)' }));
  await view.toggle({ type: 'Collapsible', label: 'agent:done (30)' });
  assert.equal(view.rowsOf({ type: 'Table', label: 'agent:done' }).length, 30);
  assert.ok(view.find({ text: 'registro del Conductor roto' }));
  assert.ok(view.find({ label: 'Listo, pero el Conductor no lo lanza aún (1)' }));
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
});

test('the panel asks for a restart once the Conductor’s code changed', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true as const, value: boardFixture() }),
      'live.next': following([{ ...liveFixture('x\n'), codeChanged: true }]),
    },
  });
  view = await mount(panel, { host });
  assert.match(view.summary().join('\n'), /Callout warning "El código del Conductor cambió"/);
});

test('journal changes close together read the board once more, not once each', async () => {
  let reads = 0;
  const host = mockHost({
    requests: {
      'board.get': () => {
        reads++;
        return { ok: true as const, value: boardFixture() };
      },
      'live.next': following(
        ['j1', 'j2', 'j3', 'j4'].map((stamp, index) => ({
          ...liveFixture('x\n', `v${index}`),
          journals: { ...liveFixture('x\n').journals, 14: stamp },
        })),
      ),
    },
  });
  view = await mount(panel, { host });
  assert.equal(reads, 1);
  await wait(2_500);
  await view.settled();
  assert.equal(reads, 2);
});

/**
 * live.next answers the views the test gives it, in turn, and times out while it has
 * none, as a worker with nothing new does; the panel then asks again a second later.
 */
const queued = () => {
  const views: Live[] = [];
  return {
    handler: () => {
      const next = views.shift();
      if (!next) throw hostError('timeout');
      return { ok: true as const, value: next };
    },
    /** Gives `view`, and waits until the panel has asked for it. */
    answer: async (view: Live) => {
      views.push(view);
      while (views.length) await wait(50);
    },
  };
};

test('a line of progress in the tick log reads no board; a tick that ends does (jhancarlosmj/conductor#35)', async () => {
  let reads = 0;
  const live = queued();
  const host = mockHost({
    requests: {
      'board.get': () => {
        reads++;
        return { ok: true as const, value: boardFixture() };
      },
      'live.next': live.handler,
    },
  });
  view = await mount(panel, { host });
  const first = liveFixture('x\n', 'v0');
  await live.answer(first);
  assert.equal(reads, 1);

  // The tick log changed, so the version did; the latest tick that ended did not.
  const tick = first.lastTick!;
  await live.answer({
    ...liveFixture('x\n', 'v1'),
    lastTick: { ...tick, progress: [...tick.progress, '[#13] Agent wrote a commit'] },
  });
  await wait(2_500);
  await view.settled();
  assert.equal(reads, 1);

  await live.answer({
    ...liveFixture('x\n', 'v2'),
    lastTick: { ...tick, at: Date.parse('2026-12-13T12:05:00Z'), progress: [] },
  });
  await wait(2_500);
  await view.settled();
  assert.equal(reads, 2);
});

/** The panel with the detail of #15 open, the worker answering `detail`. */
const openDetail = async (detail: TicketDetail) => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([]),
      'ticket.get': () => ({ ok: true, value: detail }),
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  return view;
};

/** `detail` with its issue's `decisionReason`, and its state. */
const withReason = (
  decisionReason: string | null,
  state: 'needs-decision' | 'agent:review' = 'needs-decision',
): TicketDetail => {
  if (!detailFixture.issue.ok) throw new Error('the fixture reads its issue');
  return {
    ...detailFixture,
    issue: { ok: true, value: { ...detailFixture.issue.value, state, decisionReason } },
  };
};

test('the detail shows the title, the state and, in needs-decision, the reason (jhancarlosmj/conductor#36)', async () => {
  const shown = await openDetail(detailFixture);
  assert.ok(shown.find({ text: 'El agente tiene una pregunta' }));
  assert.ok(shown.find({ type: 'Badge', text: 'needs-decision' }));
  const reason = shown.find({ type: 'Callout', label: 'Por qué espera una decisión' });
  assert.ok(reason, shown.summary().join('\n'));
  const markdown = shown.find({ type: 'Markdown' });
  assert.match(String(markdown?.props['content']), /¿El caso vacío muestra un aviso o nada\?/);
  assert.deepEqual(shown.errors, []);
  assert.deepEqual(shown.warnings, []);
});

test('the detail of a ticket in another state shows no reason (jhancarlosmj/conductor#36)', async () => {
  const shown = await openDetail(withReason(null, 'agent:review'));
  assert.ok(shown.find({ type: 'Badge', text: 'agent:review' }));
  assert.equal(shown.find({ type: 'Callout', label: 'Por qué espera una decisión' }), null);
  assert.deepEqual(shown.errors, []);
});

test('a ticket in needs-decision with no comment of the Conductor says no reason is written, with no error (jhancarlosmj/conductor#36)', async () => {
  const shown = await openDetail(withReason(null));
  assert.ok(shown.find({ text: 'El Conductor no dejó escrito el motivo en el ticket.' }));
  assert.deepEqual(shown.errors, []);
  assert.deepEqual(shown.warnings, []);
});

test('the reason of a protected change shows the paths and the diff and push commands as code blocks (jhancarlosmj/conductor#36)', async () => {
  const shown = await openDetail(withReason(PROTECTED_REASON));
  // It is long, so it shows whole only once asked (jhancarlosmj/conductor#44).
  await shown.press({ type: 'Button', text: 'Ver entero' });
  await shown.settled();
  const blocks = shown.findAll({ type: 'CodeView' }).map((block) => block.props['code']);
  assert.deepEqual(blocks, [
    '.github/workflows/ci.yml\nconductor-policy.json',
    'GIT_NO_REPLACE_OBJECTS=1 git -C ~/clone/.sandcastle/trusted diff c0ffee...b1b2c3',
    'GIT_NO_REPLACE_OBJECTS=1 git -C ~/clone/.sandcastle/trusted push origin b1b2c3:refs/heads/agent/15',
  ]);
  // The prose around them stays Markdown, its backticks as code.
  const prose = shown.findAll({ type: 'Markdown' }).map((part) => String(part.props['content']));
  assert.ok(
    prose.some((part) => part.includes('toca rutas protegidas')),
    prose.join('\n---\n'),
  );
  assert.ok(
    prose.every((part) => !part.includes('```')),
    prose.join('\n---\n'),
  );
  assert.deepEqual(shown.errors, []);
});

test('a detail whose issue the tracker did not give still shows the journal, and why (jhancarlosmj/conductor#36)', async () => {
  const shown = await openDetail({
    ...detailFixture,
    issue: { ok: false, problem: 'gh: no such issue' },
  });
  assert.ok(shown.find({ text: 'gh: no such issue' }));
  assert.ok(shown.find({ text: 'Lanzamiento' }));
  assert.deepEqual(shown.errors, []);
});

test('the open ticket reads its journal again when its own journal changes, and not another’s (jhancarlosmj/conductor#35)', async () => {
  const asked: number[] = [];
  const live = queued();
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': live.handler,
      'ticket.get': ({ number }: { number: number }) => {
        asked.push(number);
        return { ok: true, value: detailFixture };
      },
    },
  });
  view = await mount(panel, { host });
  const first = liveFixture('x\n', 'v0');
  await live.answer(first);
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  assert.deepEqual(asked, [15]);

  // A line of a log: nothing the journal moved.
  await live.answer(liveFixture('x\ny\n', 'v1'));
  await view.settled();
  assert.deepEqual(asked, [15]);

  // Another ticket's journal, and a tick that ended.
  await live.answer({
    ...liveFixture('x\ny\n', 'v2'),
    journals: { ...first.journals, 14: 'j14-2' },
    lastTick: { ...first.lastTick!, at: Date.parse('2026-12-13T12:05:00Z') },
  });
  await wait(50);
  await view.settled();
  assert.deepEqual(asked, [15]);

  await live.answer({
    ...liveFixture('x\ny\n', 'v3'),
    journals: { ...first.journals, 14: 'j14-2', 15: 'j15-2' },
  });
  await wait(50);
  await view.settled();
  assert.deepEqual(asked, [15, 15]);
  assert.deepEqual(view.errors, []);
});

test('the open ticket reads its detail again when the board sees it move, and not when it stays (jhancarlosmj/conductor#36)', async () => {
  const fixture = boardFixture();
  const card = fixture.columns.flatMap((column) => column.cards).find((c) => c.number === 15);
  assert.ok(card);
  // A person moves #15 back to the queue on GitHub: the board moves it, no journal does.
  const moved: Board = {
    ...fixture,
    columns: fixture.columns.map((column) => ({
      ...column,
      cards:
        column.id === 'agent:queued'
          ? [...column.cards, card]
          : column.cards.filter((c) => c.number !== 15),
    })),
  };
  const asked: number[] = [];
  const live = queued();
  const host = mockHost({
    requests: {
      'board.get': boards(fixture, fixture, moved),
      'live.next': live.handler,
      'ticket.get': ({ number }: { number: number }) => {
        asked.push(number);
        return { ok: true, value: detailFixture };
      },
    },
  });
  view = await mount(panel, { host });
  const first = liveFixture('x\n', 'v0');
  await live.answer(first);
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  assert.deepEqual(asked, [15]);

  // A tick that ended reads the board again; #15 stays where it was.
  const tickAt = (minute: number) => ({
    ...first.lastTick!,
    at: Date.parse(`2026-12-13T12:${minute}:00Z`),
  });
  await live.answer({ ...liveFixture('x\n', 'v1'), lastTick: tickAt(10) });
  await wait(2_500);
  await view.settled();
  assert.deepEqual(asked, [15]);

  await live.answer({ ...liveFixture('x\n', 'v2'), lastTick: tickAt(20) });
  await wait(2_500);
  await view.settled();
  assert.deepEqual(asked, [15, 15]);
  assert.deepEqual(view.errors, []);
});

test('a worker with nothing new, or one that restarts, is asked again a second later', async () => {
  for (const code of ['timeout', 'unavailable'] as const) {
    const asked: number[] = [];
    const host = mockHost({
      requests: {
        'board.get': () => ({ ok: true, value: boardFixture() }),
        'live.next': () => {
          asked.push(Date.now());
          throw hostError(code);
        },
      },
    });
    view = await mount(panel, { host });
    await wait(1_500);
    view.unmount();
    view = undefined;
    assert.equal(asked.length, 2, code);
    const gap = (asked[1] ?? 0) - (asked[0] ?? 0);
    assert.ok(gap >= 900 && gap < 1_400, `${code}: asked again after ${gap} ms`);
  }
});

test('a problem of the live view shows, and goes once the worker answers again', async () => {
  let calls = 0;
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': () => {
        calls++;
        if (calls === 1) return { ok: false as const, problem: 'Falta el registro de ticks.' };
        if (calls === 2) return { ok: true as const, value: liveFixture('x\n') };
        throw hostError('timeout');
      },
    },
  });
  view = await mount(panel, { host });
  await view.settled();
  assert.match(view.summary().join('\n'), /Callout warning "No se pudo seguir el clon"/);
  assert.ok(view.find({ text: 'Falta el registro de ticks.' }));
  await wait(5_300);
  await view.settled();
  assert.ok(!view.find({ text: 'Falta el registro de ticks.' }));
});

/** The board with the cards of `id` replaced by `cards`. */
const withCards = (id: ColumnId, cards: readonly Card[]): Board => {
  const fixture = boardFixture();
  return {
    ...fixture,
    columns: fixture.columns.map((column) => (column.id === id ? { ...column, cards } : column)),
  };
};

/** A card of the fixture, under another number, to make a board with other tickets. */
const otherCard = (number: number): Card => ({
  ...(boardFixture().columns[0]?.cards[0] as Card),
  number,
  title: `Otro ticket ${number}`,
});

/** board.get answers each board in turn, and the last one from then on. */
const boards = (...values: Board[]) => {
  let index = 0;
  return () => ({
    ok: true as const,
    value: values[Math.min(index++, values.length - 1)] as Board,
  });
};

const isOpen = (title: string) =>
  view?.valueOf({ type: 'Collapsible', label: title }) as boolean | undefined;

test('a folded column stays folded when the board comes back with other tickets', async () => {
  const host = mockHost({
    requests: {
      'board.get': boards(
        boardFixture(),
        withCards('agent:queued', [otherCard(30), otherCard(31)]),
      ),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  assert.equal(isOpen('agent:queued (1)'), true);
  await view.toggle({ type: 'Collapsible', label: 'agent:queued (1)' });
  assert.equal(isOpen('agent:queued (1)'), false);

  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.equal(isOpen('agent:queued (2)'), false);
  assert.ok(!view.find({ type: 'ListItem', label: '#30 Otro ticket 30' }));
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
});

test('an empty column opened by hand stays open after a refresh', async () => {
  const host = mockHost({
    requests: {
      'board.get': boards(withCards('ready', []), {
        ...withCards('ready', []),
        readAt: Date.parse('2026-12-13T12:01:00Z'),
      }),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  assert.equal(isOpen('Listo (0)'), false);
  await view.toggle({ type: 'Collapsible', label: 'Listo (0)' });
  assert.equal(isOpen('Listo (0)'), true);

  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.equal(isOpen('Listo (0)'), true);
  assert.ok(view.find({ text: 'Ningún ticket.' }));
  assert.deepEqual(view.errors, []);
});

test('an empty column opened by hand stays open when it gets tickets and then empties', async () => {
  const host = mockHost({
    requests: {
      'board.get': boards(
        withCards('ready', []),
        withCards('ready', [otherCard(30)]),
        withCards('ready', []),
      ),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  await view.toggle({ type: 'Collapsible', label: 'Listo (0)' });
  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.equal(isOpen('Listo (1)'), true);
  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.equal(isOpen('Listo (0)'), true);
});

test('a column nobody touched follows its tickets: open with some, folded with none or done', async () => {
  const host = mockHost({
    requests: {
      'board.get': boards(
        withCards('agent:queued', []),
        withCards('agent:queued', [otherCard(30)]),
        withCards('agent:queued', []),
      ),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  assert.equal(isOpen('agent:queued (0)'), false);
  assert.equal(isOpen('agent:done (1)'), false);
  assert.equal(isOpen('Listo (2)'), true);
  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.equal(isOpen('agent:queued (1)'), true);
  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.equal(isOpen('agent:queued (0)'), false);
  // Nobody opened or folded a column, so the panel keeps nothing for one.
  assert.equal(view.persisted.plugin['boardColumnsOpen'], undefined);
});

test('the panel mounted again keeps the columns as the person left them', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true as const, value: boardFixture() }),
      'live.next': following([]),
    },
  });
  view = await mount(panel, { host });
  await view.toggle({ type: 'Collapsible', label: 'Listo (2)' });
  await view.toggle({ type: 'Collapsible', label: 'agent:done (1)' });
  const persisted = view.persisted.plugin;
  assert.deepEqual(persisted['boardColumnsOpen'], { ready: false, 'agent:done': true });
  await view.unmount();

  view = await mount(panel, { host, persisted: { plugin: persisted } });
  assert.equal(isOpen('Listo (2)'), false);
  assert.equal(isOpen('agent:done (1)'), true);
  assert.equal(isOpen('agent:queued (1)'), true);
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.refusals, []);
});

test('the panel mounted again keeps the ticket the person had open', async () => {
  const asked: number[] = [];
  const hostOf = (projectConfig: string) =>
    mockHost({
      requests: {
        'board.get': () => ({ ok: true as const, value: boardFixture() }),
        'live.next': following([]),
        'ticket.get': ({ number }: { number: number }) => {
          asked.push(number);
          return { ok: true as const, value: detailFixture };
        },
      },
      settings: { projectConfig },
    });
  view = await mount(panel, { host: hostOf('/projects/webapp.json') });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  const persisted = view.persisted.plugin;
  await view.unmount();

  view = await mount(panel, {
    host: hostOf('/projects/webapp.json'),
    persisted: { plugin: persisted },
  });
  await view.settled();
  assert.deepEqual(asked, [15, 15]);
  await view.select({ label: 'Vista' }, 'ticket');
  assert.ok(view.find({ text: 'Pregunta del agente' }));
  assert.equal(view.find({ label: 'Leyendo el registro del Conductor' }), null);
  assert.deepEqual(view.errors, []);
  await view.unmount();

  // The #15 of another project is another ticket.
  view = await mount(panel, {
    host: hostOf('/projects/other.json'),
    persisted: { plugin: persisted },
  });
  await view.settled();
  assert.deepEqual(asked, [15, 15]);
  assert.equal(view.valueOf({ label: 'Vista' }), 'board');
});

/** The board of the fixture once #15 is done. */
const boardWith15Done = (): Board => {
  const fixture = boardFixture();
  const card = fixture.columns.flatMap((column) => column.cards).find((c) => c.number === 15);
  assert.ok(card);
  return {
    ...fixture,
    columns: fixture.columns.map((column) => ({
      ...column,
      cards:
        column.id === 'agent:done'
          ? [card, ...column.cards]
          : column.cards.filter((c) => c.number !== 15),
    })),
  };
};

test('the open ticket is let go once the board sees it done', async () => {
  const host = mockHost({
    requests: {
      'board.get': boards(boardFixture(), boardWith15Done()),
      'live.next': following([]),
      'ticket.get': () => ({ ok: true as const, value: detailFixture }),
    },
    settings: { projectConfig: '/projects/webapp.json' },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  assert.equal(view.valueOf({ label: 'Vista' }), 'ticket');

  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.equal(view.valueOf({ label: 'Vista' }), 'board');
  assert.equal(view.find({ type: 'Tab', label: 'Ticket #15' }), null);
  assert.equal(view.persisted.plugin['openTicket'], null);
  assert.deepEqual(view.errors, []);
});

test('the panel mounted again does not open a ticket that was already done', async () => {
  const asked: number[] = [];
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true as const, value: boardWith15Done() }),
      'live.next': following([]),
      'ticket.get': ({ number }: { number: number }) => {
        asked.push(number);
        return { ok: true as const, value: detailFixture };
      },
    },
    settings: { projectConfig: '/projects/webapp.json' },
  });
  const project = '/projects/webapp.json';
  view = await mount(panel, {
    host,
    persisted: {
      plugin: {
        openTicket: { project, number: 15 },
        lastProjectBoard: { projectConfig: project, board: boardWith15Done() },
      },
    },
  });
  await view.settled();
  assert.deepEqual(asked, []);
  assert.equal(view.persisted.plugin['openTicket'], null);
  assert.deepEqual(view.errors, []);
});

test('a folded column stays folded after a look at another tab', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true as const, value: boardFixture() }),
      'live.next': following([]),
      'ticket.get': () => ({ ok: true as const, value: detailFixture }),
    },
  });
  view = await mount(panel, { host });
  await view.toggle({ type: 'Collapsible', label: 'needs-decision (2)' });
  await view.toggle({ type: 'Collapsible', label: 'agent:done (1)' });
  await view.press({ type: 'ListItem', label: '#13 Un agente trabaja en este' });
  assert.equal(view.valueOf({ label: 'Vista' }), 'ticket');
  await view.select({ label: 'Vista' }, 'board');
  assert.equal(isOpen('needs-decision (2)'), false);
  assert.equal(isOpen('agent:done (1)'), true);
  assert.deepEqual(view.errors, []);
});

test('a ticket’s run logs show folded, and each is read when it unfolds (jhancarlosmj/conductor#37)', async () => {
  const reviewed = 'b1b2c3d4e5f60718293a4b5c6d7e8f9011223344';
  const agentLog = 'agent-15--15.log';
  const reviewerLog = 'conductor-review-15-b1b2c3d4e5f6--15-release-reviewer.log';
  const asked: string[] = [];
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true as const, value: boardFixture() }),
      'live.next': following([]),
      'ticket.get': () => ({
        ok: true as const,
        value: {
          ...detailFixture,
          logs: [
            { name: agentLog, role: 'agent' as const, reviewer: null, sha: null },
            {
              name: reviewerLog,
              role: 'reviewer' as const,
              reviewer: 'release-reviewer',
              sha: reviewed,
            },
          ],
        },
      }),
      'ticket.log': ({ name }: { name: string }) => {
        asked.push(name);
        return { ok: true as const, value: { log: `the latest run of ${name}\n`, notes: null } };
      },
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  const agentTitle = 'Log del agente';
  const reviewerTitle = 'Log del revisor release-reviewer · b1b2c3d4e5f6';
  assert.equal(isOpen(agentTitle), false);
  assert.equal(isOpen(reviewerTitle), false);
  // Opening the detail reads no log.
  assert.deepEqual(asked, []);

  await view.toggle({ type: 'Collapsible', label: agentTitle });
  await view.settled();
  assert.deepEqual(asked, [agentLog]);
  const shown = view.find({ type: 'CodeView', label: agentLog });
  assert.equal(shown?.props['code'], `the latest run of ${agentLog}\n`);
  assert.equal(view.find({ type: 'CodeView', label: reviewerLog }), null);

  await view.toggle({ type: 'Collapsible', label: reviewerTitle });
  await view.settled();
  assert.deepEqual(asked, [agentLog, reviewerLog]);
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.refusals, []);
});

const RUNNING_LOG = 'agent-13--13.log';
const TOLD = 'Reproduzco el fallo antes de tocar nada.\n';
const WHOLE = `Agent started\n${TOLD}Bash(pnpm run check)\n`;

test('a sandbox run shows what its agent told, and the whole log at the switch (jhancarlosmj/conductor#38)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([liveFixture(WHOLE, 'v1', TOLD)]),
    },
  });
  view = await mount(panel, { host });
  await view.select({ label: 'Vista' }, 'agents');
  await view.settled();
  const whole = { type: 'Switch', testId: `whole-log:${RUNNING_LOG}` };
  assert.equal(view.valueOf(whole), false);
  assert.equal(
    view.find({ type: 'CodeView', label: `Notas · ${RUNNING_LOG}` })?.props['code'],
    TOLD,
  );
  assert.equal(view.find({ type: 'CodeView', label: RUNNING_LOG }), null);

  await view.toggle(whole);
  assert.equal(view.find({ type: 'CodeView', label: RUNNING_LOG })?.props['code'], WHOLE);
  assert.equal(view.find({ type: 'CodeView', label: `Notas · ${RUNNING_LOG}` }), null);

  await view.toggle(whole);
  assert.equal(
    view.find({ type: 'CodeView', label: `Notas · ${RUNNING_LOG}` })?.props['code'],
    TOLD,
  );
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
});

test('a sandbox run with no notes shows its whole log, with no switch (jhancarlosmj/conductor#38)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([liveFixture(WHOLE)]),
    },
  });
  view = await mount(panel, { host });
  await view.select({ label: 'Vista' }, 'agents');
  await view.settled();
  assert.equal(view.find({ type: 'CodeView', label: RUNNING_LOG })?.props['code'], WHOLE);
  assert.equal(view.find({ type: 'Switch' }), null);
  assert.ok(
    view.find({ text: 'Este run aún no ha contado nada en sus notas: se ve el log entero.' }),
  );
  assert.deepEqual(view.errors, []);
});

test('a ticket’s run log shows its notes, the whole log at the switch, and the log of a run with no notes (jhancarlosmj/conductor#38)', async () => {
  const agentLog = 'agent-15--15.log';
  const reviewerLog = 'conductor-review-15-b1b2c3d4e5f6--15-release-reviewer.log';
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([]),
      'ticket.get': () => ({
        ok: true as const,
        value: {
          ...detailFixture,
          logs: [
            { name: agentLog, role: 'agent' as const },
            {
              name: reviewerLog,
              role: 'reviewer' as const,
              reviewer: 'release-reviewer',
              sha: 'b1b2c3d4e5f60718293a4b5c6d7e8f9011223344',
            },
          ],
        },
      }),
      'ticket.log': ({ name }: { name: string }) => ({
        ok: true as const,
        value:
          name === agentLog
            ? { log: WHOLE, notes: TOLD }
            : { log: 'Agent started\nRead(src/index.ts)\n', notes: null },
      }),
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await view.toggle({ type: 'Collapsible', label: 'Log del agente' });
  await view.settled();
  assert.equal(view.find({ type: 'CodeView', label: `Notas · ${agentLog}` })?.props['code'], TOLD);
  assert.equal(view.find({ type: 'CodeView', label: agentLog }), null);
  await view.toggle({ type: 'Switch', testId: `whole-log:${agentLog}` });
  assert.equal(view.find({ type: 'CodeView', label: agentLog })?.props['code'], WHOLE);

  await view.toggle({
    type: 'Collapsible',
    label: 'Log del revisor release-reviewer · b1b2c3d4e5f6',
  });
  await view.settled();
  assert.equal(
    view.find({ type: 'CodeView', label: reviewerLog })?.props['code'],
    'Agent started\nRead(src/index.ts)\n',
  );
  assert.equal(view.find({ type: 'Switch', testId: `whole-log:${reviewerLog}` }), null);
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
});

/** A summary line that records a move, as the worker reads it with the core's reader. */
const moveLine = (
  ticket: number,
  state: NonNullable<SummaryLine['move']>['state'],
): SummaryLine => ({
  text: `demo: #${ticket} → ${state}`,
  move: { ticket, state },
});

/** The fixtures' live view whose last tick printed `summary`, and ended `at`. */
const tickPrinting = (summary: SummaryLine[], at = Date.parse('2026-12-13T11:55:00Z')): Live => {
  const fixture = liveFixture('x\n');
  return { ...fixture, lastTick: { ...fixture.lastTick!, at, summary } };
};

/** What the panel shows of the last tick's summary, with the fixtures' board. */
const summaryShown = async (live: Live) => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([live]),
    },
  });
  view = await mount(panel, { host });
  await view.settled();
  return view.find({ type: 'CodeView', label: 'Lo que movió el último tick' })?.props['code'];
};

test('a move whose ticket the board shows in another state says where it is now, and one still there does not change (jhancarlosmj/conductor#43)', async () => {
  const shown = await summaryShown(
    tickPrinting([moveLine(13, 'needs-decision'), moveLine(12, 'agent:queued')]),
  );
  assert.equal(shown, 'demo: #13 → needs-decision · ahora agent:running\ndemo: #12 → agent:queued');
  assert.deepEqual(view?.errors, []);
});

test('a ticket the tick moved several times shows once, in the state the tick left it', async () => {
  const shown = await summaryShown(
    tickPrinting([
      moveLine(13, 'agent:review'),
      moveLine(12, 'agent:review'),
      { text: 'demo: #11 left alone: a person closed it', move: null },
      moveLine(13, 'agent:review'),
      moveLine(12, 'agent:queued'),
      moveLine(13, 'needs-decision'),
    ]),
  );
  assert.equal(
    shown,
    'demo: #11 left alone: a person closed it\n' +
      'demo: #12 → agent:queued\n' +
      'demo: #13 → needs-decision · ahora agent:running',
  );
});

test('a move whose ticket is not on the board says so (jhancarlosmj/conductor#43)', async () => {
  const shown = await summaryShown(tickPrinting([moveLine(99, 'agent:review')]));
  assert.equal(shown, 'demo: #99 → agent:review · ya no está en el tablero');
});

test('a moved ticket now in conflict, or with no state label, says where the board shows it (jhancarlosmj/conductor#43)', async () => {
  const shown = await summaryShown(
    tickPrinting([moveLine(17, 'needs-decision'), moveLine(10, 'agent:queued')]),
  );
  assert.equal(
    shown,
    'demo: #17 → needs-decision · ahora en conflicto: agent:review + needs-decision\n' +
      'demo: #10 → agent:queued · ahora Listo',
  );
});

test('the lines of the summary that are not moves show as they are (jhancarlosmj/conductor#43)', async () => {
  const lines: SummaryLine[] = [
    { text: 'demo: paused: #1 carries conductor:paused', move: null },
    {
      text: 'demo: #13 left alone: a person moved it from agent:queued to agent:review',
      move: null,
    },
    { text: 'demo: no ready ticket', move: null },
  ];
  const shown = await summaryShown(tickPrinting(lines));
  assert.equal(shown, lines.map((line) => line.text).join('\n'));
});

test('a board read before the last tick ended says nothing of where its moves are now (jhancarlosmj/conductor#43)', async () => {
  // The board of the fixtures was read at 12:00; a tick that ended after it may have moved
  // its tickets since, so that board cannot say where they are now.
  const shown = await summaryShown(
    tickPrinting([moveLine(13, 'needs-decision')], Date.parse('2026-12-13T12:05:00Z')),
  );
  assert.equal(shown, 'demo: #13 → needs-decision');
});

test('lines after the summary are not called the tick at work when no tick runs (jhancarlosmj/conductor#43)', async () => {
  const live = tickPrinting([moveLine(12, 'agent:queued')]);
  await summaryShown({ ...live, lastTick: { ...live.lastTick!, running: false } });
  assert.equal(view?.find({ type: 'CodeView', label: 'El tick en curso' }), null);
  assert.ok(view?.find({ type: 'CodeView', label: 'Después del último resumen' }));
});

test('the titles tell the finished tick from the tick at work (jhancarlosmj/conductor#43)', async () => {
  await summaryShown(tickPrinting([moveLine(12, 'agent:queued')]));
  assert.ok(view?.find({ type: 'CodeView', label: 'Lo que movió el último tick' }));
  assert.ok(view?.find({ type: 'CodeView', label: 'El tick en curso' }));
  assert.equal(view?.find({ type: 'CodeView', label: 'Resumen' }), null);
  assert.equal(view?.find({ type: 'CodeView', label: 'Después del último resumen' }), null);
});

test('a long reason shows its beginning and «Ver entero», so the comment box stays near (jhancarlosmj/conductor#44)', async () => {
  const shown = await openDetail(withReason(PROTECTED_REASON));
  await shown.settled();
  const reason = shown.find({ type: 'Callout', label: 'Por qué espera una decisión' });
  assert.ok(reason);
  assert.ok(reason.text.includes('toca rutas protegidas'));
  assert.ok(!reason.text.includes('push origin'), reason.text);
  await shown.press({ type: 'Button', text: 'Ver entero' });
  await shown.settled();
  const whole = shown.find({ type: 'Callout', label: 'Por qué espera una decisión' });
  assert.ok(whole?.text.includes('push origin'));
  assert.ok(shown.find({ type: 'Button', text: 'Ver menos' }));
  // A short reason shows whole, with nothing to unfold.
  await shown.unmount();
  const short = await openDetail(detailFixture);
  await short.settled();
  assert.ok(!short.find({ type: 'Button', text: 'Ver entero' }));
  assert.deepEqual(short.errors, []);
});

/** The fixture's live view with its last tick as `lastTick` changes it. */
const liveWith = (
  change: Partial<NonNullable<Live['lastTick']>>,
  launchd: Live['launchd'] = null,
) => {
  const live = liveFixture('');
  return { ...live, lastTick: live.lastTick && { ...live.lastTick, ...change }, launchd };
};

test('the minutes of Actions the last tick read show against the budget (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([
        liveWith({ actionsMinutes: { used: 1240, budget: 2000, reserve: 100 } }),
      ]),
    },
  });
  view = await mount(panel, { host });
  assert.ok(view.find({ text: 'Minutos de Actions: 1240 de 2000' }));
  assert.ok(!/no abre PRs/.test(view.summary().join('\n')));
  assert.deepEqual(view.errors, []);
});

test('minutes that could not be read say so, and the panel says nothing of a stop (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([liveWith({ actionsMinutes: { problem: 'HTTP 403' } })]),
    },
  });
  view = await mount(panel, { host });
  assert.ok(view.find({ text: 'Minutos de Actions sin leer' }));
  assert.ok(view.find({ text: /HTTP 403/ }));
  assert.ok(!/no abre PRs/.test(view.summary().join('\n')));
});

test('a Conductor that held pull requests for the minutes says so in the header (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([
        liveWith({
          actionsMinutes: { used: 2020, budget: 2000, reserve: 100 },
          actionsMinutesShort: true,
          heldForMinutes: [14],
        }),
      ]),
    },
  });
  view = await mount(panel, { host });
  const shown = view.summary().join('\n');
  assert.match(shown, /Callout warning "El Conductor no abre PRs: faltan minutos de Actions"/);
  assert.ok(view.find({ text: /Usados 2020 de 2000 minutos este mes, con una reserva de 100/ }));
  assert.ok(view.find({ text: /#14/ }));
  assert.ok(view.find({ text: 'Minutos de Actions: 2020 de 2000' }));
  assert.deepEqual(view.errors, []);
});

test('a Conductor with no tick for two intervals while tickets wait says it has stopped (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([liveWith({ at: Date.now() - 30 * 60_000, running: false })]),
    },
  });
  view = await mount(panel, { host });
  assert.match(view.summary().join('\n'), /Callout warning "El Conductor no hace ticks"/);
  assert.ok(view.find({ text: /más de dos intervalos/ }));
  assert.ok(!view.find({ text: /src\/main\.ts|conductor doctor/ }));
});

const OLD_JOB = {
  label: 'com.example.conductor.demo',
  loaded: true,
  intervalSeconds: 300,
  oldJob: true,
};
const UNLOADED_OLD_JOB = { ...OLD_JOB, loaded: false, intervalSeconds: null };

for (const { state, title, braked = false, live } of [
  {
    state: 'no tick for two intervals',
    title: 'warning "El Conductor no hace ticks"',
    live: () => liveWith({ at: Date.now() - 30 * 60_000, running: false }, OLD_JOB),
  },
  {
    state: 'a tick log with no tick ended',
    title: 'warning "El Conductor no hace ticks"',
    live: () => liveWith({ at: null, running: false }, OLD_JOB),
  },
  {
    state: 'no tick log',
    title: 'warning "El Conductor no hace ticks"',
    live: () => ({ ...liveWith({}, OLD_JOB), lastTick: null }),
  },
  {
    state: 'the job not loaded',
    title: 'danger "launchd no tiene cargado el job del Conductor"',
    live: () => liveWith({ at: Date.now(), running: false }, UNLOADED_OLD_JOB),
  },
  {
    state: 'the job not loaded under the global brake',
    title: 'warning "El Conductor está frenado y launchd no tiene su job"',
    braked: true,
    live: () => liveWith({ at: Date.now(), running: false }, UNLOADED_OLD_JOB),
  },
]) {
  test(`with an old job and ${state}, the notice says so and to run conductor doctor (jhancarlosmj/conductor#78)`, async () => {
    const host = mockHost({
      requests: {
        'board.get': () => ({ ok: true, value: boardFixture(braked) }),
        'live.next': following([live()]),
      },
    });
    view = await mount(panel, { host });
    assert.ok(view.summary().join('\n').includes(`Callout ${title}`));
    assert.ok(
      view.find({ text: /com\.example\.conductor\.demo es antiguo: ejecuta src\/main\.ts/ }),
    );
    assert.ok(view.find({ text: `conductor doctor ${boardFixture().project}` }));
    assert.deepEqual(view.errors, []);
  });
}

test('an old job not loaded is named with no board to give the project (jhancarlosmj/conductor#78)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: false, problem: 'HTTP 502' }),
      'live.next': following([liveWith({ at: Date.now(), running: false }, UNLOADED_OLD_JOB)]),
    },
  });
  view = await mount(panel, { host });
  assert.ok(view.find({ text: 'conductor doctor <proyecto>' }));
});

test('a Conductor whose launchd job is not loaded says so in the header (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([
        liveWith(
          { at: Date.now(), running: false },
          {
            label: 'com.example.conductor.demo',
            loaded: false,
            intervalSeconds: null,
            oldJob: false,
          },
        ),
      ]),
    },
  });
  view = await mount(panel, { host });
  assert.match(
    view.summary().join('\n'),
    /Callout danger "launchd no tiene cargado el job del Conductor"/,
  );
  assert.ok(view.find({ text: /com\.example\.conductor\.demo/ }));
});

test('a Conductor that ticks on time shows no stop (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([
        liveWith(
          { at: Date.now() - 60_000, running: false },
          {
            label: 'com.example.conductor.demo',
            loaded: true,
            intervalSeconds: 300,
            oldJob: false,
          },
        ),
      ]),
    },
  });
  view = await mount(panel, { host });
  const shown = view.summary().join('\n');
  assert.ok(!/no hace ticks|no tiene cargado/.test(shown));
});

test('a job launchd does not have says only what is true when the board has no work (jhancarlosmj/conductor#47)', async () => {
  const empty = boardFixture();
  const host = mockHost({
    requests: {
      'board.get': () => ({
        ok: true,
        value: { ...empty, columns: empty.columns.map((column) => ({ ...column, cards: [] })) },
      }),
      'live.next': following([
        liveWith(
          { at: Date.now(), running: false },
          {
            label: 'com.example.conductor.demo',
            loaded: false,
            intervalSeconds: null,
            oldJob: false,
          },
        ),
      ]),
    },
  });
  view = await mount(panel, { host });
  assert.ok(view.find({ text: /no corre ningún tick/ }));
  assert.ok(!view.find({ text: /aunque el tablero tenga trabajo/ }));
});

test('with the global brake on, an unloaded job reads as braked, and no tick is called missing (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture(true) }),
      'live.next': following([
        liveWith(
          { at: Date.now() - 60 * 60_000, running: false },
          {
            label: 'com.example.conductor.demo',
            loaded: false,
            intervalSeconds: null,
            oldJob: false,
          },
        ),
      ]),
    },
  });
  view = await mount(panel, { host });
  const shown = view.summary().join('\n');
  assert.match(shown, /Callout warning "El Conductor está frenado y launchd no tiene su job"/);
  assert.ok(!/no hace ticks|Callout danger "launchd/.test(shown));
});

test('minutes below the reserve say no pull request opens, though the last tick held none (jhancarlosmj/conductor#47)', async () => {
  const host = mockHost({
    requests: {
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': following([
        liveWith({
          actionsMinutes: { used: 1950, budget: 2000, reserve: 100 },
          actionsMinutesShort: true,
          heldForMinutes: [],
        }),
      ]),
    },
  });
  view = await mount(panel, { host });
  assert.match(
    view.summary().join('\n'),
    /Callout warning "El Conductor no abre PRs: faltan minutos de Actions"/,
  );
  assert.ok(view.find({ text: /Usados 1950 de 2000 minutos este mes, con una reserva de 100/ }));
});
