// The server of `conductor panel` (web/server.ts, ADR 0022, jhancarlosmj/conductor#73), with
// the panel's own worker on two demonstration projects and their stand-in `gh`, which notes
// each call. A request without the start's token, with a Host or an Origin that is not the
// server's, or a write by any method but POST, is refused and reaches no handler, so the
// stand-in `gh` gets no call; the same write, sent as the page sends it, does reach GitHub.
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before } from 'node:test';
import { assert, test } from 'orca/testing';
import { loadConductor, type Conductor } from '../src/conductor.ts';
import { createDemo, DEMO_REPO, type Demo } from '../src/demo.ts';
import activateWorker, { type WorkerHost } from '../src/worker.ts';
import { startPanelServer, type PanelServer } from './server.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

let conductor: Conductor;
let one: Demo;
let two: Demo;
/** The folder the picker lists, with each demo's configuration in it. */
let projectsDir = '';
let projectOne = '';
let projectTwo = '';
let pageDir = '';
let server: PanelServer;
/** How many workers the server started: one per project it answered for. */
let activated = 0;

/** The settings the worker of each demo reads, as Orca's Settings would hold them. */
const settingsOf = (demo: Demo) => ({
  conductorPath: root,
  tickLog: demo.tickLogPath,
  ghPath: demo.ghPath,
  // Never the real ~/.conductor.
  hostDir: demo.dir,
});

/** The panel's worker, counted each time the server starts one. */
const countedWorker = (host: WorkerHost) => {
  activated += 1;
  activateWorker(host);
};

before(async () => {
  conductor = await loadConductor(root);
  one = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-server-one-')), conductor);
  two = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-server-two-')), conductor);
  projectsDir = await mkdtemp(join(tmpdir(), 'conductor-server-projects-'));
  projectOne = join(projectsDir, 'demo.json');
  projectTwo = join(projectsDir, 'demo-two.json');
  await writeFile(projectOne, await readFile(one.configPath, 'utf8'));
  // The second project is named apart, so each board says whose it is.
  const config = JSON.parse(await readFile(two.configPath, 'utf8')) as Record<string, unknown>;
  await writeFile(projectTwo, JSON.stringify({ ...config, name: 'demo-two' }));
  pageDir = await mkdtemp(join(tmpdir(), 'conductor-server-page-'));
  await writeFile(join(pageDir, 'index.html'), '<!doctype html><title>Conductor</title>');
  await writeFile(join(pageDir, 'panel.js'), 'export {};');
  await writeFile(join(pageDir, 'panel.css'), 'main {}');
  server = await startPanelServer({
    pageDir,
    projectsDir,
    settings: (project) => settingsOf(project === projectTwo ? two : one),
    activate: countedWorker,
  });
});

after(async () => {
  await server.close();
  for (const dir of [one.dir, two.dir, projectsDir, pageDir]) {
    await rm(dir, { recursive: true, force: true });
  }
});

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

type Sent = {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
};

/** Sends one request to the server, with the Host the browser would send unless told another. */
const send = ({ method = 'GET', path, headers = {}, body }: Sent): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const sent = request(
      {
        host: '127.0.0.1',
        port: server.port,
        method,
        path,
        headers: { host: `127.0.0.1:${server.port}`, ...headers },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }),
        );
      },
    );
    sent.on('error', reject);
    sent.end(body);
  });

const own = () => server.origin;
const token = () => server.token;

/** The page's request for `name`, as web/connection.ts sends it. */
const ask = (name: string, input: unknown, project: string, headers: Record<string, string> = {}) =>
  send({
    method: 'POST',
    path: '/request',
    headers: {
      'content-type': 'application/json',
      'x-conductor-token': token(),
      origin: own(),
      ...headers,
    },
    body: JSON.stringify({ name, input, project }),
  });

