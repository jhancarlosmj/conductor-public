// The server of `conductor panel` (ADR 0022, jhancarlosmj/conductor#73): it serves the web
// panel's page on 127.0.0.1 and answers the page's requests with the panel's own worker
// (src/worker.ts), the code Orca runs, so the page reads and writes exactly what the panel
// in Orca does. Where Orca's worker answers `plugin.request` through `orca.panels.handle`,
// this answers `POST /request`; the live view, which Orca's worker answers through
// live.next, it pushes by Server-Sent Events on `events`. The README of the panel says the
// whole contract, which web/connection.ts keeps on the page's side.
//
// Who may use it: each start makes a random token, which is in the address it opens. A
// request without it, or with a Host or an Origin that is not the server's own, is refused
// with 403 before it reaches the worker, so another site in the browser reaches nothing, by
// DNS rebinding or otherwise. Writes are `POST` only. The project shown is in each request,
// as the page's address holds it, and the server keeps no choice of its own: each project
// has a worker of its own, which reads that project as Orca's reads the one its Settings name.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { projectFiles } from '../src/projects.ts';
import { wait } from '../src/wait.ts';
import activateWorker, { type WorkerHost } from '../src/worker.ts';
import { hostErrorCode } from './host-errors.ts';
import type { JsonValue } from 'orca/host';
import type { PanelServer, PanelServerOptions, StartPanelServer } from './server-types.ts';

export type { PanelServer, PanelServerOptions } from './server-types.ts';

/** The only address the server listens on: the host's loopback, never another interface. */
const HOST = '127.0.0.1';

/** The largest request body taken: a comment, its labels and the project's path. */
const MAX_BODY_BYTES = 1024 * 1024;

/** How long the stream waits before it asks again after the live view failed. */
const LIVE_RETRY_MS = 2_000;

/** The page's files, by the path it asks them by: they hold no data, so they need no token. */
const PAGE_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  '/panel.js': { file: 'panel.js', type: 'text/javascript; charset=utf-8' },
  '/panel.css': { file: 'panel.css', type: 'text/css; charset=utf-8' },
};

/**
 * What the page may load and reach: its own script, styles and server, and the inline
 * styles a Box draws with. No frame may hold it.
 */
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** A handler the worker registered, as `orca.panels.handle` takes it. */
type Handler = (input: never, context: { panel: Caller; signal: AbortSignal }) => unknown;
type Caller = { id: string; surface: 'panel'; contributionId: string };

/** The page, as Orca names the panel that asks. */
const CALLER: Caller = { id: 'web', surface: 'panel', contributionId: 'conductor-flow' };

/** What `POST /request` answers. */
type RequestAnswer = { ok: true; output: unknown } | { ok: false; code: string; message: string };

/** Whether `given` is `token`, compared in a time that does not tell how much of it matched. */
const sameToken = (given: unknown, token: Buffer): boolean => {
  if (typeof given !== 'string') return false;
  const bytes = Buffer.from(given);
  return bytes.length === token.length && timingSafeEqual(bytes, token);
};

/** The headers every answer carries: nothing is kept, nor sniffed, nor told where it came from. */
const COMMON_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const reply = (
  response: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
) => {
  response.writeHead(status, { ...COMMON_HEADERS, 'content-type': type, ...headers });
  response.end(body);
};

const replyJson = (response: ServerResponse, status: number, answer: RequestAnswer) =>
  reply(response, status, 'application/json; charset=utf-8', JSON.stringify(answer));

const refuse = (response: ServerResponse) =>
  reply(response, 403, 'text/plain; charset=utf-8', 'Prohibido.\n');

const notFound = (response: ServerResponse) =>
  reply(response, 404, 'text/plain; charset=utf-8', 'No existe.\n');

/**
 * The request's body, or null once it passes MAX_BODY_BYTES. What comes after the limit is
 * read and dropped, so the client is still there to read the answer that says so.
 */
const bodyOf = (request: IncomingMessage): Promise<string | null> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      tooLarge ||= size > MAX_BODY_BYTES;
      if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });

/** What the page asks of `POST /request`, or null when it is not that. */
const askedOf = (body: string): { name: string; input: unknown; project: string } | null => {
  let asked: unknown;
  try {
    asked = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof asked !== 'object' || asked === null) return null;
  const { name, input = null, project = '' } = asked as Record<string, unknown>;
  if (typeof name !== 'string' || typeof project !== 'string') return null;
  return { name, input, project };
};

