// `main` of the tick returns its exit code and never exits the process
// itself: only src/cli.ts does (jhancarlosmj/conductor#68).
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testApp, testProjectJson } from '../test/project-config.ts';
import { INVALID_CONFIG_EXIT, MISSING_CONFIG_FIX, type Notifier } from './broken-config.ts';
import { NO_APP_TOKEN_EXIT } from './app-writes.ts';
import { main } from './main.ts';

// GitHub refuses every token: a tick that gets this far asks it for its App's.
vi.mock('./github-app.ts', async (original) => ({
  ...(await original<typeof import('./github-app.ts')>()),
  fetchApi: () => async () => ({ status: 401, body: { message: 'Bad credentials' } }),
}));

const env = { ...process.env };
const made: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  // The tick puts bin/git first on PATH, for itself and what it runs.
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tempHome = async () => {
  const home = await mkdtemp(join(tmpdir(), 'conductor-main-'));
  made.push(home);
  return home;
};

/** What the tick writes on stdout and stderr, and what it writes through console. */
const output = () => {
  const said: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk, ...rest) => {
      said.push(String(chunk));
      const done = rest.find((arg) => typeof arg === 'function');
      if (done) (done as () => void)();
      return true;
    });
  }
  for (const method of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      said.push(`${parts.join(' ')}\n`);
    });
  }
  return said;
};

describe('the tick main (#68)', () => {
  it('returns the exit code of an invalid configuration for a dry run whose JSON is missing, and does not exit', async () => {
    const missing = join(await tempHome(), 'missing.json');
    const exit = vi.spyOn(process, 'exit');
    const said = output();

    const code = await main([missing, '--dry-run']);

    expect(code).toBe(INVALID_CONFIG_EXIT);
    expect(exit).not.toHaveBeenCalled();
    expect(said.join('')).toContain(`cannot read ${missing}`);
    expect(said.join('')).toContain(`Arreglo: ${MISSING_CONFIG_FIX}`);
  });

  it('returns 2 when called wrong, and does not exit', async () => {
    const exit = vi.spyOn(process, 'exit');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await main([])).toBe(2);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('a tick with a broken configuration (#79)', () => {
  /** A home whose project JSON has no githubApp, and a notifier that keeps what it is given. */
  const brokenProject = async () => {
    const home = await tempHome();
    const path = join(home, 'demo.json');
    await writeFile(path, testProjectJson(home, { leftOut: ['githubApp'] }));
    const sent: string[] = [];
    const notifier: Notifier = {
      notify: async (title, message) => {
        sent.push(`${title}: ${message}`);
      },
    };
    return { home, path, sent, notifier };
  };

  const LINE = (path: string, target: string) =>
    `El proyecto demo no carga su configuración: githubApp is missing: the GitHub App the Conductor writes as, { "appId", "privateKeyPath" } (ADR 0019). Arreglo: corrige ${path} y vuelve a ejecutar conductor doctor ${target}\n`;

  it('says the field and the fix in one line, with no stack trace, and exits as an invalid configuration', async () => {
    const { home, path, notifier } = await brokenProject();
    const said = output();

    const code = await main([path], { home, notifier });

    expect(code).toBe(INVALID_CONFIG_EXIT);
    expect(said).toEqual([LINE(path, path)]);
  });

  it('tells a person on the first tick and not on the next with the same broken configuration', async () => {
    const { home, path, sent, notifier } = await brokenProject();
    output();

    await main([path], { home, notifier });
    await main([path], { home, notifier });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^Conductor: demo: El proyecto demo .*githubApp is missing/);
  });

  it('in a dry run, says the same line and exits the same, but tells no one and writes nothing', async () => {
    const { home, path, sent, notifier } = await brokenProject();
    const said = output();

    const code = await main([path, '--dry-run'], { home, notifier });

    expect(code).toBe(INVALID_CONFIG_EXIT);
    expect(said).toEqual([LINE(path, path)]);
    expect(sent).toEqual([]);
    expect(await readdir(home)).toEqual(['demo.json']);
  });
});

describe('a tick with no token of its App (jhancarlosmj/conductor#63)', () => {
  /** A project in a home of its own, with a `gh` first on PATH that notes every call. */
  const project = async () => {
    const root = await mkdtemp(join(tmpdir(), 'conductor-main-app-'));
    made.push(root);
    const home = join(root, 'home');
    const clonePath = join(root, 'clone');
    const bin = join(root, 'bin');
    await mkdir(join(clonePath, '.git'), { recursive: true });
    await mkdir(join(home, '.conductor'), { recursive: true });
    await mkdir(bin);
    const calls = join(root, 'gh-calls');
    await writeFile(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> '${calls}'\n`);
    await chmod(join(bin, 'gh'), 0o755);
    const config = join(root, 'demo.json');
    await writeFile(
      config,
      JSON.stringify({
        name: 'demo',
        tracker: { kind: 'github', repo: 'owner/demo' },
        clonePath,
        baseBranch: 'main',
        branchPrefix: 'agent/',
        pinnedIssue: 1,
        trustedAuthors: ['octo'],
        ...testApp(home),
        agent: { model: 'claude-test' },
      }),
    );
    process.env['HOME'] = home;
    process.env['PATH'] = [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':');
    const keyPath = testApp(home).githubApp.privateKeyPath;
    return { config, clonePath, calls, keyPath, home };
  };

  /** What the tick printed, by console.log, as lines. */
  const printed = () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(...args.map(String).join(' ').split('\n'));
    });
    return lines;
  };

  it('does not tick without the key, and its summary says why', async () => {
    const { config, clonePath, calls, keyPath, home } = await project();
    const lines = printed();

    const code = await main([config], { home, notifier: { notify: async () => {} } });

    expect(code).toBe(NO_APP_TOKEN_EXIT);
    expect(lines[0]).toMatch(/^--- Tick ended: /);
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(/^demo: not ticked, as the GitHub App has no token: .*/),
    ]);
    expect(lines[1]).toContain(keyPath);
    // Nothing ran: no gh, no sweep, no lock, nothing written in the clone.
    expect(await readFile(calls, 'utf8').catch(() => '')).toBe('');
    expect(await readdir(clonePath)).toEqual(['.git']);
  });

  it('does not tick when GitHub refuses the token, and its summary says why', async () => {
    const { config, clonePath, calls, keyPath, home } = await project();
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs1', format: 'pem' })
      .toString();
    await writeFile(keyPath, pem, { mode: 0o600 });
    const lines = printed();

    const code = await main([config], { home, notifier: { notify: async () => {} } });

    expect(code).toBe(NO_APP_TOKEN_EXIT);
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(
        /^demo: not ticked, as the GitHub App has no token: .*401: Bad credentials/,
      ),
    ]);
    expect(await readFile(calls, 'utf8').catch(() => '')).toBe('');
    expect(await readdir(clonePath)).toEqual(['.git']);
  });
});