/** Each call the stand-in `gh` of `demo` got so far, one per line. */
const ghCalls = async (demo: Demo): Promise<string[]> =>
  (await readFile(demo.ghCallsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean);

/** What the stand-in `gh` of `demo` read on its standard input: every comment it took. */
const ghInput = (demo: Demo): Promise<string> => readFile(demo.ghInputPath, 'utf8').catch(() => '');

/** The person's comment on #15, the ticket that waits for a decision. */
const comment = (body: string) => ({ number: 15, body, project: projectOne });

/**
 * Runs `send` and checks that the server refused it with 403 and that the stand-in `gh` got
 * no call: nothing read, nothing written.
 */
const refusedAndUnwritten = async (sent: () => Promise<Reply>) => {
  const calls = await ghCalls(one);
  const input = await ghInput(one);
  const reply = await sent();
  assert.equal(reply.status, 403, `${reply.status} ${reply.body}`);
  assert.deepEqual(await ghCalls(one), calls);
  assert.equal(await ghInput(one), input);
};

const query = (values: Record<string, string>) => `?${new URLSearchParams(values)}`;

test('it listens on 127.0.0.1 alone, on a port of its own', async () => {
  assert.equal(server.host, '127.0.0.1');
  assert.ok(server.port > 0);
  assert.equal(server.origin, `http://127.0.0.1:${server.port}`);
  assert.equal(server.url, `http://127.0.0.1:${server.port}/?token=${server.token}`);
  // A server that listened there would answer at once: one that sends no answer within a
  // second, as a route to nowhere would, is not reached either.
  const reaches = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port: server.port, timeout: 1_000 });
      const done = (reached: boolean) => {
        socket.destroy();
        resolve(reached);
      };
      socket.on('connect', () => done(true));
      socket.on('timeout', () => done(false));
      socket.on('error', () => done(false));
    });
  assert.equal(await reaches('127.0.0.1'), true);
  // Neither the IPv6 loopback nor any address of the machine's other interfaces.
  // A link-local address is reached only through its interface, so it is named with it.
  const others = Object.entries(networkInterfaces())
    .flatMap(([name, addresses]) =>
      (addresses ?? []).map(({ address }) =>
        address.startsWith('fe80:') ? `${address}%${name}` : address,
      ),
    )
    .filter((address) => address !== '127.0.0.1');
  assert.ok(others.includes('::1'));
  const reached = await Promise.all(
    others.map(async (address) => [address, await reaches(address)]),
  );
  assert.deepEqual(
    reached.filter(([, yes]) => yes),
    [],
  );
});

test('each start makes a token of its own, long and random', async () => {
  const other = await startPanelServer({ pageDir, projectsDir, settings: () => settingsOf(one) });
  try {
    assert.notEqual(other.token, server.token);
    assert.notEqual(other.port, server.port);
    assert.match(server.token, /^[\w-]{43}$/);
  } finally {
    await other.close();
  }
});

test('the page, with the token in its address, is served with headers that keep it its own', async () => {
  const reply = await send({ path: `/${query({ token: token(), project: projectOne })}` });
  assert.equal(reply.status, 200);
  assert.equal(reply.body, '<!doctype html><title>Conductor</title>');
  assert.match(reply.headers['content-type'] ?? '', /^text\/html/);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.equal(reply.headers['referrer-policy'], 'no-referrer');
  const policy = String(reply.headers['content-security-policy'] ?? '');
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /connect-src 'self'/);
  for (const [path, type] of [
    ['/panel.js', /^text\/javascript/],
    ['/panel.css', /^text\/css/],
  ] as const) {
    const file = await send({ path });
    assert.equal(file.status, 200, path);
    assert.match(file.headers['content-type'] ?? '', type);
  }
});

