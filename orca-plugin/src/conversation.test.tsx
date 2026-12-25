// A ticket's conversation in the panel (jhancarlosmj/conductor#39): folded in the detail,
// read as it unfolds, and answered from a box whose comment the worker posts on GitHub.
import { afterEach, assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing';
import { boardFixture, detailFixture } from './fixtures.ts';
import * as panel from './panel.tsx';
import type { Answer, Conversation, Post, TicketDetail, TicketIssue } from './protocol.ts';

let view: TestPanel | undefined;
afterEach(() => view?.unmount());

const TITLE = 'Conversación';

const post = (overrides: Partial<Post>): Post => ({
  kind: 'comment',
  author: 'demo',
  at: '2026-12-13T10:00:00Z',
  body: '',
  fromConductor: false,
  ...overrides,
});

const conversation = (...posts: Post[]): Conversation => ({ url: detailFixture.url, posts });

const QUESTION = conversation(
  post({ kind: 'issue', at: '2026-11-30T11:00:00Z', body: 'Que la lista vacía diga algo.' }),
  post({ body: 'El agente pregunta: ¿**aviso** o nada?', fromConductor: true }),
);

const inState = (state: TicketIssue['state']): TicketDetail => {
  if (!detailFixture.issue.ok) throw new Error('the fixture reads its issue');
  return { ...detailFixture, issue: { ok: true, value: { ...detailFixture.issue.value, state } } };
};

type Query = Parameters<TestPanel['find']>[0];

/** Whether `first` is drawn before `second`, by their places in the drawn tree. */
const drawnBefore = (view: TestPanel, first: Query, second: Query): boolean => {
  const place = (query: Query) => {
    const found = view.find(query);
    assert.ok(found, JSON.stringify(query));
    return found.path.split('/').map((step) => Number(step.slice(1)));
  };
  const [a, b] = [place(first), place(second)];
  const at = a.findIndex((step, index) => step !== b[index]);
  return at >= 0 && at < b.length && a[at]! < b[at]!;
};

const unfold = async (view: TestPanel) => {
  if (view.valueOf({ type: 'Collapsible', label: TITLE }) !== true) {
    await view.toggle({ type: 'Collapsible', label: TITLE });
  }
  await view.settled();
};

/** The project the panel shows, which a reply names (jhancarlosmj/conductor#48). */
const PROJECT = '/conductor/projects/demo.json';

/** The panel on the board, with ticket #15's detail open. */
const openDetail = async (requests: Record<string, (input: never) => unknown>) => {
  const host = mockHost({
    settings: { projectConfig: PROJECT },
    requests: {
      'board.get': () => ({ ok: true as const, value: boardFixture() }),
      'live.next': () => {
        throw hostError('timeout');
      },
      'ticket.get': () => ({ ok: true as const, value: detailFixture }),
      ...requests,
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  return view;
};

test('the conversation is folded, read when it unfolds, and links to GitHub (jhancarlosmj/conductor#39)', async () => {
  let reads = 0;
  const view = await openDetail({
    // In needs-decision it opens unasked (jhancarlosmj/conductor#44).
    'ticket.get': () => ({ ok: true as const, value: inState('agent:review') }),
    'ticket.thread': ({ number }: { number: number }) => {
      reads++;
      assert.equal(number, 15);
      return { ok: true as const, value: QUESTION };
    },
  });
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), false);
  assert.equal(reads, 0);

  await view.toggle({ type: 'Collapsible', label: TITLE });
  await view.settled();
  assert.equal(reads, 1);
  const link = view.find({ type: 'Link', text: 'Abrir en GitHub' });
  assert.equal(link?.props['href'], detailFixture.url);
  assert.ok(view.find({ type: 'Markdown', text: /Que la lista vacía diga algo\./ }));
  assert.ok(view.find({ type: 'Markdown', text: /¿\*\*aviso\*\* o nada\?/ }));
  assert.ok(view.find({ type: 'Badge', text: 'Conductor' }));
  assert.ok(view.find({ type: 'Badge', text: 'abrió el issue' }));
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
  assert.deepEqual(view.refusals, []);
});

test('a thread that cannot be read says so in the section and leaves the detail shown (jhancarlosmj/conductor#39)', async () => {
  const view = await openDetail({
    'ticket.thread': () => ({ ok: false as const, problem: 'gh issue view failed: HTTP 502' }),
  });
  await unfold(view);
  const summary = view.summary().join('\n');
  assert.match(summary, /Callout warning "No se pudo leer la conversación"/);
  assert.ok(view.find({ text: 'gh issue view failed: HTTP 502' }));
  // The rest of the detail stays: the record, the title and the link to the issue.
  assert.ok(view.find({ text: 'Lanzamiento' }));
  assert.ok(view.find({ type: 'Link', text: 'Issue #15' }));
  assert.deepEqual(view.errors, []);
});

test('after a comment the conversation is read again and shows it; a failed post shows by the box and keeps the text (jhancarlosmj/conductor#39)', async () => {
  const posted: { number: number; body: string; project: string }[] = [];
  let failNext = true;
  let posts = [...QUESTION.posts];
  const view = await openDetail({
    'ticket.thread': () => ({ ok: true as const, value: conversation(...posts) }),
    'ticket.comment': (input: { number: number; body: string; project: string }): Answer<null> => {
      posted.push(input);
      if (failNext) {
        failNext = false;
        return { ok: false, problem: 'gh issue comment failed: HTTP 401' };
      }
      posts = [...posts, post({ body: input.body, at: '2026-12-13T11:00:00Z' })];
      return { ok: true, value: null };
    },
  });
  await unfold(view);
  await view.type({ type: 'Textarea', label: 'Tu respuesta' }, 'Un aviso, con el texto «Nada».');
  await view.press({ type: 'Button', text: 'Responder' });
  await view.settled();
  assert.deepEqual(posted, [
    { number: 15, body: 'Un aviso, con el texto «Nada».', project: PROJECT },
  ]);
  assert.match(view.summary().join('\n'), /Callout danger "No se pudo publicar la respuesta"/);
  assert.ok(view.find({ text: 'gh issue comment failed: HTTP 401' }));
  assert.equal(
    view.valueOf({ type: 'Textarea', label: 'Tu respuesta' }),
    'Un aviso, con el texto «Nada».',
  );

  await view.press({ type: 'Button', text: 'Responder' });
  await view.settled();
  assert.equal(posted.length, 2);
  assert.ok(view.find({ type: 'Markdown', text: /Un aviso, con el texto «Nada»\./ }));
  assert.equal(view.valueOf({ type: 'Textarea', label: 'Tu respuesta' }), '');
  assert.ok(!view.summary().join('\n').includes('No se pudo publicar la respuesta'));
  assert.deepEqual(view.errors, []);
});

test('a comment goes once however often it is sent while on its way, an empty one not at all, and a failed post reads the conversation again (jhancarlosmj/conductor#39)', async () => {
  const posted: string[] = [];
  let reads = 0;
  let finish: (answer: Answer<null>) => void = () => {};
  const view = await openDetail({
    'ticket.thread': () => {
      reads++;
      return { ok: true as const, value: QUESTION };
    },
    'ticket.comment': (input: { number: number; body: string }) => {
      posted.push(input.body);
      return new Promise<Answer<null>>((resolve) => {
        finish = resolve;
      });
    },
  });
  await unfold(view);
  const box = { type: 'Textarea', label: 'Tu respuesta' } as const;

  await view.submit(box);
  await view.settled();
  assert.deepEqual(posted, []);

  await view.type(box, 'Un aviso.');
  // The post stays on its way, so nothing here waits for it to settle.
  const sends = [
    view.submit(box),
    view.submit(box),
    view.press({ type: 'Button', text: 'Responder' }),
  ];
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(posted, ['Un aviso.']);

  const readsBefore = reads;
  finish({ ok: false, problem: 'gh issue comment failed: no answer in 60 s' });
  await Promise.all(sends);
  await view.settled();
  assert.equal(reads, readsBefore + 1);
  assert.ok(view.find({ text: 'gh issue comment failed: no answer in 60 s' }));
  assert.equal(view.valueOf(box), 'Un aviso.');
  assert.deepEqual(view.errors, []);
});

// The conversation laid out for replying (jhancarlosmj/conductor#44): the comment box first, the
// thread newest first in a box of its own height, long comments cut to their beginning, and
// the section open for a ticket that waits for a decision.

const THREE = conversation(
  post({ kind: 'issue', at: '2026-11-30T11:00:00Z', body: 'El cuerpo del issue.' }),
  post({ at: '2026-12-13T10:00:00Z', body: 'El comentario de en medio.' }),
  post({
    at: '2026-12-13T11:00:00Z',
    body: 'La última pregunta del Conductor.',
    fromConductor: true,
  }),
);

test('the comment box and, in needs-decision, the hand-back button come before the first comment (jhancarlosmj/conductor#44)', async () => {
  for (const state of ['needs-decision', 'agent:review'] as const) {
    const view = await openDetail({
      'ticket.get': () => ({ ok: true as const, value: inState(state) }),
      'ticket.thread': () => ({ ok: true as const, value: THREE }),
    });
    await unfold(view);
    const firstPost = { type: 'Card', text: /La última pregunta del Conductor\./ };
    assert.ok(drawnBefore(view, { type: 'Textarea', label: 'Tu respuesta' }, firstPost), state);
    if (state === 'needs-decision') {
      assert.ok(drawnBefore(view, { type: 'Button', text: 'Devolver al agente' }, firstPost));
    }
    // The thread scrolls in a box of its own height, so the record and the logs stay near.
    const box = view.find({ type: 'Box', text: /La última pregunta del Conductor\./ });
    assert.equal(box?.props['scroll'], 'y');
    assert.equal(typeof box?.props['maxHeight'], 'number');
    assert.ok(!box?.text.includes('Tu respuesta'));
    assert.deepEqual(view.errors, []);
    assert.deepEqual(view.warnings, []);
    await view.unmount();
  }
});

test('the thread shows the newest comment first and the issue body last (jhancarlosmj/conductor#44)', async () => {
  const view = await openDetail({ 'ticket.thread': () => ({ ok: true as const, value: THREE }) });
  await unfold(view);
  const thread = view.find({ type: 'Box', text: /El cuerpo del issue/ });
  assert.ok(thread);
  const cards = view
    .findAll({ type: 'Card' })
    .filter((card) => card.path.startsWith(`${thread.path}/`))
    .map((card) => card.text);
  const at = (words: string) => cards.findIndex((text) => text.includes(words));
  assert.ok(at('La última pregunta') >= 0, cards.join('\n'));
  assert.ok(at('La última pregunta') < at('El comentario de en medio'), cards.join('\n'));
  assert.ok(at('El comentario de en medio') < at('El cuerpo del issue'), cards.join('\n'));
  assert.equal(at('El cuerpo del issue'), cards.length - 1);
});

test('a long comment shows its beginning and «Ver entero», which shows it whole, still whole after the thread is read again (jhancarlosmj/conductor#44)', async () => {
  const long = `${'Lo que dijo el agente. '.repeat(40)}EL FINAL`;
  const lines = Array.from({ length: 20 }, (_, index) => `Línea ${index + 1}`).join('\n');
  let reads = 0;
  const view = await openDetail({
    'ticket.thread': () => {
      reads++;
      return {
        ok: true as const,
        value: conversation(
          post({ kind: 'issue', at: '2026-11-30T11:00:00Z', body: 'Corto.' }),
          post({ at: '2026-12-13T10:00:00Z', body: lines }),
          post({ at: '2026-12-13T11:00:00Z', body: long, fromConductor: true }),
        ),
      };
    },
  });
  await unfold(view);
  assert.ok(long.length > 800);
  assert.ok(view.find({ type: 'Markdown', text: /^Lo que dijo el agente\./ }));
  assert.ok(!view.find({ type: 'Markdown', text: /EL FINAL/ }));
  assert.ok(!view.find({ type: 'Markdown', text: /Línea 20/ }));
  assert.ok(view.find({ type: 'Markdown', text: /Línea 1\b/ }));
  // A short one is shown whole, with nothing to unfold.
  assert.ok(view.find({ type: 'Markdown', text: 'Corto.' }));
  assert.equal(view.findAll({ type: 'Button', text: 'Ver entero' }).length, 2);

  const longCard = view.find({ type: 'Card', text: /^.*Lo que dijo el agente/ });
  assert.ok(longCard);
  const button = view
    .findAll({ type: 'Button', text: 'Ver entero' })
    .find((element) => element.path.startsWith(longCard.path));
  assert.ok(button, 'the long comment has its own «Ver entero»');
  await view.press(button);
  await view.settled();
  assert.ok(view.find({ type: 'Markdown', text: /EL FINAL/ }));
  assert.ok(!view.find({ type: 'Markdown', text: /Línea 20/ }), 'only that comment unfolds');

  // Folding and unfolding reads the thread again; the comment stays whole.
  const before = reads;
  await view.toggle({ type: 'Collapsible', label: TITLE });
  await view.toggle({ type: 'Collapsible', label: TITLE });
  await view.settled();
  assert.equal(reads, before + 1);
  assert.ok(view.find({ type: 'Markdown', text: /EL FINAL/ }));
  assert.deepEqual(view.errors, []);
});

test('a ticket in needs-decision opens its conversation unasked, another state leaves it folded, and one folded by hand stays folded (jhancarlosmj/conductor#44)', async () => {
  let reads = 0;
  let detail = inState('needs-decision');
  const view = await openDetail({
    'ticket.get': () => ({ ok: true as const, value: detail }),
    'ticket.thread': () => {
      reads++;
      return { ok: true as const, value: THREE };
    },
  });
  await view.settled();
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), true);
  assert.equal(reads, 1);
  assert.ok(view.find({ type: 'Markdown', text: /La última pregunta del Conductor\./ }));

  await view.toggle({ type: 'Collapsible', label: TITLE });
  await view.settled();
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), false);
  // Opened again from the board, the detail keeps the conversation as the person left it.
  await view.select({ type: 'Tabs', label: 'Vista' }, 'board');
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await view.settled();
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), false);
  await view.unmount();

  reads = 0;
  detail = inState('agent:review');
  const other = await openDetail({
    'ticket.get': () => ({ ok: true as const, value: detail }),
    'ticket.thread': () => {
      reads++;
      return { ok: true as const, value: THREE };
    },
  });
  await other.settled();
  assert.equal(other.valueOf({ type: 'Collapsible', label: TITLE }), false);
  assert.equal(reads, 0);
  assert.deepEqual(other.errors, []);
});

