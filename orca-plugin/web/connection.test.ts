// The page's connection to `conductor panel` (web/connection.ts, ADR 0022): the view's
// requests go as a `POST` with the token, and the live view, which Orca's worker answers
// through live.next, comes pushed by Server-Sent Events, the token in the stream's address.
import { assert, test } from 'orca/testing';
import { pageConnection, type PageEnvironment, type StreamLike } from './connection.ts';

type Sent = { url: string; init: RequestInit };

class FakeStream implements StreamLike {
  closed = false;
  readonly listeners: Record<string, ((event: { data?: string }) => void)[]> = {};
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: { data?: string }) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  close() {
    this.closed = true;
  }
  push(answer: unknown) {
    for (const listener of this.listeners['live'] ?? []) listener({ data: JSON.stringify(answer) });
  }
  fail() {
    for (const listener of this.listeners['error'] ?? []) listener({});
  }
}

const live = (version: string) => ({ ok: true, value: { version } });

const page = (answer: unknown = { ok: true, output: { listed: true } }) => {
  let address = new URL('http://127.0.0.1:5123/?token=t0k3n&project=%2Fp%2Fdemo.json');
  const sent: Sent[] = [];
  const streams: FakeStream[] = [];
  const environment: PageEnvironment = {
    address: () => address,
    setAddress: (next) => {
      address = next;
    },
    fetch: async (url, init) => {
      sent.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(answer), { status: 200 });
    },
    openStream: (url) => {
      const stream = new FakeStream(url);
      streams.push(stream);
      return stream;
    },
    storage: { getItem: () => null, setItem: () => {} },
    locale: 'es-ES',
  };
  return { connection: pageConnection(environment), sent, streams, address: () => address };
};

const never = new AbortController().signal;
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

test('live.next is answered by the stream of the project shown, with the token in its address, and never by a POST', async () => {
  const { connection, sent, streams } = page();
  const first = connection.request('live.next', { after: null }, never);
  await turn();
  assert.equal(streams.length, 1);
  const url = new URL(streams[0]?.url ?? '');
  assert.equal(url.pathname, '/events');
  assert.equal(url.searchParams.get('token'), 't0k3n');
  assert.equal(url.searchParams.get('project'), '/p/demo.json');
  streams[0]?.push(live('v1'));
  assert.deepEqual(await first, live('v1'));
  assert.deepEqual(sent, []);
});

test('live.next after a version waits for a newer one, as the worker’s live.next does', async () => {
  const { connection, streams } = page();
  const first = connection.request('live.next', { after: null }, never);
  await turn();
  streams[0]?.push(live('v1'));
  await first;
  let answered: unknown = null;
  void connection.request('live.next', { after: 'v1' }, never).then((answer) => {
    answered = answer;
  });
  await turn();
  streams[0]?.push(live('v1'));
  await turn();
  assert.equal(answered, null, 'the same version is no news');
  streams[0]?.push(live('v2'));
  await turn();
  assert.deepEqual(answered, live('v2'));
  assert.equal(streams.length, 1, 'one stream for every wait');
});

test('a stream already ahead answers at once, and a problem of the live view is answered too', async () => {
  const { connection, streams } = page();
  void connection.request('live.next', { after: null }, never);
  await turn();
  streams[0]?.push(live('v3'));
  assert.deepEqual(await connection.request('live.next', { after: 'v1' }, never), live('v3'));
  streams[0]?.push({ ok: false, problem: 'no se pudo leer el clon' });
  assert.deepEqual(await connection.request('live.next', { after: 'v3' }, never), {
    ok: false,
    problem: 'no se pudo leer el clon',
  });
});

test('a stream that fails rejects the wait as unavailable, so the view asks again', async () => {
  const { connection, streams } = page();
  const waiting = connection.request('live.next', { after: null }, never);
  await turn();
  streams[0]?.fail();
  await assert.rejects(waiting, (error) => (error as { code?: string }).code === 'unavailable');
});

test('an aborted wait rejects with its reason', async () => {
  const { connection } = page();
  const stop = new AbortController();
  const waiting = connection.request('live.next', { after: null }, stop.signal);
  stop.abort(new Error('another project'));
  await assert.rejects(waiting, /another project/);
});

test('choosing another project changes the address and follows its own stream', async () => {
  const { connection, streams, address } = page();
  void connection.request('live.next', { after: null }, never);
  await turn();
  await connection.writeSetting('projectConfig', '/p/other.json');
  assert.equal(address().searchParams.get('project'), '/p/other.json');
  assert.equal(address().searchParams.get('token'), 't0k3n');
  assert.equal(streams[0]?.closed, true);
  assert.deepEqual(await connection.readSettings(), { projectConfig: '/p/other.json' });
  void connection.request('live.next', { after: null }, never);
  await turn();
  assert.equal(new URL(streams[1]?.url ?? '').searchParams.get('project'), '/p/other.json');
});

test('any other request is a POST to request, with the token in its header and the project in its body', async () => {
  const { connection, sent } = page();
  assert.deepEqual(await connection.request('projects.list', undefined, never), { listed: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.url, 'http://127.0.0.1:5123/request');
  assert.equal(sent[0]?.init.method, 'POST');
  assert.equal(new Headers(sent[0]?.init.headers).get('x-conductor-token'), 't0k3n');
  assert.deepEqual(JSON.parse(String(sent[0]?.init.body)), {
    name: 'projects.list',
    input: null,
    project: '/p/demo.json',
  });
});

test('a refusal of the server rejects with its code, as Orca’s host does', async () => {
  const { connection } = page({ ok: false, code: 'unknown_method', message: 'no such handler' });
  await assert.rejects(
    connection.request('ticket.nothing', { number: 1 }, never),
    (error) => (error as { code?: string }).code === 'unknown_method',
  );
});

test('a code of the server that is not Orca’s rejects as action_failed, as Orca treats one it does not know', async () => {
  const { connection } = page({ ok: false, code: 'frobnicated', message: 'it broke' });
  await assert.rejects(
    connection.request('board.get', null, never),
    (error) =>
      (error as { code?: string }).code === 'action_failed' &&
      (error as Error).message === 'it broke',
  );
});