test('a request without the token, or with another, is refused and writes nothing', async () => {
  const write = JSON.stringify({
    name: 'ticket.comment',
    input: comment('Sí.'),
    project: projectOne,
  });
  const tokens: Record<string, string>[] = [
    {},
    { 'x-conductor-token': 'not-the-token' },
    { 'x-conductor-token': '' },
  ];
  for (const given of tokens) {
    await refusedAndUnwritten(() =>
      send({
        method: 'POST',
        path: '/request',
        headers: { 'content-type': 'application/json', origin: own(), ...given },
        body: write,
      }),
    );
  }
  // The token in the address does not stand for the header a request needs.
  await refusedAndUnwritten(() =>
    send({
      method: 'POST',
      path: `/request${query({ token: token() })}`,
      headers: { 'content-type': 'application/json', origin: own() },
      body: write,
    }),
  );
  await refusedAndUnwritten(() => send({ path: '/' }));
  await refusedAndUnwritten(() => send({ path: `/${query({ token: `${token()}x` })}` }));
  await refusedAndUnwritten(() => send({ path: `/events${query({ project: projectOne })}` }));
  await refusedAndUnwritten(() =>
    send({ path: `/events${query({ token: 'nope', project: projectOne })}` }),
  );
});

test('a request with a Host that is not the server’s is refused and writes nothing, as a DNS rebinding would send it', async () => {
  for (const host of [
    `localhost:${server.port}`,
    `attacker.example:${server.port}`,
    '127.0.0.1',
    `127.0.0.1:${server.port + 1}`,
  ]) {
    await refusedAndUnwritten(() =>
      ask('ticket.comment', comment(`Por ${host}.`), projectOne, { host }),
    );
    await refusedAndUnwritten(() =>
      send({ path: `/${query({ token: token() })}`, headers: { host } }),
    );
    await refusedAndUnwritten(() =>
      send({
        path: `/events${query({ token: token(), project: projectOne })}`,
        headers: { host },
      }),
    );
  }
});

test('a request with an Origin that is not the server’s is refused and writes nothing', async () => {
  for (const origin of [
    'https://attacker.example',
    `http://localhost:${server.port}`,
    `http://127.0.0.1:${server.port + 1}`,
    'null',
  ]) {
    await refusedAndUnwritten(() =>
      ask('ticket.comment', comment(`Desde ${origin}.`), projectOne, { origin }),
    );
    await refusedAndUnwritten(() =>
      send({
        path: `/events${query({ token: token(), project: projectOne })}`,
        headers: { origin },
      }),
    );
  }
});

test('a write by any method but POST is refused and writes nothing, with the token or without', async () => {
  const write = query({
    token: token(),
    name: 'ticket.comment',
    input: JSON.stringify(comment('Por GET.')),
    project: projectOne,
  });
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    await refusedAndUnwritten(() =>
      send({
        method,
        path: `/request${write}`,
        headers: {
          'content-type': 'application/json',
          'x-conductor-token': token(),
          origin: own(),
        },
        body:
          method === 'GET'
            ? undefined
            : JSON.stringify({
                name: 'ticket.comment',
                input: comment('Por otro método.'),
                project: projectOne,
              }),
      }),
    );
  }
});

test('the same write, sent as the page sends it, runs the worker’s writer once', async () => {
  const calls = (await ghCalls(one)).length;
  const input = await ghInput(one);
  const reply = await ask('ticket.comment', comment('Que muestre un aviso.'), projectOne);
  assert.equal(reply.status, 200);
  assert.deepEqual(JSON.parse(reply.body), { ok: true, output: { ok: true, value: null } });
  const writes = (await ghCalls(one))
    .slice(calls)
    .filter((call) => call.startsWith('issue\tcomment'));
  assert.deepEqual(writes, [`issue\tcomment\t15\t-R\t${DEMO_REPO}\t--body-file\t-\t`]);
  assert.equal((await ghInput(one)).slice(input.length), 'Que muestre un aviso.');
});

test('a request names a handler of the worker; live.next, which the stream replaces, and any other name are unknown', async () => {
  for (const name of ['live.next', 'board.write', 'toString', '__proto__']) {
    const reply = await ask(name, { after: null }, projectOne);
    assert.equal(reply.status, 200);
    const answer = JSON.parse(reply.body) as { ok: boolean; code: string };
    assert.equal(answer.ok, false, name);
    assert.equal(answer.code, 'unknown_method', name);
  }
  const malformed = await send({
    method: 'POST',
    path: '/request',
    headers: { 'content-type': 'application/json', 'x-conductor-token': token(), origin: own() },
    body: '{"name":',
  });
  assert.equal(malformed.status, 400);
  assert.equal((JSON.parse(malformed.body) as { code: string }).code, 'invalid_request');
});