test('a conversation open because the ticket waited for a decision stays open once it is handed back (jhancarlosmj/conductor#44)', async () => {
  let detail = inState('needs-decision');
  const view = await openDetail({
    'ticket.get': () => ({ ok: true as const, value: detail }),
    'ticket.thread': () => ({ ok: true as const, value: THREE }),
    'ticket.handBack': () => {
      detail = inState('agent:queued');
      return { ok: true as const, value: null };
    },
  });
  await view.settled();
  await view.type({ type: 'Textarea', label: 'Tu respuesta' }, 'Un aviso.');
  await view.press({ type: 'Button', text: 'Devolver al agente' });
  await view.settled();
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), true);
  assert.ok(!view.find({ type: 'Button', text: 'Devolver al agente' }));
  assert.deepEqual(view.errors, []);
});

test('two long comments of one author in the same second unfold one at a time (jhancarlosmj/conductor#44)', async () => {
  const long = (words: string) => `${`${words} `.repeat(120)}FIN`;
  const view = await openDetail({
    'ticket.thread': () => ({
      ok: true as const,
      value: conversation(
        post({ at: '2026-12-13T10:00:00Z', body: long('Primero.') }),
        post({ at: '2026-12-13T10:00:00Z', body: long('Segundo.') }),
      ),
    }),
  });
  await unfold(view);
  const [first] = view.findAll({ type: 'Button', text: 'Ver entero' });
  assert.ok(first);
  await view.press(first);
  await view.settled();
  assert.equal(view.findAll({ type: 'Button', text: 'Ver entero' }).length, 1);
  assert.equal(view.findAll({ type: 'Button', text: 'Ver menos' }).length, 1);
});

