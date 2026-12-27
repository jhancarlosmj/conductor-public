// The project picker in the panel's header (jhancarlosmj/conductor#48): the projects of the
// host's ~/.conductor/projects/, as the worker lists them; choosing one keeps its path in the
// `projectConfig` setting, the panel's one write to its own settings (ADR 0016).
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
import { boardFixture, detailFixture, liveFixture } from './fixtures.ts';
import * as panel from './panel.tsx';
import type {
  Answer,
  Board,
  Conversation,
  LaunchdJob,
  ProjectChoice,
  ProjectListing,
} from './protocol.ts';
import { wait } from './wait.ts';

let view: TestPanel | undefined;
afterEach(() => view?.unmount());

const WEBAPP = '/conductor/projects/webapp.json';
const OTHER = '/conductor/projects/other.json';
const PICKER = { type: 'Select', label: 'Proyecto' } as const;

const choice = (
  path: string,
  name: string | null,
  problem: string | null = null,
  state: Pick<ProjectChoice, 'lastTick' | 'launchd'> = { lastTick: null, launchd: null },
) =>
  ({
    path,
    file: path.split('/').at(-1) ?? path,
    name,
    problem,
    ...state,
  }) satisfies ProjectChoice;

const listingOf = (...projects: ProjectChoice[]): Answer<ProjectListing> => ({
  ok: true,
  value: { folder: '/Users/ana/.conductor/projects', projects },
});

/** A board of `project`, its first card's title telling which read it came from. */
const boardOf = (project: string, title: string, global = false): Board => {
  const board = boardFixture(global);
  return {
    ...board,
    project,
    columns: board.columns.map((column) => ({
      ...column,
      cards: column.cards.map((card) => (card.number === 10 ? { ...card, title } : card)),
    })),
  };
};

const waitingLive = () => {
  throw hostError('timeout');
};

/** Waits until `check` holds, failing after `ms` rather than hanging the run. */
const until = async (check: () => boolean, what: string, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`still waiting for ${what}`);
    await wait(10);
  }
};