test('a request with no Origin, as a tool other than a browser sends it, is answered', async () => {
  const reply = await send({
    method: 'POST',
    path: '/request',
    headers: { 'content-type': 'application/json', 'x-conductor-token': token() },
    body: JSON.stringify({ name: 'code.get', input: null, project: projectOne }),
  });
  assert.equal(reply.status, 200);
  assert.equal((JSON.parse(reply.body) as { ok: boolean }).ok, true);
});

test('two pages with two projects in their addresses each see their own board', async () => {
  type Board = { ok: true; output: { ok: true; value: { project: string } } };
  const [first, second] = await Promise.all(
    [projectOne, projectTwo].map(
      async (project) => JSON.parse((await ask('board.get', null, project)).body) as Board,
    ),
  );
  assert.equal(first?.output.value.project, 'demo');
  assert.equal(second?.output.value.project, 'demo-two');
});

/** A Server-Sent Events stream of the server, read as an EventSource reads it. */
type Stream = {
  readonly status: Promise<number>;
  /** The next event, or null when none comes within `ms`. */
  next(ms: number): Promise<{ type: string; data: string } | null>;
  close(): void;
};

const follow = (path: string): Stream => {
  const events: { type: string; data: string }[] = [];
  let wake: (() => void) | null = null;
  let resolveStatus: (status: number) => void = () => {};
  const status = new Promise<number>((resolve) => (resolveStatus = resolve));
  const sent = request(
    {
      host: '127.0.0.1',
      port: server.port,
      path,
      headers: { host: `127.0.0.1:${server.port}`, accept: 'text/event-stream' },
    },
    (response) => {
      resolveStatus(response.statusCode ?? 0);
      response.setEncoding('utf8');
      let buffer = '';
      response.on('data', (chunk: string) => {
        buffer += chunk;
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let type = 'message';
          const data: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) type = line.slice('event: '.length);
            else if (line.startsWith('data: ')) data.push(line.slice('data: '.length));
          }
          if (data.length) events.push({ type, data: data.join('\n') });
          wake?.();
        }
      });
    },
  );
  sent.on('error', () => resolveStatus(0));
  sent.end();
  return {
    status,
    async next(ms) {
      const deadline = Date.now() + ms;
      while (events.length === 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, Math.max(0, deadline - Date.now()));
        });
        wake = null;
      }
      return events.shift() ?? null;
    },
    close: () => sent.destroy(),
  };
};

type LiveEvent = { ok: true; value: { version: string; journals: Record<string, string> } };

const live = (event: { type: string; data: string } | null): LiveEvent => {
  assert.ok(event, 'no event came');
  assert.equal(event.type, 'live');
  assert.equal(event.data.includes('\n'), false);
  const answer = JSON.parse(event.data) as LiveEvent;
  assert.equal(answer.ok, true, event.data);
  return answer;
};

const eventsOf = (project: string) => `/events${query({ token: token(), project })}`;

/** Changes ticket `number`'s journal of `demo`, as a tick that writes it does. */
const touchJournal = async (demo: Demo, number: number) => {
  const later = new Date(Date.now() + 60_000);
  await utimes(join(conductor.journalDir(demo.clonePath), `${number}.json`), later, later);
};

test('a change in the journal reaches an open stream, as a live event with a new version', async () => {
  const stream = follow(eventsOf(projectOne));
  try {
    assert.equal(await stream.status, 200);
    const first = live(await stream.next(10_000));
    await touchJournal(one, 14);
    const next = live(await stream.next(10_000));
    assert.notEqual(next.value.version, first.value.version);
    assert.notEqual(next.value.journals['14'], first.value.journals['14']);
    assert.equal(next.value.journals['15'], first.value.journals['15']);
  } finally {
    stream.close();
  }
});