/** The code a handler's error reaches the page with: its own when it is Orca's, as Orca does. */
const codeOf = (error: unknown) => hostErrorCode((error as { code?: unknown } | null)?.code);

/** One event of the stream: its type and one line of JSON. */
const event = (data: unknown) => `event: live\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * Starts the server on 127.0.0.1; it answers once the returned promise does. `activate` is
 * the worker that answers the page, the panel's own but in a test that counts its starts.
 */
export async function startPanelServer(
  options: PanelServerOptions & { readonly activate?: (host: WorkerHost) => void },
): Promise<PanelServer> {
  const activate = options.activate ?? activateWorker;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const token = randomBytes(32).toString('base64url');
  const tokenBytes = Buffer.from(token);

  /** Each project's worker, by the project's path: its handlers, by name. */
  const workers = new Map<string, Map<string, Handler>>();
  const workerOf = (project: string): Map<string, Handler> => {
    let handlers = workers.get(project);
    if (!handlers) {
      const own = new Map<string, Handler>();
      const settings: Record<string, string> = {
        ...options.settings?.(project),
        projectConfig: project,
      };
      // As Orca's settings.get: every setting, or the one `key` names.
      function get(): Promise<Record<string, JsonValue>>;
      function get(key: string): Promise<JsonValue | undefined>;
      async function get(key?: string): Promise<JsonValue | undefined> {
        if (key === undefined) return { ...settings };
        return Object.hasOwn(settings, key) ? settings[key] : undefined;
      }
      const host: WorkerHost = {
        panels: {
          handle: (name: string, handler: Handler) => {
            own.set(name, handler);
            return { dispose: () => own.delete(name) };
          },
        },
        settings: { get },
      };
      activate(host);
      handlers = own;
      workers.set(project, handlers);
    }
    return handlers;
  };

  /**
   * The names the worker answers, from the worker of no project, which the page asks for its
   * picker: a request for any other starts no worker.
   */
  const known = new Set(workerOf('').keys());
  known.delete('live.next');

  /**
   * Why `project` is not one the server answers for, or null: none chosen yet, or a file of
   * the folder the picker lists. Any other path starts no worker.
   */
  const projectProblem = async (project: string): Promise<string | null> => {
    if (project === '') return null;
    const files = await projectFiles(options.projectsDir);
    return files.some((file) => join(options.projectsDir, file) === project)
      ? null
      : `${JSON.stringify(project)} no es un proyecto de ${options.projectsDir}: elige uno en la cabecera del panel.`;
  };

  /** Every open stream's end, so closing the server ends them. */
  const streams = new Set<AbortController>();

  const answerRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const body = await bodyOf(request);
    if (body === null) {
      replyJson(response, 413, {
        ok: false,
        code: 'too_large',
        message: 'La petición es demasiado grande.',
      });
      return;
    }
    const asked = askedOf(body);
    if (!asked) {
      replyJson(response, 400, {
        ok: false,
        code: 'invalid_request',
        message: 'La petición no es { name, input, project }.',
      });
      return;
    }
    // live.next is the stream's: the page follows `events` instead.
    if (!known.has(asked.name)) {
      replyJson(response, 200, {
        ok: false,
        code: 'unknown_method',
        message: `El panel no atiende ${JSON.stringify(asked.name)}.`,
      });
      return;
    }
    const problem = await projectProblem(asked.project);
    if (problem) {
      replyJson(response, 200, { ok: false, code: 'invalid_params', message: problem });
      return;
    }
    const handler = workerOf(asked.project).get(asked.name);
    if (!handler) {
      replyJson(response, 200, {
        ok: false,
        code: 'unknown_method',
        message: `El panel no atiende ${JSON.stringify(asked.name)}.`,
      });
      return;
    }
    const ended = new AbortController();
    response.on('close', () => ended.abort());
    let outcome: RequestAnswer;
    try {
      outcome = {
        ok: true,
        output:
          (await handler(asked.input as never, { panel: CALLER, signal: ended.signal })) ?? null,
      };
    } catch (error) {
      outcome = { ok: false, code: codeOf(error), message: (error as Error).message };
    }
    if (!response.writableEnded && !response.destroyed) replyJson(response, 200, outcome);
  };

  /**
   * The live view of `project`, pushed as it changes: once as the stream opens, then each
   * time live.next answers with another version, or with another problem.
   */
  const follow = async (project: string, response: ServerResponse) => {
    const ended = new AbortController();
    streams.add(ended);
    response.on('close', () => ended.abort());
    response.writeHead(200, {
      ...COMMON_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
    });
    response.flushHeaders();
    const { signal } = ended;
    let after: string | null = null;
    let problem = await projectProblem(project);
    if (problem) {
      // The page is told why, once; the stream stays open, so it does not ask again.
      response.write(event({ ok: false, problem }));
      signal.addEventListener('abort', () => {
        streams.delete(ended);
        response.end();
      });
      return;
    }
    try {
      while (!signal.aborted) {
        const next = workerOf(project).get('live.next');
        let live: { ok: true; value: { version: string } } | { ok: false; problem: string };
        try {
          if (!next) throw new Error('El panel no atiende live.next.');
          live = (await next({ after } as never, { panel: CALLER, signal })) as typeof live;
        } catch (error) {
          live = { ok: false, problem: (error as Error).message };
        }
        if (signal.aborted) break;
        if (live.ok) {
          if (live.value.version !== after) response.write(event(live));
          else response.write(':\n\n');
          after = live.value.version;
          problem = null;
        } else {
          if (live.problem !== problem) response.write(event(live));
          else response.write(':\n\n');
          // The next view, once it loads, is news whatever its version.
          after = null;
          problem = live.problem;
          await wait(LIVE_RETRY_MS, signal);
        }
      }
    } finally {
      streams.delete(ended);
      response.end();
    }
  };

  let origin = '';
  let hostHeader = '';

  const route = async (request: IncomingMessage, response: ServerResponse) => {
    // Only the server's own Host: a name another site points at 127.0.0.1 is not it.
    if (request.headers.host !== hostHeader) return refuse(response);
    // An Origin, when the browser sends one, is the server's own.
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      return refuse(response);
    }
    const url = new URL(request.url ?? '/', origin);
    const method = request.method ?? 'GET';
    const page = Object.hasOwn(PAGE_FILES, url.pathname) ? PAGE_FILES[url.pathname] : undefined;
    if (page) {
      if (method !== 'GET' && method !== 'HEAD') return refuse(response);
      return reply(response, 200, page.type, await readFile(join(options.pageDir, page.file)));
    }
    if (url.pathname === '/request') {
      // Every write comes this way, so a request by any other method is refused.
      if (method !== 'POST') return refuse(response);
      if (!sameToken(request.headers['x-conductor-token'], tokenBytes)) return refuse(response);
      return answerRequest(request, response);
    }
    if (url.pathname === '/' || url.pathname === '/events') {
      if (method !== 'GET') return refuse(response);
      // An EventSource sends no headers: the token is in the address, as the page's is.
      if (!sameToken(url.searchParams.get('token'), tokenBytes)) return refuse(response);
      if (url.pathname === '/events')
        return follow(url.searchParams.get('project') ?? '', response);
      return reply(
        response,
        200,
        'text/html; charset=utf-8',
        await readFile(join(options.pageDir, 'index.html')),
        { 'content-security-policy': PAGE_POLICY, 'x-frame-options': 'DENY' },
      );
    }
    return notFound(response);
  };

  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      // The detail, which may name the host's files, goes to the log and never to the page.
      log(
        `conductor panel: ${request.method} ${request.url?.split('?')[0]}: ${(error as Error).message}`,
      );
      if (response.headersSent) response.destroy();
      else reply(response, 500, 'text/plain; charset=utf-8', 'Error del servidor.\n');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: HOST, port: options.port ?? 0 }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  origin = `http://${HOST}:${port}`;
  hostHeader = `${HOST}:${port}`;

  return {
    host: HOST,
    port,
    origin,
    token,
    url: `${origin}/?token=${token}`,
    close: async () => {
      for (const stream of streams) stream.abort();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

// The bundle's export is what src/panel.ts loads: `tsc` fails here when they part.
startPanelServer satisfies StartPanelServer;
