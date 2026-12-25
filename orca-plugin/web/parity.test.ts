// The same view, with the same state, reads the same and offers the same controls with
// Orca's components (`orca/testing`) and with the web page's (ADR 0022). Each scenario mounts
// src/panel.tsx in Orca's test runtime and, bundled with `orca` resolved to web/orca.ts, in
// the web runtime, both answered by the same stand-in worker; then each step acts on both.
import {
  assert,
  hostError,
  mockHost,
  mount,
  test,
  type TestPanel,
  type TestQuery,
} from 'orca/testing';
import { boardFixture, detailFixture, liveFixture, triageFixture } from '../src/fixtures.ts';
import type {
  Answer,
  Conversation,
  Live,
  ProjectChoice,
  ProjectListing,
  TicketDetail,
} from '../src/protocol.ts';
import * as panel from '../src/panel.tsx';
import { bundledPanel } from './bundled.ts';
import type { HostErrorCode } from './host-errors.ts';
import { CONTROL_ROLES, hostControls, hostReading, orcaReading, type Control } from './reading.ts';
import type { Requests, Step } from './testing.ts';

const LOCALE = 'en-US';
const PROJECT = '/conductor/projects/demo.json';

const choice = (path: string, name: string): ProjectChoice => ({
  path,
  file: `${name}.json`,
  name,
  problem: null,
  lastTick: null,
  launchd: null,
});

const LISTING: Answer<ProjectListing> = {
  ok: true,
  value: {
    folder: '/conductor/projects',
    projects: [choice(PROJECT, 'demo'), choice('/conductor/projects/other.json', 'other')],
  },
};

const THREAD: Conversation = {
  url: detailFixture.url,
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
      at: '2026-12-13T10:00:00Z',
      body: 'El agente pregunta: ¿**aviso** o nada?\n\n- Un aviso\n- Nada',
      fromConductor: true,
    },
  ],
};

/** The worker's answers; `fail(code)` is the error each side's host rejects with. */
const worker =
  (live: Live, board: 'ok' | 'broken' = 'ok', detail: Partial<TicketDetail> = {}) =>
  (fail: (code: HostErrorCode) => Error): Requests => {
    let followed = 0;
    return {
      'board.get': () =>
        board === 'ok'
          ? { ok: true, value: boardFixture() }
          : { ok: false, problem: 'gh no responde: HTTP 502' },
      'live.next': () => {
        if (followed++) throw fail('timeout');
        return { ok: true, value: live };
      },
      'projects.list': () => LISTING,
      'ticket.get': () => ({
        ok: true,
        value: {
          ...detailFixture,
          logs: [{ name: '15-agent.log', role: 'agent', reviewer: null, sha: null }],
          ...detail,
        },
      }),
      'ticket.thread': () => ({ ok: true, value: THREAD }),
      'ticket.log': () => ({ ok: true, value: { log: 'línea 1\nlínea 2\n', notes: null } }),
    };
  };

const stepName = (step: Step): string => JSON.stringify(step);

/** The Orca query for a control found by its role and its name. */
const orcaQuery = ({ role, name }: { role: string; name: string }): TestQuery =>
  role === 'disclosure' ? { type: 'Collapsible', label: name } : { role, label: name };

const orcaAct = async (view: TestPanel, step: Step): Promise<void> => {
  if ('press' in step) {
    const byLabel = view.find(orcaQuery(step.press));
    await view.press(byLabel ?? { role: step.press.role, text: step.press.name });
  } else if ('select' in step) await view.select({ label: step.select.label }, step.select.value);
  else if ('type' in step)
    await view.type({ role: 'textbox', label: step.type.label }, step.type.text, { replace: true });
  else await view.toggle({ label: step.toggle });
  await view.settled();
};

/** Orca's own controls, by role in the order it draws them, each named as a person hears it. */
const orcaControls = (view: TestPanel): Control[] =>
  CONTROL_ROLES.flatMap((role) =>
    (role === 'disclosure' ? view.findAll({ type: 'Collapsible' }) : view.findAll({ role })).map(
      (element) => ({
        role,
        name: (element.label ?? element.text).replace(/\s+/g, ' ').trim(),
        disabled: element.disabled,
      }),
    ),
  );