test('the detail of the ticket already open, opened again, keeps its conversation open while it is read (jhancarlosmj/conductor#44)', async () => {
  let answer: (value: Answer<TicketDetail>) => void = () => {};
  let pending = false;
  const view = await openDetail({
    'ticket.get': () => {
      if (!pending) return { ok: true as const, value: detailFixture };
      return new Promise<Answer<TicketDetail>>((resolve) => {
        answer = resolve;
      });
    },
    'ticket.thread': () => ({ ok: true as const, value: THREE }),
  });
  await view.settled();
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), true);
  pending = true;
  await view.select({ type: 'Tabs', label: 'Vista' }, 'board');
  const opening = view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), true);
  answer({ ok: true, value: detailFixture });
  await opening;
  await view.settled();
  assert.equal(view.valueOf({ type: 'Collapsible', label: TITLE }), true);
});

test('the panel keeps no fold for a ticket the board no longer shows (jhancarlosmj/conductor#44)', async () => {
  let onBoard = true;
  const view = await openDetail({
    'board.get': () => {
      const board = boardFixture();
      if (onBoard) return { ok: true as const, value: board };
      return {
        ok: true as const,
        value: {
          ...board,
          columns: board.columns.map((column) => ({
            ...column,
            cards: column.cards.filter((card) => card.number !== 15),
          })),
        },
      };
    },
    'ticket.thread': () => ({ ok: true as const, value: THREE }),
  });
  await view.settled();
  await view.toggle({ type: 'Collapsible', label: TITLE });
  await view.settled();
  assert.deepEqual(view.persisted.plugin['conversationsOpen'], { 15: false });
  onBoard = false;
  await view.select({ type: 'Tabs', label: 'Vista' }, 'board');
  await view.press({ label: 'Leer de nuevo' });
  await view.settled();
  assert.deepEqual(view.persisted.plugin['conversationsOpen'], {});
});
