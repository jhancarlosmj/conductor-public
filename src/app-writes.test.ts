// The App's tokens as a tick holds them (ADR 0019, jhancarlosmj/conductor#63):
// granted for each repository it writes on before anything runs, given again
// before their hour is up, and given back at the end. GitHub is a stand-in.
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { readAppRecord } from './app-record.ts';
import { AppCredentialError, appPush, appTokens, appWrites, githubRepoOf } from './app-writes.ts';
import type { GitHubApi } from './github-app.ts';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const HOUR = 3_600_000;

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const keyFile = async (text = PEM) => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-app-'));
  made.push(dir);
  const path = join(dir, 'github-app.pem');
  await writeFile(path, text, { mode: 0o600 });
  return path;
};

/** GitHub with the App installed on owner/demo and owner/wiki; each token lives an hour from `clock()`. */
const fakeApi = (calls: string[], clock: () => number, refuse = false): GitHubApi => {
  let issued = 0;
  return async (method, path, token) => {
    calls.push(`${method} ${path}${method === 'DELETE' ? ` ${token}` : ''}`);
    if (refuse) return { status: 401, body: { message: 'Bad credentials' } };
    if (path === '/app') return { status: 200, body: { slug: 'conductor-demo', owner: {} } };
    const installed = /^\/repos\/owner\/(demo|wiki)\/installation$/.exec(path);
    if (installed) return { status: 200, body: { id: installed[1] === 'demo' ? 1 : 2 } };
    if (method === 'POST') {
      issued++;
      return {
        status: 201,
        body: {
          token: `ghs_${path.split('/')[3]}_${issued}`,
          expires_at: new Date(clock() + HOUR).toISOString(),
          permissions: {},
        },
      };
    }
    if (method === 'DELETE') return { status: 204, body: null };
    return { status: 404, body: { message: 'Not Found' } };
  };
};

