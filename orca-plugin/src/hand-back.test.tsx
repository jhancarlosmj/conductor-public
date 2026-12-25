// A ticket in needs-decision handed back to its agent from its detail
// (jhancarlosmj/conductor#40): a button beside the comment box, only in needs-decision, that
// asks first when there is no comment, since the Conductor resumes nothing without a
// person's comment, and reads the detail and the board again once the ticket goes back.
import { afterEach, assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing';
import { boardFixture, detailFixture } from './fixtures.ts';
import * as panel from './panel.tsx';
import type { Conversation, HandBackAnswer, TicketDetail, TicketIssue } from './protocol.ts';

let view: TestPanel | undefined;
afterEach(() => view?.unmount());

/** The project the panel shows, which a hand-back names (jhancarlosmj/conductor#48). */
const PROJECT = '/conductor/projects/demo.json';
const BUTTON = { type: 'Button', text: 'Devolver al agente' } as const;
const CONFIRM = { type: 'Button', text: 'Devolver sin respuesta' } as const;
const BOX = { type: 'Textarea', label: 'Tu respuesta' } as const;

const THREAD: Conversation = { url: detailFixture.url, posts: [] };

const inState = (state: TicketIssue['state']): TicketDetail => {
  if (!detailFixture.issue.ok) throw new Error('the fixture reads its issue');
  return { ...detailFixture, issue: { ok: true, value: { ...detailFixture.issue.value, state } } };
};

/** The panel with #15's detail open and its conversation unfolded, counting each read. */
const openConversation = async (
  detail: TicketDetail,
  handBack: (input: { number: number; body: string }) => HandBackAnswer = () => ({
    ok: true,
    value: null,
  }),
) => {
  const reads = { board: 0, detail: 0, thread: 0 };
  const sent: { number: number; body: string; project: string }[] = [];
  const host = mockHost({
    settings: { projectConfig: PROJECT },
    requests: {
      'board.get': () => {
        reads.board++;
        return { ok: true as const, value: boardFixture() };
      },
      'live.next': () => {
        throw hostError('timeout');
      },
      'ticket.get': () => {
        reads.detail++;
        return { ok: true as const, value: detail };
      },
      'ticket.thread': () => {
        reads.thread++;
        return { ok: true as const, value: THREAD };
      },
      'ticket.handBack': (input: { number: number; body: string; project: string }) => {
        sent.push(input);
        return handBack(input);
      },
    },
  });
  view = await mount(panel, { host });
  await view.press({ type: 'ListItem', label: '#15 El agente tiene una pregunta' });
  await view.settled();
  // In needs-decision the conversation opens unasked; in any other state it waits for a
  // press (jhancarlosmj/conductor#44).
  const inDecision = detail.issue.ok && detail.issue.value.state === 'needs-decision';
  assert.equal(view.valueOf({ type: 'Collapsible', label: 'Conversación' }), inDecision);
  if (!inDecision) {
    await view.toggle({ type: 'Collapsible', label: 'Conversación' });
    await view.settled();
  }
  return { view, reads, sent };
};

test('the hand-back button shows only for a ticket in needs-decision (jhancarlosmj/conductor#40)', async () => {
  for (const state of ['agent:review', 'agent:queued', null] as const) {
    const { view } = await openConversation(inState(state));
    assert.ok(!view.find(BUTTON), String(state));
    // The comment box stays, whatever the state.
    assert.ok(view.find(BOX), String(state));
    view.unmount();
  }
  const { view: decision } = await openConversation(inState('needs-decision'));
  assert.ok(decision.find(BUTTON));
  assert.deepEqual(decision.errors, []);
  assert.deepEqual(decision.warnings, []);
});

test('without a comment the button asks first and says the Conductor resumes nothing without a comment; with one it posts it (jhancarlosmj/conductor#40)', async () => {
  const { view, sent } = await openConversation(inState('needs-decision'));
  await view.press(BUTTON);
  await view.settled();
  assert.deepEqual(sent, []);
  const summary = view.summary().join('\n');
  assert.match(summary, /Callout warning "¿Devolver sin respuesta\?"/);
  assert.ok(view.find({ text: /vuelve a poner el ticket en needs-decision/ }));

  // Cancelling sends nothing and puts the question away.
  await view.press({ type: 'Button', text: 'Cancelar' });
  await view.settled();
  assert.ok(!view.find(CONFIRM));
  assert.deepEqual(sent, []);

  await view.press(BUTTON);
  await view.press(CONFIRM);
  await view.settled();
  assert.deepEqual(sent, [{ number: 15, body: '', project: PROJECT }]);

  // With a comment the button sends it at once, with nothing to confirm.
  await view.type(BOX, 'Un aviso.');
  await view.press(BUTTON);
  await view.settled();
  assert.deepEqual(sent.at(-1), { number: 15, body: 'Un aviso.', project: PROJECT });
  assert.ok(!view.find(CONFIRM));
  assert.deepEqual(view.errors, []);
});

test('once the ticket goes back the detail, the board and the conversation are read again, and the comment box empties (jhancarlosmj/conductor#40)', async () => {
  const { view, reads } = await openConversation(inState('needs-decision'));
  const before = { ...reads };
  await view.type(BOX, 'Un aviso.');
  await view.press(BUTTON);
  await view.settled();
  assert.ok(reads.board > before.board, JSON.stringify({ before, reads }));
  assert.ok(reads.detail > before.detail, JSON.stringify({ before, reads }));
  assert.ok(reads.thread > before.thread, JSON.stringify({ before, reads }));
  assert.equal(view.valueOf(BOX), '');
  assert.deepEqual(view.errors, []);
});

test('a comment posted with the label left on says both, and empties the box so the comment is not sent again (jhancarlosmj/conductor#40)', async () => {
  const { view } = await openConversation(inState('needs-decision'), () => ({
    ok: false,
    posted: true,
    problem:
      'Tu respuesta ya está en GitHub, pero la etiqueta needs-decision sigue puesta: gh issue edit failed: HTTP 502',
  }));
  await view.type(BOX, 'Un aviso.');
  await view.press(BUTTON);
  await view.settled();
  assert.match(view.summary().join('\n'), /Callout danger "No se quitó needs-decision"/);
  assert.ok(view.find({ text: /HTTP 502/ }));
  assert.equal(view.valueOf(BOX), '');
});

test('a hand-back the worker refused keeps the comment and says what it found (jhancarlosmj/conductor#40)', async () => {
  const { view, reads } = await openConversation(inState('needs-decision'), () => ({
    ok: false,
    posted: false,
    problem: '#15 ya no está en needs-decision: está en agent:queued. No escribí nada.',
  }));
  const before = { ...reads };
  await view.type(BOX, 'Un aviso.');
  await view.press(BUTTON);
  await view.settled();
  assert.match(view.summary().join('\n'), /Callout danger "No se devolvió el ticket"/);
  assert.ok(view.find({ text: /está en agent:queued/ }));
  assert.equal(view.valueOf(BOX), 'Un aviso.');
  // What the worker found shows in the detail and the board too.
  assert.ok(reads.detail > before.detail);
  assert.ok(reads.board > before.board);
});
