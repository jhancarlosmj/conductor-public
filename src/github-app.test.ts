// The GitHub App the Conductor writes as (ADR 0019): the token it signs with
// the App's key, and the installation token GitHub gives for it. The key is
// one the test makes, and GitHub is a stand-in that checks what it is sent.
import { createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appJwt,
  APP_PERMISSIONS,
  GitHubAppError,
  installationToken,
  missingPermissions,
  type GitHubApi,
  fetchApi,
  readKeyFile,
  repoName,
} from './github-app.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

const part = (jwt: string, at: number): Record<string, unknown> =>
  JSON.parse(Buffer.from(jwt.split('.')[at] ?? '', 'base64url').toString('utf8'));

/** Whether `jwt` is signed with RS256 by the key whose public half is `key`. */
const signedBy = (jwt: string, key: KeyObject) => {
  const [header = '', payload = '', signature = ''] = jwt.split('.');
  return verify(
    'sha256',
    Buffer.from(`${header}.${payload}`),
    key,
    Buffer.from(signature, 'base64url'),
  );
};

describe('appJwt', () => {
  it('has the header and the claims GitHub asks for: RS256, iss, iat, and an exp at most ten minutes on', () => {
    const jwt = appJwt(123456, PEM, NOW);

    expect(jwt.split('.')).toHaveLength(3);
    expect(part(jwt, 0)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = part(jwt, 1);
    expect(claims).toEqual({ iss: '123456', iat: expect.any(Number), exp: expect.any(Number) });
    const now = NOW / 1000;
    const { iat, exp } = claims as { iat: number; exp: number };
    // A minute back, for a clock of GitHub's that runs behind ours.
    expect(iat).toBe(now - 60);
    expect(exp).toBeGreaterThan(now);
    expect(exp - now).toBeLessThanOrEqual(600);
    expect(exp - iat).toBeLessThanOrEqual(600);
    expect(signedBy(jwt, publicKey)).toBe(true);
  });

  it('is not signed by another key', () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
    expect(signedBy(appJwt(1, PEM, NOW), other)).toBe(false);
  });

  it('refuses what is not a private key, without saying it', () => {
    expect(() => appJwt(1, 'not a key', NOW)).toThrow(GitHubAppError);
    expect(() => appJwt(1, 'not a key', NOW)).not.toThrow(/not a key/);
  });
});

interface Call {
  readonly method: string;
  readonly path: string;
  readonly token: string;
  readonly body?: unknown;
}

const GRANTED = { ...APP_PERMISSIONS };

/** GitHub as the App sees it: answers each call with what `answers` gives for it. */
const fakeApi = (
  calls: Call[],
  answers: Partial<Record<string, { status: number; body: unknown }>> = {},
): GitHubApi => {
  const key = createPublicKey(PEM);
  return async (method, path, token, body) => {
    calls.push({ method, path, token, ...(body === undefined ? {} : { body }) });
    const answer = answers[`${method} ${path}`];
    if (answer) return answer;
    if (method === 'GET' && path === '/app') {
      if (!signedBy(token, key))
        return { status: 401, body: { message: 'A JSON web token could not be decoded' } };
      return {
        status: 200,
        body: { slug: 'conductor-demo', owner: { login: 'owner', type: 'Organization' } },
      };
    }
    if (method === 'GET' && path === '/repos/owner/demo/installation') {
      return { status: 200, body: { id: 77, permissions: GRANTED } };
    }
    if (method === 'POST' && path === '/app/installations/77/access_tokens') {
      return {
        status: 201,
        body: { token: 'ghs_fake', expires_at: '2026-12-24T13:00:00Z', permissions: GRANTED },
      };
    }
    return { status: 404, body: { message: 'Not Found' } };
  };
};

describe('installationToken', () => {
  it("finds the App's installation on the repository and asks a token for that repository alone", async () => {
    const calls: Call[] = [];

    const grant = await installationToken(
      fakeApi(calls),
      { appId: 9, privateKey: PEM },
      repoName('owner/demo'),
      NOW,
    );

    expect(grant).toEqual({
      slug: 'conductor-demo',
      owner: { login: 'owner', type: 'Organization' },
      token: 'ghs_fake',
      expiresAt: '2026-12-24T13:00:00Z',
      permissions: GRANTED,
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /app',
      'GET /repos/owner/demo/installation',
      'POST /app/installations/77/access_tokens',
    ]);
    expect(calls[2]?.body).toEqual({ repositories: ['demo'] });
    for (const call of calls) expect(part(call.token, 1)).toMatchObject({ iss: '9' });
  });

  it.each([
    ['refused', 'GET /app', 401],
    ['not-installed', 'GET /repos/owner/demo/installation', 404],
    ['refused', 'POST /app/installations/77/access_tokens', 403],
  ] as const)('says %s when GitHub answers %s with %i', async (kind, call, status) => {
    const api = fakeApi([], { [call]: { status, body: { message: 'no' } } });

    const error = await installationToken(
      api,
      { appId: 9, privateKey: PEM },
      repoName('owner/demo'),
      NOW,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GitHubAppError);
    expect(error).toMatchObject({ kind });
  });

  it('says unreachable when GitHub does not answer', async () => {
    const api: GitHubApi = async () => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com');
    };

    await expect(
      installationToken(api, { appId: 9, privateKey: PEM }, repoName('owner/demo'), NOW),
    ).rejects.toMatchObject({ kind: 'unreachable', message: expect.stringContaining('ENOTFOUND') });
  });
});

describe('fetchApi', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends every call to https://api.github.com, whatever the environment names', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return new Response('{}', { status: 200 });
    });
    vi.stubEnv('CONDUCTOR_GITHUB_API_URL', 'http://attacker.example');
    vi.stubEnv('GITHUB_API_URL', 'http://attacker.example');

    await fetchApi()('GET', '/app', 'jwt');

    expect(urls).toEqual(['https://api.github.com/app']);
  });
});

describe('the installation found', () => {
  it.each(['../../user', -1, 0, 1.5, '77', null])(
    'refuses an installation id of %j, and asks no token with it',
    async (id) => {
      const calls: Call[] = [];
      const api = fakeApi(calls, {
        'GET /repos/owner/demo/installation': { status: 200, body: { id, permissions: GRANTED } },
      });

      await expect(
        installationToken(api, { appId: 9, privateKey: PEM }, repoName('owner/demo'), NOW),
      ).rejects.toMatchObject({ kind: 'refused' });
      expect(calls.map((call) => call.method)).toEqual(['GET', 'GET']);
    },
  );
});

describe('missingPermissions', () => {
  it('names statuses: read for an App made before it was asked for (#81)', () => {
    const before = {
      issues: 'write',
      pull_requests: 'write',
      contents: 'write',
      metadata: 'read',
      checks: 'read',
      actions: 'read',
    };

    expect(missingPermissions(before)).toEqual(['statuses: read']);
    expect(missingPermissions({ ...before, statuses: 'read' })).toEqual([]);
  });
});

describe('readKeyFile', () => {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('reads the key file, and refuses one that is a link, without following it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-key-'));
    made.push(dir);
    const real = join(dir, 'real.pem');
    await writeFile(real, PEM, { mode: 0o600 });
    await symlink(real, join(dir, 'link.pem'));

    expect(await readKeyFile(real)).toBe(PEM);
    await expect(readKeyFile(join(dir, 'link.pem'))).rejects.toMatchObject({ code: 'ELOOP' });
  });
});

describe('repoName', () => {
  it('splits owner/name once', () => {
    expect(repoName('owner/demo')).toEqual({ owner: 'owner', name: 'demo' });
  });
});