/** The title of #10 on the board the panel shows, or null with no board shown. */
const shownTitle = (panel: TestPanel): string | null => {
  const item = panel.findAll({ type: 'ListItem' }).find((each) => /^#10 /.test(each.label ?? ''));
  return item?.label?.replace(/^#10 /, '') ?? null;
};

/**
 * A panel on two projects whose board.get answers for the project Settings name, each read
 * held until the test lets it go when `hold` says so.
 */
const twoProjects = async (
  boards: Record<string, Board>,
  options: { hold?: () => boolean; settings?: Record<string, string> } = {},
) => {
  const reads: string[] = [];
  const pending: (() => void)[] = [];
  const host = mockHost({
    settings: { projectConfig: WEBAPP, ...options.settings },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': async () => {
        const path = String(host.data().settings['projectConfig']);
        reads.push(path);
        if (options.hold?.()) await new Promise<void>((resolve) => pending.push(resolve));
        const board = boards[path];
        return board
          ? { ok: true as const, value: board }
          : { ok: false as const, problem: `no board for ${path}` };
      },
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  return {
    host,
    reads,
    /** Lets the oldest held read answer. */
    release: async () => {
      await until(() => pending.length > 0, 'a held read');
      pending.shift()?.();
    },
  };
};

test('the header lists the projects of the host folder, the chosen one selected', async () => {
  await twoProjects({ [WEBAPP]: boardOf('webapp', 'De Webapp') });
  assert.equal(view?.valueOf(PICKER), WEBAPP);
  const options = view?.find(PICKER)?.props['options'] as { value: string; label: string }[];
  assert.deepEqual(
    options.map((option) => [option.value, option.label]),
    [
      [WEBAPP, 'webapp'],
      [OTHER, 'other'],
    ],
  );
  assert.deepEqual(view?.errors, []);
  assert.deepEqual(view?.refusals, []);
});

test('choosing another project keeps its path in Settings, empties the board and reads the new one', async () => {
  let holding = false;
  const { host, reads, release } = await twoProjects(
    { [WEBAPP]: boardOf('webapp', 'De Webapp'), [OTHER]: boardOf('other', 'De Other') },
    { hold: () => holding, settings: { tickLog: '/logs/webapp.log' } },
  );
  assert.equal(shownTitle(view as TestPanel), 'De Webapp');
  holding = true;
  const chosen = view?.select(PICKER, OTHER);
  await until(() => reads.at(-1) === OTHER, 'the read of the new project');
  assert.equal(host.data().settings['projectConfig'], OTHER);
  // The tick log comes from the new project's name, as it does with the setting empty.
  assert.equal(host.data().settings['tickLog'], '');
  // The read is held, so nothing but the choice can empty the board; the panel
  // may render it a moment after the read starts.
  await until(() => shownTitle(view as TestPanel) === null, 'the board of webapp to go');
  await release();
  await chosen;
  await until(() => shownTitle(view as TestPanel) === 'De Other', 'the board of other');
  assert.equal(view?.find({ type: 'Heading', text: 'Conductor · other' })?.type, 'Heading');
  assert.deepEqual(view?.errors, []);
  assert.deepEqual(view?.refusals, []);
});

test('going back to a project shows the last board read of it while it is read again', async () => {
  let holding = false;
  const { reads, release } = await twoProjects(
    { [WEBAPP]: boardOf('webapp', 'De Webapp'), [OTHER]: boardOf('other', 'De Other') },
    { hold: () => holding },
  );
  await view?.select(PICKER, OTHER);
  await until(() => shownTitle(view as TestPanel) === 'De Other', 'the board of other');
  holding = true;
  const back = view?.select(PICKER, WEBAPP);
  await until(() => reads.at(-1) === WEBAPP && reads.length === 3, 'the read of webapp');
  // The read is held, so the board shown now can only be the one kept from
  // the first read; the panel may render it a moment after the read starts.
  await until(() => shownTitle(view as TestPanel) === 'De Webapp', 'the kept board of webapp');
  assert.equal(reads.length, 3);
  await release();
  await back;
  await view?.settled();
  assert.equal(shownTitle(view as TestPanel), 'De Webapp');
  assert.deepEqual(view?.errors, []);
});

test('a board that answers after another project was chosen is neither shown nor kept for it', async () => {
  let holding = false;
  const { host, reads, release } = await twoProjects(
    { [WEBAPP]: boardOf('webapp', 'De Webapp'), [OTHER]: boardOf('other', 'De Other') },
    { hold: () => holding },
  );
  holding = true;
  // Webapp' read is held; the person chooses other meanwhile.
  const refresh = view?.press({ label: 'Leer de nuevo' });
  await until(() => reads.length === 2, 'the second read of webapp');
  const chosen = view?.select(PICKER, OTHER);
  await until(() => host.data().settings['projectConfig'] === OTHER, 'other chosen');
  // Webapp' late answer, then the read of other, held too.
  await release();
  await until(() => reads.length === 3, 'the read of other');
  assert.equal(reads[2], OTHER);
  assert.equal(shownTitle(view as TestPanel), null);
  const kept = view?.persisted.plugin['lastProjectBoard'] as Record<string, Board>;
  assert.equal(kept[OTHER], undefined);
  assert.equal(kept[WEBAPP]?.columns[0]?.cards[0]?.title, 'De Webapp');
  await release();
  await Promise.all([refresh, chosen]);
  await until(() => shownTitle(view as TestPanel) === 'De Other', 'the board of other');
  assert.deepEqual(view?.errors, []);
});

test('with the setting empty and one project, the panel takes it', async () => {
  const reads: unknown[] = [];
  const host = mockHost({
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp')),
      'board.get': () => {
        reads.push(host.data().settings['projectConfig']);
        return reads.at(-1) === WEBAPP
          ? { ok: true as const, value: boardOf('webapp', 'De Webapp') }
          : { ok: false as const, problem: 'Falta el proyecto.' };
      },
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  await until(() => shownTitle(view as TestPanel) === 'De Webapp', 'the board of webapp');
  assert.equal(host.data().settings['projectConfig'], WEBAPP);
  assert.equal(view.valueOf(PICKER), WEBAPP);
  assert.ok(!/No se pudo leer el proyecto/.test(view.summary().join('\n')));
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.refusals, []);
});

test('with the setting empty and several projects, the panel asks which, with no error', async () => {
  const host = mockHost({
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => ({ ok: false as const, problem: 'Falta el proyecto.' }),
      'live.next': () => ({ ok: false as const, problem: 'Falta el proyecto.' }),
    },
  });
  view = await mount(panel, { host });
  const shown = view.summary().join('\n');
  assert.match(shown, /Elige un proyecto/);
  assert.ok(!/No se pudo leer el proyecto|No se pudo seguir el clon/.test(shown), shown);
  // Nothing is written until the person chooses.
  assert.equal(host.data().settings['projectConfig'], undefined);
  assert.equal(view.valueOf(PICKER), '');
  assert.deepEqual(view.errors, []);
});

test('with no project in the host folder, the panel shows the command that makes one', async () => {
  const host = mockHost({
    requests: {
      'projects.list': () => listingOf(),
      'board.get': () => ({ ok: false as const, problem: 'Falta el proyecto.' }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  assert.ok(view.find({ type: 'Code', text: 'conductor init <owner/repo>' }));
  assert.equal(
    view.find({ type: 'Code', text: 'conductor init <owner/repo>' })?.props['block'],
    true,
  );
  // It names the folder the worker listed, outside any checkout (#69).
  assert.ok(view.find({ text: /que cargue en \/Users\/ana\/\.conductor\/projects\. Crea uno/ }));
  assert.ok(!/No se pudo leer el proyecto/.test(view.summary().join('\n')));
  assert.deepEqual(view.errors, []);
});

test('with the setting empty and only a project that does not load, the panel writes nothing and shows the command', async () => {
  const host = mockHost({
    requests: {
      'projects.list': () =>
        listingOf(choice('/conductor/projects/broken.json', null, 'cannot read broken.json')),
      'board.get': () => ({ ok: false as const, problem: 'Falta el proyecto.' }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  await view.settled();
  assert.equal(host.data().settings['projectConfig'], undefined);
  assert.deepEqual(host.callsOf('settings.set'), []);
  assert.ok(view.find({ type: 'Code', text: 'conductor init <owner/repo>' }));
  assert.ok(view.find({ text: /broken\.json no carga: cannot read broken\.json/ }));
  assert.ok(!/No se pudo leer el proyecto/.test(view.summary().join('\n')));
});

test('a project that does not load shows why, and cannot be chosen', async () => {
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () =>
        listingOf(
          choice(WEBAPP, 'webapp'),
          choice('/conductor/projects/broken.json', null, 'cannot read broken.json'),
        ),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  const options = view.find(PICKER)?.props['options'] as {
    value: string;
    label: string;
    disabled?: boolean;
  }[];
  assert.deepEqual(options[1], {
    value: '/conductor/projects/broken.json',
    label: 'broken.json · no carga',
    disabled: true,
  });
  assert.ok(view.find({ text: /broken\.json no carga: cannot read broken\.json/ }));
});

test('the picker says beside each project whether it is braked, as its last board read says', async () => {
  const { host } = await twoProjects({
    [WEBAPP]: boardOf('webapp', 'De Webapp'),
    [OTHER]: boardOf('other', 'De Other', true),
  });
  await view?.select(PICKER, OTHER);
  await until(() => shownTitle(view as TestPanel) === 'De Other', 'the board of other');
  await view?.select(PICKER, WEBAPP);
  await until(() => host.data().settings['projectConfig'] === WEBAPP, 'webapp chosen');
  await view?.settled();
  const options = view?.find(PICKER)?.props['options'] as { value: string; label: string }[];
  assert.deepEqual(
    options.map((option) => option.label),
    ['webapp', 'other · frenado'],
  );
});

test('a chosen project the folder does not list still shows as chosen, by its path', async () => {
  const host = mockHost({
    settings: { projectConfig: '/elsewhere/webapp.json' },
    requests: {
      'projects.list': () => listingOf(choice(OTHER, 'other')),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  assert.equal(view.valueOf(PICKER), '/elsewhere/webapp.json');
  const options = view.find(PICKER)?.props['options'] as { value: string; label: string }[];
  assert.deepEqual(
    options.map((option) => option.label),
    ['/elsewhere/webapp.json', 'other'],
  );
});

test('a listing that fails says why beside the picker and leaves the board', async () => {
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () => ({ ok: false as const, problem: 'Falta el checkout.' }),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  assert.ok(view.find({ text: /No se pudo listar los proyectos: Falta el checkout\./ }));
  assert.equal(shownTitle(view), 'De Webapp');
});

test('a live view the worker read for the last project is not shown for the new one', async () => {
  const answers: (() => void)[] = [];
  let calls = 0;
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      // The second wait, begun for webapp, answers only once other is chosen.
      'live.next': async () => {
        if (++calls !== 2) throw hostError('timeout');
        await new Promise<void>((resolve) => answers.push(resolve));
        return { ok: true as const, value: liveFixture('Agent started\n') };
      },
    },
  });
  view = await mount(panel, { host });
  await until(() => answers.length > 0, 'the wait for webapp');
  const chosen = view.select(PICKER, OTHER);
  await until(() => host.data().settings['projectConfig'] === OTHER, 'other chosen');
  answers.shift()?.();
  await chosen;
  await view.settled();
  assert.equal(view.find({ text: 'Huecos ocupados: 1 de 2' }), null);
  assert.deepEqual(view.errors, []);
});

test('a choice Settings refuse says so, and the panel stays on its project', async () => {
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    results: {
      'settings.set': () => {
        throw hostError('action_failed', 'Settings are read-only here.');
      },
    },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  await view.select(PICKER, OTHER);
  await view.settled();
  assert.match(view.summary().join('\n'), /Callout danger "No se pudo guardar el proyecto"/);
  assert.ok(view.find({ text: /read-only/ }));
  assert.equal(view.valueOf(PICKER), WEBAPP);
  assert.equal(shownTitle(view), 'De Webapp');
});

test('a first choice Settings refuse says so under its own title, and a board read does not take it away', async () => {
  const host = mockHost({
    results: {
      'settings.set': () => {
        throw hostError('action_failed', 'Settings are read-only here.');
      },
    },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => ({ ok: false as const, problem: 'Falta el proyecto.' }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  await view.select(PICKER, OTHER);
  await view.settled();
  const saving = /Callout danger "No se pudo guardar el proyecto"/;
  assert.match(view.summary().join('\n'), saving);
  assert.ok(view.find({ text: /read-only/ }));
  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.match(view.summary().join('\n'), saving);
});

test('a choice writes the project before it empties the tick log and the job, so a refusal leaves no half', async () => {
  const host = mockHost({
    settings: { projectConfig: WEBAPP, tickLog: '/logs/webapp.log', launchdLabel: 'com.x.p' },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  await view.select(PICKER, OTHER);
  await view.settled();
  assert.deepEqual(
    (host.callsOf('settings.set') as { key: string }[]).map((call) => call.key),
    ['projectConfig', 'tickLog', 'launchdLabel'],
  );
});

test('a board read that fails after another project was chosen says nothing of it', async () => {
  let holding = false;
  const pending: (() => void)[] = [];
  const reads: string[] = [];
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': async () => {
        const path = String(host.data().settings['projectConfig']);
        reads.push(path);
        if (holding) await new Promise<void>((resolve) => pending.push(resolve));
        if (path === WEBAPP && holding) throw new Error('webapp did not answer');
        return { ok: true as const, value: boardOf(path === OTHER ? 'other' : 'webapp', path) };
      },
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, { host });
  holding = true;
  const refresh = view.press({ label: 'Leer de nuevo' });
  await until(() => pending.length > 0, 'the held read of webapp');
  const chosen = view.select(PICKER, OTHER);
  await until(() => host.data().settings['projectConfig'] === OTHER, 'other chosen');
  // Webapp' read fails; other's, which follows it, is held.
  pending.shift()?.();
  await until(() => reads.length === 3 && pending.length > 0, 'the held read of other');
  assert.equal(view.find({ text: /webapp did not answer/ }), null);
  holding = false;
  pending.shift()?.();
  await Promise.all([refresh, chosen]);
  await until(() => shownTitle(view as TestPanel) === OTHER, 'the board of other');
});

test('a choice starts the new project’s live wait without waiting for the last one’s to end', async () => {
  let webappWaits = 0;
  let otherAnswered = false;
  const open: (() => void)[] = [];
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      // Webapp' second wait never ends on its own; other's answers at once.
      'live.next': () => {
        if (String(host.data().settings['projectConfig']) === OTHER) {
          // Other's view once, then nothing new, as the worker's wait runs out.
          if (otherAnswered) throw hostError('timeout');
          otherAnswered = true;
          return { ok: true as const, value: liveFixture('Agent started\n') };
        }
        if (++webappWaits === 1) throw hostError('timeout');
        return new Promise<never>((_, reject) => open.push(() => reject(hostError('timeout'))));
      },
    },
  });
  view = await mount(panel, { host });
  await until(() => webappWaits === 2, 'the open wait of webapp');
  const chosen = view.select(PICKER, OTHER);
  await until(
    () => view?.find({ text: 'Huecos ocupados: 1 de 2' }) != null,
    'the live view of other',
  );
  // Webapp' wait was never needed: it ends only now, as a worker's wait runs out.
  for (const end of open) end();
  await chosen;
});

/** #15 in needs-decision, whose thread tells which project it was read for. */
const threadOf = (path: string): Conversation => ({
  url: detailFixture.url,
  posts: [
    {
      kind: 'issue',
      author: 'ana',
      at: null,
      body: path === WEBAPP ? 'Hilo de Webapp' : 'Hilo de Other',
      fromConductor: false,
    },
  ],
});

const BOX = { type: 'Textarea', label: 'Tu respuesta' } as const;

test('a draft on #15 of one project does not show on #15 of the other', async () => {
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => {
        const path = String(host.data().settings['projectConfig']);
        return { ok: true as const, value: boardOf(path === OTHER ? 'other' : 'webapp', path) };
      },
      'live.next': waitingLive,
      'ticket.get': () => ({ ok: true as const, value: detailFixture }),
      'ticket.thread': () => ({
        ok: true as const,
        value: threadOf(String(host.data().settings['projectConfig'])),
      }),
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await view.settled();
  await view.type(BOX, 'Borrador para Webapp');
  assert.equal(view.valueOf(BOX), 'Borrador para Webapp');
  await view.select(PICKER, OTHER);
  await until(() => shownTitle(view as TestPanel) === OTHER, 'the board of other');
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await view.settled();
  assert.equal(view.valueOf(BOX), '');
  assert.ok(view.find({ text: 'Hilo de Other' }));
  assert.equal(view.find({ text: 'Hilo de Webapp' }), null);
});

test('the triage tab’s filter is empty after another project is chosen', async () => {
  await twoProjects({ [WEBAPP]: boardOf('webapp', 'x'), [OTHER]: boardOf('other', 'y') });
  const panel = view as TestPanel;
  await panel.select({ label: 'Vista' }, 'triage');
  await panel.type({ label: 'Buscar' }, 'nada');
  await panel.select({ label: 'Propuesta' }, 'spec');
  assert.deepEqual(panel.findAll({ type: 'Card' }), []);
  await panel.select(PICKER, OTHER);
  await panel.settled();
  assert.equal(panel.valueOf({ label: 'Buscar' }), '');
  assert.equal(panel.valueOf({ label: 'Propuesta' }), 'any');
  assert.equal(panel.findAll({ type: 'Card' }).length, 2);
});

test('a reply names the project shown as it was written, so a worker on another one writes nothing', async () => {
  const sent: string[] = [];
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => {
        const path = String(host.data().settings['projectConfig']);
        return { ok: true as const, value: boardOf(path === OTHER ? 'other' : 'webapp', path) };
      },
      'live.next': waitingLive,
      'ticket.get': () => ({ ok: true as const, value: detailFixture }),
      'ticket.thread': () => ({
        ok: true as const,
        value: threadOf(String(host.data().settings['projectConfig'])),
      }),
      'ticket.comment': (input: { number: number; body: string; project: string }) => {
        sent.push(input.project);
        return { ok: true as const, value: null };
      },
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await view.settled();
  await view.type(BOX, 'Para Webapp');
  await view.press({ type: 'Button', text: 'Responder' });
  await view.select(PICKER, OTHER);
  await until(() => shownTitle(view as TestPanel) === OTHER, 'the board of other');
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await view.settled();
  await view.type(BOX, 'Para Other');
  await view.press({ type: 'Button', text: 'Responder' });
  await until(() => sent.length === 2, 'both replies');
  assert.deepEqual(sent, [WEBAPP, OTHER]);
});

test('a thread read for the last project that answers after the choice is not shown for the new one', async () => {
  const pending: (() => void)[] = [];
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () => listingOf(choice(WEBAPP, 'webapp'), choice(OTHER, 'other')),
      'board.get': () => {
        const path = String(host.data().settings['projectConfig']);
        return { ok: true as const, value: boardOf(path === OTHER ? 'other' : 'webapp', path) };
      },
      'live.next': waitingLive,
      'ticket.get': () => ({ ok: true as const, value: detailFixture }),
      'ticket.thread': async () => {
        const path = String(host.data().settings['projectConfig']);
        if (path === WEBAPP) await new Promise<void>((resolve) => pending.push(resolve));
        return { ok: true as const, value: threadOf(path) };
      },
    },
  });
  view = await mount(panel, { host });
  const opened = view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await until(() => pending.length > 0, 'the thread of webapp');
  const chosen = view.select(PICKER, OTHER);
  await until(() => shownTitle(view as TestPanel) === OTHER, 'the board of other');
  const reopened = view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await until(() => view?.find({ text: 'Hilo de Other' }) != null, 'the thread of other');
  pending.shift()?.();
  await Promise.all([opened, chosen, reopened]);
  await view.settled();
  assert.ok(view.find({ text: 'Hilo de Other' }));
  assert.equal(view.find({ text: 'Hilo de Webapp' }), null);
});

test('the picker says beside every project whether it is stopped or silent, from its own tick log and job', async () => {
  const now = Date.now();
  const unloaded: LaunchdJob = {
    label: 'com.x.conductor.other',
    loaded: false,
    intervalSeconds: null,
    oldJob: false,
  };
  const host = mockHost({
    settings: { projectConfig: WEBAPP },
    requests: {
      'projects.list': () =>
        listingOf(
          choice(WEBAPP, 'webapp'),
          choice(OTHER, 'other', null, {
            lastTick: { at: now, running: false },
            launchd: unloaded,
          }),
          choice('/conductor/projects/quiet.json', 'quiet', null, {
            lastTick: { at: now - 60 * 60_000, running: false },
            launchd: null,
          }),
        ),
      'board.get': () => ({ ok: true as const, value: boardOf('webapp', 'De Webapp') }),
      'live.next': waitingLive,
    },
  });
  view = await mount(panel, {
    host,
    persisted: {
      plugin: {
        lastProjectBoard: stored(
          {
            '/conductor/projects/quiet.json': boardOf('quiet', 'De Quiet'),
            [OTHER]: boardOf('other', 'De Other'),
          },
          2,
        ),
      },
    },
  });
  const options = view.find(PICKER)?.props['options'] as { value: string; label: string }[];
  assert.deepEqual(
    options.map((option) => option.label),
    ['webapp', 'other · detenido', 'quiet · sin ticks'],
  );
});