/** Every word Orca reports in an element must be in what the reading of its tree says. */
const assertReadingCovers = (view: TestPanel, reading: string, at: string) => {
  for (const type of ['Badge', 'Heading', 'Code', 'Link', 'Button', 'CodeView', 'RelativeTime']) {
    for (const element of view.findAll({ type })) {
      const words = element.text.replace(/\s+/g, ' ').trim();
      assert.ok(reading.includes(words), `${at}: the reading of Orca's tree lacks «${words}»`);
    }
  }
};

const scenario = async (
  name: string,
  requests: (fail: (code: HostErrorCode) => Error) => Requests,
  steps: Step[],
) => {
  const web = await bundledPanel();
  const settings = { projectConfig: PROJECT };
  const view = await mount(panel, {
    host: mockHost({ settings, requests: requests(hostError) }),
    locale: LOCALE,
  });
  const page = await web.start({ settings, requests, locale: LOCALE });
  try {
    await view.settled();
    await page.settled();
    for (const step of [null, ...steps]) {
      const at = `${name}, ${step === null ? 'as it opens' : `after ${stepName(step)}`}`;
      if (step !== null) {
        await orcaAct(view, step);
        await page.act(step);
      }
      const tree = view.tree();
      const expected = orcaReading(tree, { locale: LOCALE });
      assertReadingCovers(view, expected, at);
      assert.equal(hostReading(page.tree()), expected, `${at}: the text`);
      assert.deepEqual(hostControls(page.tree()), orcaControls(view), `${at}: the controls`);
    }
    assert.deepEqual(view.errors, []);
    assert.deepEqual(page.errors(), []);
    assert.deepEqual(page.warnings(), view.warnings, `${name}: the warnings`);
  } finally {
    await view.unmount();
    page.stop();
  }
};

test('the board, its folded done column and the stop notices read the same in Orca and on the page', async () => {
  await scenario('the board', worker(liveFixture('Agent started\n')), [
    { toggle: 'agent:done (1)' },
    { toggle: 'Listo (2)' },
  ]);
});

test('the triage tab reads the same in Orca and on the page', async () => {
  await scenario('triage', worker(liveFixture('x\n')), [
    { select: { label: 'Vista', value: 'triage' } },
    { type: { label: 'Buscar', text: 'OTRA issue' } },
    { select: { label: 'Propuesta', value: 'needs-info' } },
    { type: { label: 'Buscar', text: '#20' } },
    { press: { role: 'button', name: 'Quitar filtros' } },
  ]);
  assert.ok(triageFixture().issues.length > 0);
});

test('the sandbox runs, with their notes and the switch to the whole log, read the same', async () => {
  await scenario('agents', worker(liveFixture('Agent started\n', 'v1', 'Leo el ticket.\n')), [
    { select: { label: 'Vista', value: 'agents' } },
    { toggle: 'Ver todo el log' },
  ]);
});

test("a ticket's detail, its conversation and its run logs read the same", async () => {
  await scenario('the detail', worker(liveFixture('x\n')), [
    { press: { role: 'button', name: '#15 El agente tiene una pregunta' } },
    { toggle: 'Log del agente' },
    { toggle: 'Conversación' },
  ]);
});

test('a board the worker could not read shows the same problem', async () => {
  await scenario('a broken board', worker(liveFixture('x\n'), 'broken'), []);
});

test('a ticket whose addresses Orca does not open shows its links all the same, opening nothing', async () => {
  await scenario(
    'addresses Orca does not open',
    worker(liveFixture('x\n'), 'ok', {
      url: '/demo/conductor-demo/issues/15',
      pullRequest: { number: 40, url: 'javascript:alert(1)' },
    }),
    [{ press: { role: 'button', name: '#15 El agente tiene una pregunta' } }],
  );
});
