import { mkdtemp, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { testApp } from '../test/project-config.ts';
import { hostFolder, projectsFolder } from './host-files.ts';
import {
  compareWalkBlock,
  ConfigError,
  loadConfig,
  parseConfig,
  projectConfigPath,
  SCREEN_WALK_PLACEHOLDERS,
  type ScreenWalkConfig,
} from './config.ts';

const valid = {
  name: 'demo',
  tracker: { kind: 'github', repo: 'owner/demo' },
  clonePath: '/clones/demo',
  baseBranch: 'develop',
  branchPrefix: 'agent/',
  trustedAuthors: ['jhancarlosmj'],
  pinnedIssue: 1,
  agent: { model: 'claude-opus-5-5', effort: 'high' },
  ...testApp(),
};

describe('parseConfig', () => {
  it.each([
    [
      'githubApp',
      'githubApp is missing: the GitHub App the Conductor writes as, { "appId", "privateKeyPath" } (ADR 0019)',
    ],
    [
      'notify',
      'notify is missing: the GitHub login the Conductor mentions when it needs a person (ADR 0019)',
    ],
  ])('refuses a configuration with no %s, and says what is missing (#62)', (key, message) => {
    const rest: Record<string, unknown> = { ...valid };
    delete rest[key];
    expect(() => parseConfig(rest)).toThrow(message);
  });

  it.each([
    [
      { appId: '123', privateKeyPath: '/k.pem' },
      "githubApp.appId must be the App's id, a whole number",
    ],
    [
      { appId: 0, privateKeyPath: '/k.pem' },
      "githubApp.appId must be the App's id, a whole number",
    ],
    [{ appId: 1 }, 'githubApp.privateKeyPath must be a non-empty string'],
    [{ appId: 1, privateKeyPath: 'k.pem' }, 'githubApp.privateKeyPath must be an absolute path'],
    ['app', 'githubApp must be an object'],
  ])('refuses the GitHub App %j (#62)', (githubApp, message) => {
    expect(() => parseConfig({ ...valid, githubApp })).toThrow(message);
  });

  it.each([
    ['a folder of its own', '/keys/github-app.pem'],
    ['the home itself', join(homedir(), 'github-app.pem')],
    ['the folder itself', join(homedir(), '.conductor')],
    ['a path that climbs out of it', join(homedir(), '.conductor', '..', 'github-app.pem')],
  ])('refuses a key in %s, outside ~/.conductor/ (#62, ADR 0019)', (_, privateKeyPath) => {
    expect(() => parseConfig({ ...valid, githubApp: { appId: 1, privateKeyPath } })).toThrow(
      'githubApp.privateKeyPath must be a file under ~/.conductor/ (ADR 0019)',
    );
  });

  it("reads ~/.conductor/ of the home it is given, as a tick's or a test's", () => {
    const privateKeyPath = '/somewhere/home/.conductor/keys/app.pem';
    expect(
      parseConfig({ ...valid, githubApp: { appId: 1, privateKeyPath } }, '/somewhere/home')
        .githubApp,
    ).toEqual({ appId: 1, privateKeyPath });
    expect(() => parseConfig({ ...valid, githubApp: { appId: 1, privateKeyPath } })).toThrow(
      '~/.conductor/',
    );
  });

  it.each(['', '@octo', 'conductor[bot]', 'two words', '-octo'])(
    'refuses %j as the notified person (#62)',
    (notify) => {
      expect(() => parseConfig({ ...valid, notify })).toThrow('notify must be a GitHub login');
    },
  );

  it('reads a valid configuration and defaults the ready label and the policy path', () => {
    expect(parseConfig(valid)).toEqual({
      ...valid,
      readyLabel: 'ready-for-agent',
      policyPath: '.conductor/policy.json',
    });
  });

  it('reads how many tickets may run at once, and leaves it out when the project gives none', () => {
    expect(parseConfig({ ...valid, maxParallelTickets: 2 }).maxParallelTickets).toBe(2);
    expect(parseConfig(valid)).not.toHaveProperty('maxParallelTickets');
  });

  it('reads what names the branches, and leaves it out when the project does', () => {
    expect(parseConfig({ ...valid, branchName: 'title' }).branchName).toBe('title');
    expect(parseConfig({ ...valid, branchName: 'number' }).branchName).toBe('number');
    expect(parseConfig(valid)).not.toHaveProperty('branchName');
  });

  it.each(['slug', '', null, 1])('refuses %j as what names the branches', (branchName) => {
    expect(() => parseConfig({ ...valid, branchName })).toThrow(
      'branchName must be "number" or "title"',
    );
  });

  it.each([0, -1, 1.5, '2'])('refuses %j tickets at once', (maxParallelTickets) => {
    expect(() => parseConfig({ ...valid, maxParallelTickets })).toThrow(
      'maxParallelTickets must be a whole number of at least 1',
    );
  });

  it('reads a budget of Actions minutes and its reserve, and leaves it out when the project gives none (jhancarlosmj/conductor#47)', () => {
    expect(
      parseConfig({ ...valid, actionsMinutes: { budget: 2000, reserve: 100 } }).actionsMinutes,
    ).toEqual({ budget: 2000, reserve: 100 });
    expect(parseConfig({ ...valid, actionsMinutes: { budget: 2000 } }).actionsMinutes).toEqual({
      budget: 2000,
      reserve: 0,
    });
    expect(parseConfig(valid)).not.toHaveProperty('actionsMinutes');
  });

  it.each([
    [{ budget: 0, reserve: 0 }, 'actionsMinutes.budget must be a whole number of at least 1'],
    [{ budget: 1.5 }, 'actionsMinutes.budget must be a whole number of at least 1'],
    [{ reserve: 10 }, 'actionsMinutes.budget must be a whole number of at least 1'],
    [{ budget: 2000, reserve: -1 }, 'actionsMinutes.reserve must be a whole number of at least 0'],
    [{ budget: 2000, reserve: 2001 }, 'actionsMinutes.reserve must not be more than the budget'],
    [2000, 'actionsMinutes must be an object'],
  ])('refuses the Actions minutes %j', (actionsMinutes, message) => {
    expect(() => parseConfig({ ...valid, actionsMinutes })).toThrow(message);
  });

  it('reads the command that writes the git hooks, and leaves it out when the project gives none', () => {
    const gitHooksInstall = ['node', 'tooling/git-hooks/install.ts'];
    expect(parseConfig({ ...valid, gitHooksInstall }).gitHooksInstall).toEqual(gitHooksInstall);
    expect(parseConfig(valid)).not.toHaveProperty('gitHooksInstall');
  });

  it.each([[[]], ['node install.ts'], [['node', '']]])(
    'refuses %j as the command that writes the git hooks',
    (gitHooksInstall) => {
      expect(() => parseConfig({ ...valid, gitHooksInstall })).toThrow(
        'gitHooksInstall must be a command',
      );
    },
  );

  it('reads the ignored files and the folder they come from, and leaves both out when the project gives none', () => {
    const ignored = {
      ignoredFiles: ['prototype', 'docs/private'],
      ignoredFilesFrom: '/work/webapp',
    };
    expect(parseConfig({ ...valid, ...ignored })).toMatchObject(ignored);
    expect(parseConfig(valid)).not.toHaveProperty('ignoredFiles');
    expect(parseConfig(valid)).not.toHaveProperty('ignoredFilesFrom');
  });

  it.each([
    ['an absolute path', { ignoredFiles: ['/etc/passwd'] }, 'a path inside the repository'],
    [
      'a path that leaves the repository',
      { ignoredFiles: ['../secret'] },
      'a path inside the repository',
    ],
    ['a path with a . inside', { ignoredFiles: ['./prototype'] }, 'a path inside the repository'],
    ['a path ending in a slash', { ignoredFiles: ['prototype/'] }, 'a path inside the repository'],
    ['an empty list', { ignoredFiles: [] }, 'a non-empty list'],
    [
      'a path inside another',
      { ignoredFiles: ['prototype', 'prototype/screens'] },
      'inside another',
    ],
    ['a path given twice', { ignoredFiles: ['prototype', 'prototype'] }, 'inside another'],
    ['the git dir', { ignoredFiles: ['.git'] }, 'a path inside the repository'],
  ])('refuses ignored files with %s', (_, change, message) => {
    expect(() => parseConfig({ ...valid, ignoredFilesFrom: '/work/webapp', ...change })).toThrow(
      new RegExp(`ignoredFiles.*${message}`),
    );
  });

  it("reads the project's toolchains, and leaves them out when it gives none (jhancarlosmj/conductor#82)", () => {
    const toolchains = [
      { folder: '/opt/homebrew/share/flutter', path: ['bin'] },
      { folder: '/opt/tools/other', path: ['bin', 'libexec/bin'] },
    ];
    expect(parseConfig({ ...valid, toolchains }).toolchains).toEqual(toolchains);
    expect(parseConfig(valid)).not.toHaveProperty('toolchains');
  });

  it.each([
    ['no list', { folder: '/opt/flutter', path: ['bin'] }, 'toolchains must be a non-empty list'],
    ['an empty list', [], 'toolchains must be a non-empty list'],
    ['an entry that is no object', ['/opt/flutter'], 'toolchains\\[0\\] must be an object'],
    ['no folder', [{ path: ['bin'] }], 'toolchains\\[0\\]\\.folder must be a non-empty string'],
    ['a relative folder', [{ folder: 'opt/flutter', path: ['bin'] }], 'an absolute path'],
    ['a folder with a colon', [{ folder: '/opt/a:b', path: ['bin'] }], 'may not hold a colon'],
    ["the project's clone", [{ folder: '/clones/demo', path: ['bin'] }], 'outside clonePath'],
    ['a folder inside the clone', [{ folder: '/clones/demo/sdk', path: ['bin'] }], 'outside'],
    ['a folder holding the clone', [{ folder: '/clones', path: ['bin'] }], 'outside clonePath'],
    [
      'a folder given twice',
      [
        { folder: '/opt/flutter', path: ['bin'] },
        { folder: '/opt/flutter/', path: ['bin'] },
      ],
      'given twice',
    ],
    ['no path', [{ folder: '/opt/flutter' }], 'path must be a non-empty list'],
    ['an empty path', [{ folder: '/opt/flutter', path: [] }], 'path must be a non-empty list'],
    ['a path outside the folder', [{ folder: '/opt/flutter', path: ['../bin'] }], 'path must'],
    ['an absolute path', [{ folder: '/opt/flutter', path: ['/usr/bin'] }], 'path must'],
    ['the folder itself', [{ folder: '/opt/flutter', path: ['.'] }], 'path must'],
    ['a path with a colon', [{ folder: '/opt/flutter', path: ['a:b'] }], 'path must'],
  ])('refuses toolchains with %s', (_, toolchains, message) => {
    expect(() => parseConfig({ ...valid, toolchains })).toThrow(new RegExp(message));
  });

  it('refuses ignored files without the folder they come from', () => {
    expect(() => parseConfig({ ...valid, ignoredFiles: ['prototype'] })).toThrow(
      'ignoredFiles needs ignoredFilesFrom',
    );
  });

  it.each([
    ['a relative folder', 'work/webapp', 'an absolute path'],
    ["the project's clone", '/clones/demo', 'outside clonePath'],
    ["a folder inside the project's clone", '/clones/demo/prototype', 'outside clonePath'],
  ])('refuses %s as the folder the ignored files come from', (_, ignoredFilesFrom, message) => {
    expect(() => parseConfig({ ...valid, ignoredFiles: ['prototype'], ignoredFilesFrom })).toThrow(
      new RegExp(`ignoredFilesFrom.*${message}`),
    );
  });

  it('takes the policy path the project gives', () => {
    expect(parseConfig({ ...valid, policyPath: 'ops/conductor.json' }).policyPath).toBe(
      'ops/conductor.json',
    );
  });

  it('reads the wiki and defaults its branch to main', () => {
    const wiki = { clonePath: '/clones/wiki', paths: ['demo/**'], commitScope: 'demo' };
    expect(parseConfig({ ...valid, wiki }).wiki).toEqual({ ...wiki, branch: 'main' });
    expect(parseConfig(valid).wiki).toBeUndefined();
  });

  it("takes a wiki clone whose path only starts like the project's", () => {
    const wiki = { clonePath: '/clones/demo-wiki', paths: ['demo/**'], commitScope: 'demo' };
    expect(parseConfig({ ...valid, wiki }).wiki?.clonePath).toBe('/clones/demo-wiki');
  });

  it.each([
    ['a relative clone path', { clonePath: 'wiki', paths: ['a/**'], commitScope: 'a' }],
    ['no paths', { clonePath: '/w', paths: [], commitScope: 'a' }],
    ['a path that leaves the wiki', { clonePath: '/w', paths: ['../**'], commitScope: 'a' }],
    ['a path with a leading ./', { clonePath: '/w', paths: ['./a/**'], commitScope: 'a' }],
    ['no commit scope', { clonePath: '/w', paths: ['a/**'] }],
  ])('refuses a wiki with %s', (_, wiki) => {
    expect(() => parseConfig({ ...valid, wiki })).toThrow(ConfigError);
  });

  const postgres = {
    name: 'postgres',
    image: `postgres:18.6-alpine@sha256:${'a'.repeat(64)}`,
    port: 5432,
    environment: { POSTGRES_PASSWORD: 'postgres' },
    ready: ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
    urls: { TEST_POSTGRES_URL: 'postgres://postgres:postgres@127.0.0.1:{port}/postgres' },
  };

  it('reads the services and defaults their environment to none', () => {
    expect(parseConfig({ ...valid, services: [postgres] }).services).toEqual([postgres]);
    const bare = { ...postgres, environment: undefined };
    expect(parseConfig({ ...valid, services: [bare] }).services?.[0]?.environment).toEqual({});
    expect(parseConfig(valid).services).toBeUndefined();
  });

  it.each([
    ['a name Docker cannot use', { name: 'Postgres DB' }],
    ['a name that starts with a digit', { name: '2-pg' }],
    ['an image without a digest', { image: 'postgres:18.6-alpine' }],
    ['an image with a short digest', { image: 'postgres@sha256:abc' }],
    ['a port out of range', { port: 70000 }],
    ['a fractional port', { port: 5432.5 }],
    ['an environment value that is not text', { environment: { POSTGRES_PASSWORD: 1 } }],
    ['no readiness command', { ready: [] }],
    ['no URL', { urls: {} }],
    ['a URL without its port', { urls: { TEST_POSTGRES_URL: 'postgres://127.0.0.1:5432/db' } }],
    ['a variable name that is not one', { urls: { 'test-url': 'postgres://127.0.0.1:{port}/' } }],
    ['the token as a variable', { urls: { CLAUDE_CODE_OAUTH_TOKEN: 'x://127.0.0.1:{port}' } }],
    ['the home as a variable', { urls: { HOME: 'x://127.0.0.1:{port}' } }],
    ["Node's options as a variable", { urls: { NODE_OPTIONS: 'x://127.0.0.1:{port}' } }],
    ["git's directory as a variable", { urls: { GIT_DIR: 'x://127.0.0.1:{port}' } }],
    ['a dynamic loader variable', { urls: { DYLD_INSERT_LIBRARIES: 'x://127.0.0.1:{port}' } }],
    [
      "Playwright's browsers as a variable",
      { urls: { PLAYWRIGHT_BROWSERS_PATH: 'x://127.0.0.1:{port}' } },
    ],
    ['the sandbox marker as a variable', { urls: { CONDUCTOR_SANDBOX: 'x://127.0.0.1:{port}' } }],
    ["the pnpm store's variable", { urls: { PNPM_CONFIG_STORE_DIR: 'x://127.0.0.1:{port}' } }],
    ["pnpm's lock folder variable", { urls: { XDG_RUNTIME_DIR: 'x://127.0.0.1:{port}' } }],
  ])('refuses a service with %s', (_, change) => {
    expect(() => parseConfig({ ...valid, services: [{ ...postgres, ...change }] })).toThrow(
      ConfigError,
    );
  });

  it('refuses two services with one name or one variable', () => {
    const other = { ...postgres, urls: { OTHER_URL: 'x://127.0.0.1:{port}' } };
    expect(() => parseConfig({ ...valid, services: [postgres, other] })).toThrow(/name/);
    expect(() =>
      parseConfig({ ...valid, services: [postgres, { ...postgres, name: 'replica' }] }),
    ).toThrow(/TEST_POSTGRES_URL/);
  });

  it('refuses a project name Docker cannot use in a container name', () => {
    expect(() => parseConfig({ ...valid, name: 'my project', services: [postgres] })).toThrow(
      /name/,
    );
  });

  it.each([
    ['a tracker other than GitHub', { tracker: { kind: 'jira', repo: 'owner/demo' } }],
    ['a repo that is not owner/name', { tracker: { kind: 'github', repo: 'demo' } }],
    ['a relative clone path', { clonePath: 'clones/demo' }],
    ['no trusted author', { trustedAuthors: [] }],
    ['no model', { agent: {} }],
    ['an unknown effort', { agent: { model: 'm', effort: 'huge' } }],
    ['a fractional turn limit', { agent: { model: 'm', maxTurns: 1.5 } }],
    ['an empty branch prefix', { branchPrefix: '' }],
    ['an absolute policy path', { policyPath: '/etc/policy.json' }],
    ['a policy path that leaves the repository', { policyPath: '../policy.json' }],
    // git names it without the dot, so the policy would not protect itself.
    ['a policy path with a leading ./', { policyPath: './.conductor/policy.json' }],
    ['a policy path with a . inside', { policyPath: '.conductor/./policy.json' }],
    ['no pinned issue', { pinnedIssue: undefined }],
    [
      "the project's clone as the wiki's",
      { wiki: { clonePath: '/clones/demo/', paths: ['demo/**'], commitScope: 'demo' } },
    ],
    [
      "a wiki clone inside the project's",
      { wiki: { clonePath: '/clones/demo/wiki', paths: ['demo/**'], commitScope: 'demo' } },
    ],
    ['a pinned issue that is not a number', { pinnedIssue: '1' }],
    ['a pinned issue of zero', { pinnedIssue: 0 }],
  ])('refuses %s', (_, change) => {
    expect(() => parseConfig({ ...valid, ...change })).toThrow(ConfigError);
  });
});

describe('parseConfig on the screen walk', () => {
  it('reads the example project, walk included', async () => {
    const example = await loadConfig(
      join(import.meta.dirname, '..', 'projects', 'example.json'),
      '/absolute/path/to/home',
    );

    expect(example.screenWalk?.file).toBe('tooling/walks/{ticket}.ts');
    expect(example.screenWalk?.timeoutMinutes).toBe(30);
  });

  const screenWalk = {
    file: 'tooling/walks/{ticket}.ts',
    install: ['pnpm', 'install', '--frozen-lockfile'],
    start: [
      'node',
      '{harness}/tooling/stack.ts',
      'start',
      '--checkout',
      '{checkout}',
      '--port',
      '{port}',
    ],
    walk: [
      'node',
      'tooling/walk.ts',
      '--walk',
      '{walk}',
      '--origin',
      '{origin}',
      '--out',
      '{results}',
      '--from-child',
      '{fromChild}',
      '--to-child',
      '{toChild}',
    ],
    child: ['node', 'tooling/walk-child.ts', '{walk}'],
    stop: ['node', '{harness}/tooling/stack.ts', 'stop', '--checkout', '{checkout}'],
  };

  it('reads the walk and defaults its time limit, and leaves it out when the project gives none', () => {
    expect(parseConfig({ ...valid, screenWalk }).screenWalk).toEqual({
      ...screenWalk,
      timeoutMinutes: 30,
    });
    expect(parseConfig(valid)).not.toHaveProperty('screenWalk');
  });

  it('takes no install and no stop when the project needs neither', () => {
    const { file, start, walk, child } = screenWalk;
    const bare = { file, start, walk, child };
    const read = parseConfig({ ...valid, screenWalk: { ...bare, timeoutMinutes: 5 } }).screenWalk;
    expect(read).toEqual({ ...bare, timeoutMinutes: 5 });
  });

  it("lets start, stop and walk name the stack's log, and walk still not the stack's checkout (jhancarlosmj/conductor#34)", () => {
    const withLog = {
      ...screenWalk,
      start: [...screenWalk.start, '--stack-log', '{stackLog}'],
      walk: [...screenWalk.walk, '--stack-log', '{stackLog}'],
      stop: [...screenWalk.stop, '--stack-log', '{stackLog}'],
    };

    expect(parseConfig({ ...valid, screenWalk: withLog }).screenWalk).toEqual({
      ...withLog,
      timeoutMinutes: 30,
    });
    expect(SCREEN_WALK_PLACEHOLDERS.walk).toContain('stackLog');
    expect(SCREEN_WALK_PLACEHOLDERS.walk).not.toContain('checkout');
  });

  it.each([
    [{ file: '/abs/{ticket}.ts' }, 'screenWalk.file must be a path inside the repository'],
    [{ file: 'walks/x.ts' }, 'screenWalk.file must name the ticket with {ticket}'],
    [{ file: 'walks/{sha}.ts' }, 'screenWalk.file may not use {sha}'],
    [{ start: [] }, 'screenWalk.start must be a command'],
    [{ walk: 'node walk.ts' }, 'screenWalk.walk must be a command'],
    [{ child: undefined }, 'screenWalk.child must be a command'],
    [{ child: ['node', '{results}/x.ts'] }, 'screenWalk.child may not use {results}'],
    [{ start: ['run', '{results}'] }, 'screenWalk.start may not use {results}'],
    [{ walk: ['run', '{checkout}'] }, 'screenWalk.walk may not use {checkout}'],
    [{ install: ['pnpm', '{nope}'] }, 'screenWalk.install may not use {nope}'],
    // The stack's log is the stack's to write and the harness's to read (jhancarlosmj/conductor#34).
    [{ install: ['pnpm', '{stackLog}'] }, 'screenWalk.install may not use {stackLog}'],
    [{ child: ['node', '{stackLog}'] }, 'screenWalk.child may not use {stackLog}'],
    [{ timeoutMinutes: 0 }, 'screenWalk.timeoutMinutes must be a whole number of at least 1'],
  ])('refuses %j', (change, message) => {
    expect(() => parseConfig({ ...valid, screenWalk: { ...screenWalk, ...change } })).toThrow(
      message,
    );
  });
});

describe('parseConfig on the agent settings', () => {
  it.each([
    ['no model', { agent: {} }, 'agent.model must be a non-empty string'],
    ['an empty model', { agent: { model: ' ' } }, 'agent.model must be a non-empty string'],
    [
      'an unknown effort',
      { agent: { model: 'm', effort: 'huge' } },
      'agent.effort must be one of low, medium, high, xhigh, max',
    ],
    [
      'a fractional turn limit',
      { agent: { model: 'm', maxTurns: 1.5 } },
      'agent.maxTurns must be a positive integer',
    ],
    ['an agent that is not an object', { agent: 'm' }, 'agent must be an object'],
  ])('names the problem with %s', (_, change, message) => {
    expect(() => parseConfig({ ...valid, ...change })).toThrow(new ConfigError(message));
  });
});

describe('parseConfig on the triage settings (jhancarlosmj/conductor#57)', () => {
  it('reads them when given, and leaves them out otherwise', () => {
    expect(
      parseConfig({ ...valid, triage: { model: 'triage-model', maxTurns: 3 } }).triage,
    ).toEqual({ model: 'triage-model', maxTurns: 3 });
    expect(parseConfig(valid)).not.toHaveProperty('triage');
  });

  it.each([
    ['no model', { triage: {} }, 'triage.model must be a non-empty string'],
    ['a triage that is not an object', { triage: 'm' }, 'triage must be an object'],
  ])('names the problem with %s', (_, change, message) => {
    expect(() => parseConfig({ ...valid, ...change })).toThrow(new ConfigError(message));
  });
});

describe('loadConfig', () => {
  it('reads the file at the path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-config-'));
    const path = join(dir, 'demo.json');
    await writeFile(path, JSON.stringify(valid));
    expect((await loadConfig(path)).tracker.repo).toBe('owner/demo');
  });

  it('names the file when it is not JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-config-'));
    const path = join(dir, 'broken.json');
    await writeFile(path, '{');
    await expect(loadConfig(path)).rejects.toThrow(path);
  });
});