test('two streams with two projects in their addresses each get their own project’s changes', async () => {
  const streams = [follow(eventsOf(projectOne)), follow(eventsOf(projectTwo))] as const;
  try {
    const [first, second] = await Promise.all(
      streams.map(async (stream) => live(await stream.next(10_000))),
    );
    await touchJournal(two, 15);
    const changed = live(await streams[1].next(10_000));
    assert.notEqual(changed.value.journals['15'], second?.value.journals['15']);
    // The first project's journal did not change: its stream says nothing new.
    assert.equal(await streams[0].next(2_500), null);
    assert.ok(first);
  } finally {
    for (const stream of streams) stream.close();
  }
});

test('an unknown path is not found, and the server keeps no choice of project between requests', async () => {
  const reply = await send({ path: `/worker.js${query({ token: token() })}` });
  assert.equal(reply.status, 404);
  // A request that names no project is answered for none, whatever was asked before.
  await ask('board.get', null, projectTwo);
  const none = JSON.parse((await ask('board.get', null, '')).body) as {
    ok: true;
    output: { ok: boolean; problem: string };
  };
  assert.equal(none.output.ok, false);
  assert.match(none.output.problem, /Falta el proyecto/);
});

test('a body past its limit is answered 413 too_large, not cut off', async () => {
  const calls = await ghCalls(one);
  const reply = await ask('ticket.comment', comment('x'.repeat(2 * 1024 * 1024)), projectOne);
  assert.equal(reply.status, 413);
  assert.equal((JSON.parse(reply.body) as { code: string }).code, 'too_large');
  assert.deepEqual(await ghCalls(one), calls);
});

test('a failure of the server answers 500 with no detail, which it logs instead', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'conductor-server-empty-'));
  const logged: string[] = [];
  const broken = await startPanelServer({
    pageDir: empty,
    projectsDir,
    log: (line) => logged.push(line),
  });
  try {
    const reply = await new Promise<Reply>((resolve, reject) => {
      const sent = request(
        {
          host: '127.0.0.1',
          port: broken.port,
          path: '/panel.js',
          headers: { host: `127.0.0.1:${broken.port}` },
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (text += chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }),
          );
        },
      );
      sent.on('error', reject);
      sent.end();
    });
    assert.equal(reply.status, 500);
    assert.equal(reply.body.includes(empty), false, reply.body);
    assert.equal(reply.body.includes('ENOENT'), false, reply.body);
    assert.ok(
      logged.some((line) => line.includes(join(empty, 'panel.js'))),
      logged.join('\n'),
    );
  } finally {
    await broken.close();
    await rm(empty, { recursive: true, force: true });
  }
});

test('only a project of the folder the picker lists is answered, and no other starts a worker', async () => {
  // Every project but these two was answered before: their workers are made.
  await ask('board.get', null, projectOne);
  await ask('board.get', null, projectTwo);
  await ask('projects.list', null, '');
  const before = activated;
  for (const project of [
    one.configPath,
    join(projectsDir, 'missing.json'),
    join(projectsDir, 'example.json'),
    join(projectsDir, '..', 'demo.json'),
    `${projectsDir}/./demo.json`,
    '/etc/passwd',
    'demo.json',
  ]) {
    const reply = await ask('board.get', null, project);
    assert.equal(reply.status, 200);
    const answer = JSON.parse(reply.body) as { ok: boolean; code: string };
    assert.equal(answer.ok, false, project);
    assert.equal(answer.code, 'invalid_params', project);
    const stream = follow(eventsOf(project));
    try {
      const event = await stream.next(5_000);
      assert.ok(event);
      assert.equal((JSON.parse(event.data) as { ok: boolean }).ok, false);
    } finally {
      stream.close();
    }
  }
  // A method no worker has starts none either, for any project.
  for (const project of [projectOne, join(projectsDir, 'other.json')]) {
    await ask('board.write', null, project);
  }
  assert.equal(activated, before);
});