describe('appTokens (jhancarlosmj/conductor#63)', () => {
  it('grants a token for each repository before anything runs, and knows its login', async () => {
    const calls: string[] = [];
    const path = await keyFile();
    const tokens = await appTokens(
      { appId: 9, privateKeyPath: path },
      ['owner/demo', 'owner/wiki', 'owner/demo'],
      { api: fakeApi(calls, () => NOW), now: () => NOW },
    );

    expect(tokens.login).toBe('conductor-demo[bot]');
    expect(calls.filter((call) => call.startsWith('POST'))).toEqual([
      'POST /app/installations/1/access_tokens',
      'POST /app/installations/2/access_tokens',
    ]);
    expect(await tokens.token('owner/demo')).toBe('ghs_1_1');
    expect(await tokens.token('owner/wiki')).toBe('ghs_2_2');
    // No new grant for a token with most of its hour left.
    expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(2);
  });

  it('asks for a new token before the hour is up, and gives every one back at the end', async () => {
    const calls: string[] = [];
    let now = NOW;
    const tokens = await appTokens({ appId: 9, privateKeyPath: await keyFile() }, ['owner/demo'], {
      api: fakeApi(calls, () => now),
      now: () => now,
    });
    const first = await tokens.token('owner/demo');

    now += 55 * 60_000;
    const second = await tokens.token('owner/demo');
    await tokens.revoke();

    expect(second).not.toBe(first);
    expect(calls.filter((call) => call.startsWith('DELETE'))).toEqual([
      `DELETE /installation/token ${first}`,
      `DELETE /installation/token ${second}`,
    ]);
  });

  it('says why when there is no key, and asks GitHub nothing', async () => {
    const calls: string[] = [];
    const missing = join(tmpdir(), 'conductor-no-such-key.pem');

    const error = await appTokens({ appId: 9, privateKeyPath: missing }, ['owner/demo'], {
      api: fakeApi(calls, () => NOW),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppCredentialError);
    expect((error as Error).message).toContain(missing);
    expect(calls).toEqual([]);
  });

  it('says why when GitHub refuses the key, never what the key holds', async () => {
    const calls: string[] = [];

    const error = await appTokens({ appId: 9, privateKeyPath: await keyFile() }, ['owner/demo'], {
      api: fakeApi(calls, () => NOW, true),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppCredentialError);
    expect((error as Error).message).toMatch(/401/);
    expect((error as Error).message).not.toContain('PRIVATE KEY');
  });
});

describe('githubRepoOf', () => {
  it('reads the repository of a GitHub URL, over SSH or HTTPS', () => {
    expect(githubRepoOf('git@github.com:owner/demo.git')).toBe('owner/demo');
    expect(githubRepoOf('ssh://git@github.com/owner/demo')).toBe('owner/demo');
    expect(githubRepoOf('https://github.com/owner/demo.git')).toBe('owner/demo');
    expect(githubRepoOf('https://github.com/owner/demo')).toBe('owner/demo');
  });

  it('gives null for any other place', () => {
    expect(githubRepoOf('/srv/git/demo.git')).toBeNull();
    expect(githubRepoOf('git@gitlab.com:owner/demo.git')).toBeNull();
    expect(githubRepoOf('https://github.com/owner/demo/extra')).toBeNull();
    expect(githubRepoOf('https://github.com.evil.example/owner/demo')).toBeNull();
  });
});

describe('appPush', () => {
  it("pushes to the repository on GitHub over HTTPS, the token in a setting of the command's own", async () => {
    const target = await appPush({ token: async () => 'ghs_x' }, 'owner/demo')();

    expect(target.url).toBe('https://github.com/owner/demo.git');
    expect(target.config).toEqual({
      'http.https://github.com/.extraHeader': `Authorization: Basic ${Buffer.from('x-access-token:ghs_x').toString('base64')}`,
      // No credential of a person's, from a helper or a prompt, stands in for a refused token.
      'credential.helper': '',
      'core.hooksPath': '/dev/null',
    });
    expect(target.env).toEqual({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' });
  });
});

describe('appWrites (jhancarlosmj/conductor#63)', () => {
  const run = promisify(execFile);

  /** A project whose clone has `origin` as its origin, and a host folder of its own. */
  const projectWith = async (origin: string) => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-app-writes-'));
    made.push(dir);
    const clonePath = join(dir, 'clone');
    await run('git', ['init', '--quiet', clonePath]);
    await run('git', ['-C', clonePath, 'remote', 'add', 'origin', origin]);
    return {
      hostDir: join(dir, 'host'),
      config: {
        name: 'demo',
        tracker: { kind: 'github' as const, repo: 'owner/demo' },
        clonePath,
        githubApp: { appId: 9, privateKeyPath: await keyFile() },
        trustedAuthors: ['jhancarlosmj'],
        // The notified person is no author of the Conductor's comments (#64 is about them).
        notify: 'octo',
      },
    };
  };

  it("pushes to the tracker's repository, and keeps when the project's ticks started as the App", async () => {
    const calls: string[] = [];
    const { hostDir, config } = await projectWith('git@github.com:owner/demo.git');

    const app = await appWrites(config, {
      hostDir,
      api: fakeApi(calls, () => NOW),
      now: () => NOW,
    });

    expect((await app.pushTo()).url).toBe('https://github.com/owner/demo.git');
    expect(app.authors).toEqual({
      apps: ['conductor-demo[bot]'],
      people: ['jhancarlosmj'],
      since: new Date(NOW).toISOString(),
    });
    expect(await readAppRecord(hostDir, 'demo')).toEqual({
      since: new Date(NOW).toISOString(),
      apps: ['conductor-demo[bot]'],
    });
  });

  it('refuses an origin a sandbox changed to another repository, and asks no token of that one', async () => {
    const calls: string[] = [];
    // The project's clone is one whose git dir a sandbox can write.
    const { hostDir, config } = await projectWith('git@github.com:owner/wiki.git');

    const error = await appWrites(config, {
      hostDir,
      api: fakeApi(calls, () => NOW),
      now: () => NOW,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppCredentialError);
    expect((error as Error).message).toContain('owner/demo');
    expect(calls.filter((call) => call.includes('owner/wiki'))).toEqual([]);
    // Every token it got is given back.
    expect(calls.filter((call) => call.startsWith('DELETE'))).toHaveLength(1);
  });
});