describe("compareWalkBlock: the repository's copy of the walk's block (jhancarlosmj/conductor#41)", () => {
  const host = parseConfig({
    ...valid,
    screenWalk: {
      file: 'tooling/walks/{ticket}.ts',
      start: ['node', '{harness}/stack.ts', 'start', '--checkout', '{checkout}'],
      walk: ['node', 'walk.ts', '--walk', '{walk}', '--stack-log', '{stackLog}'],
      child: ['node', 'walk-child.ts', '{walk}'],
    },
  }).screenWalk as ScreenWalkConfig;
  const { timeoutMinutes, ...written } = host;
  const copy = (change: Record<string, unknown> = {}) =>
    JSON.stringify({ screenWalk: { ...written, ...change } });

  it("finds nothing in a copy equal to the host's block, its default time limit left out", () => {
    expect(timeoutMinutes).toBe(30);
    expect(compareWalkBlock(host, copy())).toBeUndefined();
  });

  it('names each command that differs, with its words on each side and those only one has', () => {
    const walk = ['node', 'walk.ts', '--walk', '{walk}', '--ticket', '{ticket}'];
    expect(compareWalkBlock(host, copy({ walk, install: ['pnpm', 'install'] }))).toEqual({
      kind: 'different',
      differences: [
        {
          key: 'install',
          repository: ['pnpm', 'install'],
          onlyHost: [],
          onlyRepository: ['pnpm', 'install'],
        },
        {
          key: 'walk',
          host: host.walk,
          repository: walk,
          onlyHost: ['--stack-log', '{stackLog}'],
          onlyRepository: ['--ticket', '{ticket}'],
        },
      ],
    });
  });

  it('refuses a copy as the configuration does, naming the command and the placeholder', () => {
    const walk = [...host.walk, '--checkout', '{checkout}'];
    expect(compareWalkBlock(host, copy({ walk }))).toEqual({
      kind: 'invalid',
      problem: 'screenWalk.walk may not use {checkout}',
    });
  });

  it.each([
    ['{', /^the file is not JSON: /],
    ['{"walk": []}', /^screenWalk must be an object$/],
    ['[]', /^the file must be a JSON object$/],
  ])('refuses %s as a block', (text, problem) => {
    const found = compareWalkBlock(host, text);
    expect(found?.kind).toBe('invalid');
    expect(found?.kind === 'invalid' ? found.problem : '').toMatch(problem);
  });
});

describe('projectConfigPath (jhancarlosmj/conductor#69)', () => {
  it('finds a project by name in ~/.conductor/projects/, outside any checkout', () => {
    expect(projectsFolder(hostFolder('/Users/ana'))).toBe('/Users/ana/.conductor/projects');
    expect(projectConfigPath('demo', '/Users/ana/.conductor/projects', '/anywhere')).toBe(
      '/Users/ana/.conductor/projects/demo.json',
    );
  });

  it('takes an explicit path as it is, a relative one read from the base', () => {
    expect(projectConfigPath('/elsewhere/demo.json', '/projects', '/base')).toBe(
      '/elsewhere/demo.json',
    );
    expect(projectConfigPath('projects/demo.json', '/projects', '/base')).toBe(
      '/base/projects/demo.json',
    );
    expect(projectConfigPath('demo.json', '/projects', '/base')).toBe('/base/demo.json');
  });
});
