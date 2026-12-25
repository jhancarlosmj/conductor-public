// A git server over HTTP on the loopback address, for the tests of the App's
// pushes (ADR 0019): git's own http-backend serves the fixtures' bare
// repositories, and only a request that carries the App's token as GitHub
// asks for it, Basic auth as `x-access-token`, gets past it. Every request is
// noted with the Authorization header it carried.
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, basename } from 'node:path';
import { ENV } from './git-fixture.ts';

export interface GitHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
}

export interface GitHttpServer {
  /** Where the server listens, as `http://127.0.0.1:<port>`. */
  readonly url: string;
  readonly requests: GitHttpRequest[];
  close(): Promise<void>;
}

/** The Authorization header git sends for `token`, as GitHub takes an installation token. */
export const tokenHeader = (token: string) =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;

/**
 * Serve each bare repository of `repos` at `/<name>.git`, its key, to a
 * request whose Authorization header is `tokenHeader(token)`; any other gets
 * 401.
 */
export const gitHttpServer = async (
  repos: Readonly<Record<string, string>>,
  token: string,
): Promise<GitHttpServer> => {
  const requests: GitHttpRequest[] = [];
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const authorization = request.headers.authorization;
    requests.push({ method: request.method ?? '', path: url.pathname, authorization });
    const name = Object.keys(repos).find((repo) => url.pathname.startsWith(`/${repo}.git/`));
    const bare = name === undefined ? undefined : repos[name];
    if (authorization !== tokenHeader(token) || name === undefined || bare === undefined) {
      response.writeHead(authorization === undefined ? 401 : 403, {
        'WWW-Authenticate': 'Basic realm="git"',
      });
      response.end();
      return;
    }
    const child = spawn('git', ['http-backend'], {
      env: {
        ...ENV,
        GIT_PROJECT_ROOT: dirname(bare),
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: `/${basename(bare)}${url.pathname.slice(`/${name}.git`.length)}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method ?? 'GET',
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        ...(request.headers['content-length'] === undefined
          ? {}
          : { CONTENT_LENGTH: request.headers['content-length'] }),
        ...(request.headers['content-encoding'] === undefined
          ? {}
          : { HTTP_CONTENT_ENCODING: request.headers['content-encoding'] }),
        ...(request.headers['git-protocol'] === undefined
          ? {}
          : { GIT_PROTOCOL: String(request.headers['git-protocol']) }),
        REMOTE_USER: 'x-access-token',
        REMOTE_ADDR: '127.0.0.1',
      },
    });
    const out: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.resume();
    request.pipe(child.stdin);
    child.on('close', () => {
      // A CGI answer: its headers, a blank line, then the body.
      const whole = Buffer.concat(out);
      const end = whole.indexOf('\r\n\r\n');
      const head = whole.subarray(0, end).toString().split('\r\n');
      const body = whole.subarray(end + 4);
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head) {
        const at = line.indexOf(':');
        const key = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        if (key.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else if (key) headers[key] = value;
      }
      response.writeHead(status, headers);
      response.end(body);
    });
  };
  const server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
};
