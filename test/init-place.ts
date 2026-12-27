// A place for `conductor init` (jhancarlosmj/conductor#50) to run as a person
// runs it, with stand-ins for `gh`, `claude` and `launchctl` first on PATH and
// a home of its own: no test reaches GitHub, asks Claude for a token, or
// writes the host's ~/Library/LaunchAgents, and its GitHub is a bare repository
// of the test, where a branch init pushes lands. Its last step is the doctor
// (jhancarlosmj/conductor#49), which reads the same stand-ins. The checkout's
// init runs here, and the installed package's (#68). The GitHub App's key is
// one the place makes, and the API the doctor tries it on is a stand-in
// served on 127.0.0.1 (#62).
import { spawn } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ENV, GitFixture } from './git-fixture.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// As long as a real one, 108 characters, so a terminal of 80 columns cuts it.
export const TOKEN = `sk-ant-oat01-${'Zq7Xw9Tk'.repeat(11)}_aBcDeF-1234567`;
export const LOGIN = 'octo';
/** The GitHub App of the place, as the wizard leaves it: its id, and its key in the home's .conductor/. */
export const APP_ID = 31337;
const APP_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();

/** A policy on the base of a project set up before: init and the doctor find it there. */
export const BASE_POLICY = {
  '.conductor/policy.json': `${JSON.stringify({
    protectedPaths: ['.conductor/**'],
    verdictReviewer: { prompt: '.claude/reviewers/release-reviewer.md', model: 'claude-test' },
  })}\n`,
  '.claude/reviewers/release-reviewer.md': 'Review the change.\n',
};

/**
 * `gh` as init uses it, over a state file: the repository, its labels, issues
 * and pull requests. A file of the repository it reads from origin, the bare
 * repository of the test, as GitHub's contents API reads its own, and a pull
 * request it opens only from a branch origin holds.
 */
const FAKE_GH = `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
// Found beside its own folder, not in a variable: the doctor's dry run runs it with the
// launchd job's variables alone, as launchd would.
const root = require('node:path').join(__dirname, '..');
fs.appendFileSync(require('node:path').join(root, 'gh-calls'), JSON.stringify(args) + '\\n');
const statePath = require('node:path').join(root, 'gh-state.json');
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
state.pulls ??= [];
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const verb = args.slice(0, 2).join(' ');
const fail = (message) => { process.stderr.write(message + '\\n'); process.exit(1); };
if (process.env.FAKE_GH_FAIL === verb) fail('HTTP 502: Bad Gateway');
const value = (flag) => args[args.indexOf(flag) + 1];
const git = (...command) => spawnSync('/usr/bin/git', ['--git-dir', state.url, ...command],
  { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
if (verb === 'repo view') {
  process.stdout.write(JSON.stringify({
    name: state.name, url: state.url, sshUrl: process.env.FAKE_GH_SSH_URL ?? state.url,
    defaultBranchRef: { name: state.defaultBranch },
  }));
} else if (verb === 'config get') {
  process.stdout.write(process.env.FAKE_GH_SSH_URL ? 'ssh\\n' : 'https\\n');
} else if (verb === 'api meta') {
  process.stdout.write(JSON.stringify({ ssh_keys: ['ssh-ed25519 AAAAdemoKey', 'ssh-rsa AAAAotherKey='] }));
} else if (verb === 'api user') {
  process.stdout.write(state.login + '\\n');
} else if (args[0] === 'api' && args[1].startsWith('repos/' + state.repo + '/contents/')) {
  const [path, query] = args[1].slice(('repos/' + state.repo + '/contents/').length).split('?');
  const ref = decodeURIComponent(new URLSearchParams(query).get('ref'));
  if (!args.includes('Accept: application/vnd.github.raw+json')) fail('the stand-in answers only raw');
  const shown = git('show', ref + ':' + decodeURIComponent(path));
  if (shown.status !== 0) fail('gh: Not Found (HTTP 404)');
  process.stdout.write(shown.stdout);
} else if (args[0] === 'api' && args[1].startsWith('repos/' + state.repo + '/branches/')) {
  const branch = decodeURIComponent(args[1].slice(('repos/' + state.repo + '/branches/').length));
  if (git('rev-parse', '--verify', '--quiet', 'refs/heads/' + branch).status !== 0) fail('gh: Branch not found (HTTP 404)');
  process.stdout.write(JSON.stringify({ name: branch }));
} else if (args[0] === 'api' && args[1].startsWith('repos/' + state.repo + '/issues/') && args[1].endsWith('/comments?per_page=100')) {
  // An issue's comments, as the tracker of the doctor's dry run reads them by REST: none.
  const number = Number(args[1].split('/')[4]);
  if (!state.issues.some((i) => i.number === number)) fail('gh: Not Found (HTTP 404)');
  process.stdout.write('[[]]');
} else if (verb === 'pr list') {
  const head = value('--head');
  process.stdout.write(JSON.stringify(state.pulls
    .filter((p) => p.headRefName === head && p.state === 'OPEN')
    .map(({ number, url }) => ({ number, url }))));
} else if (verb === 'pr create') {
  const head = value('--head');
  if (git('rev-parse', '--verify', '--quiet', 'refs/heads/' + head).status !== 0) {
    fail('pull request create failed: GraphQL: Head sha can\\'t be blank (createPullRequest)');
  }
  const number = state.issues.length + state.pulls.length + 1;
  const url = 'https://github.com/' + state.repo + '/pull/' + number;
  state.pulls.push({ number, url, headRefName: head, baseRefName: value('--base'),
    title: value('--title'), body: fs.readFileSync(0, 'utf8'), state: 'OPEN' });
  save();
  process.stdout.write(url + '\\n');
} else if (verb === 'label list') {
  process.stdout.write(JSON.stringify(state.labels.map(({ name }) => ({ name }))));
} else if (verb === 'label create') {
  if (state.labels.some((l) => l.name === args[2])) fail('label with name "' + args[2] + '" already exists');
  state.labels.push({ name: args[2], color: value('--color'), description: value('--description') });
  save();
} else if (verb === 'issue list') {
  // As init asks it, and as the tracker of the doctor's dry run asks it.
  process.stdout.write(JSON.stringify(state.issues.filter((i) => i.state === 'OPEN')
    .map(({ number, title, isPinned, state }) => ({
      number, title, isPinned, state, url: 'https://github.com/' + statePath + '/issues/' + number,
      labels: [], blockedBy: { nodes: [], totalCount: 0 },
    }))));
} else if (verb === 'issue view') {
  const issue = state.issues.find((i) => i.number === Number(args[2]));
  if (!issue) fail('Could not resolve to an issue with the number of ' + args[2]);
  process.stdout.write(JSON.stringify({
    number: issue.number, title: issue.title, state: issue.state, url: '', labels: [],
    blockedBy: { nodes: [], totalCount: 0 }, body: issue.body ?? '',
  }));
} else if (verb === 'issue create') {
  const number = state.issues.length + state.pulls.length + 1;
  const body = args.includes('--body-file') ? fs.readFileSync(0, 'utf8') : value('--body');
  state.issues.push({ number, title: value('--title'), body, state: 'OPEN', isPinned: false });
  save();
  process.stdout.write('https://github.com/' + state.repo + '/issues/' + number + '\\n');
} else if (verb === 'issue pin') {
  state.issues.find((i) => i.number === Number(args[2])).isPinned = true;
  save();
} else {
  fail('the stand-in does not know gh ' + args.join(' '));
}
`;

/**
 * `claude setup-token` on the person's terminal: it prints the token cut at 80
 * columns, as the real one does, to its standard output, or to the file
 * FAKE_CLAUDE_TERMINAL names, which stands for a terminal no test reads.
 */
const FAKE_CLAUDE = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_CLAUDE_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] !== 'setup-token') process.exit(64);
const terminal = process.env.FAKE_CLAUDE_TERMINAL;
const show = (text) => terminal ? fs.appendFileSync(terminal, text) : process.stdout.write(text);
const token = process.env.FAKE_TOKEN;
show('Your OAuth token (valid for 1 year):\\n\\n' + token.slice(0, 80) + '\\n' + token.slice(80));
show('\\n\\nStore this token securely.\\n');
if (process.env.FAKE_CLAUDE_FAIL) process.exit(1);
`;

/**
 * The installed \`conductor\` (ADR 0021), which the launchd job names: its
 * tick is this checkout's, so the doctor's dry run runs the real one.
 */
export const FAKE_CONDUCTOR = `
const [command, ...args] = process.argv.slice(2);
if (command !== 'tick') process.exit(64);
const run = require('node:child_process').spawnSync(
  process.execPath, [${JSON.stringify(join(ROOT, 'src/cli.ts'))}, 'tick', ...args], { stdio: 'inherit' });
process.exit(run.status ?? 1);
`;

/** launchctl with no job loaded: the doctor's `print` finds none, as on a new project. */
const FAKE_LAUNCHCTL = `
require('node:fs').appendFileSync(process.env.FAKE_LAUNCHCTL_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(process.argv[2] === 'print' ? 113 : 64);
`;

export interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `cli`, a module of the conductor, with `args` as a person does, `input` on its standard input. */
export const runCli = (
  cli: string,
  args: readonly string[],
  { cwd, env, input = '' }: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): Promise<Run> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });

export interface Place {
  readonly root: string;
  readonly home: string;
  readonly projects: string;
  readonly agents: string;
  readonly fixture: GitFixture;
  readonly env: NodeJS.ProcessEnv;
  /** Where the place keeps the App's key: the home's .conductor/github-app-owner.pem, the wizard's for owner/. */
  readonly keyPath: string;
  run(
    args: readonly string[],
    answers?: string,
    env?: NodeJS.ProcessEnv,
    where?: {
      readonly cwd?: string;
      readonly projectsDir?: string;
      /** Whether init gets the App's id, its key and the notified person as flags; true unless a test asks for the questions. */
      readonly appFlags?: boolean;
    },
  ): Promise<Run>;
  ghCalls(): Promise<string[][]>;
  claudeCalls(): Promise<string[][]>;
  ghState(): Promise<{
    labels: { name: string; color: string; description: string }[];
    issues: { number: number; title: string; isPinned: boolean }[];
    pulls: {
      number: number;
      url: string;
      headRefName: string;
      baseRefName: string;
      title: string;
      body: string;
      state: string;
    }[];
  }>;
}

export const script = async (dir: string, name: string, body: string) => {
  await writeFile(join(dir, name), `#!${process.execPath}\n${body}`);
  await chmod(join(dir, name), 0o755);
};

export const lines = async (path: string): Promise<string[][]> =>
  existsSync(path)
    ? (await readFile(path, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    : [];

export interface PlaceOptions {
  /** The module of the conductor init runs as: this checkout's src/cli.ts unless a test names another. */
  readonly cli?: string;
  /** The folder init runs in: this checkout unless a test names another. */
  readonly cwd?: string;
  /** The conductor on PATH: a link to this file, instead of a stand-in that ticks with this checkout. */
  readonly conductor?: string;
  /** Whether the base holds a policy, BASE_POLICY, as a project set up before does; true unless a test says no (#70). */
  readonly policy?: boolean;
  /** The files the base holds beside README.md, in place of BASE_POLICY, such as another policy (#75). */
  readonly base?: Readonly<Record<string, string>>;
}

const made: string[] = [];
const servers: Server[] = [];

/**
 * GitHub's REST API as the App sees it: a token signed with APP_KEY for
 * APP_ID, the App installed on owner/demo with the permissions of ADR 0019.
 */
const fakeAppApi = async (): Promise<string> => {
  const key = createPublicKey(APP_KEY);
  const signed = (header: string | undefined) => {
    const [head = '', payload = '', signature = ''] = (header ?? '')
      .replace(/^Bearer /, '')
      .split('.');
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss?: string };
      return (
        claims.iss === String(APP_ID) &&
        verify(
          'sha256',
          Buffer.from(`${head}.${payload}`),
          key,
          Buffer.from(signature, 'base64url'),
        )
      );
    } catch {
      return false;
    }
  };
  const permissions = {
    issues: 'write',
    pull_requests: 'write',
    contents: 'write',
    metadata: 'read',
    checks: 'read',
    statuses: 'read',
    actions: 'read',
  };
  const server = createServer((request, response) => {
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(body === null ? '' : JSON.stringify(body));
    };
    const route = `${request.method} ${request.url}`;
    if (route === 'DELETE /installation/token') return answer(204, null);
    if (!signed(request.headers.authorization)) return answer(401, { message: 'Bad credentials' });
    if (route === 'GET /app') {
      return answer(200, {
        slug: 'conductor-demo',
        owner: { login: 'owner', type: 'Organization' },
      });
    }
    if (route === 'GET /repos/owner/demo/installation') return answer(200, { id: 5, permissions });
    if (route === 'POST /app/installations/5/access_tokens') {
      return answer(201, {
        token: 'ghs_placeToken',
        expires_at: '2026-12-24T13:00:00Z',
        permissions,
      });
    }
    return answer(404, { message: 'Not Found' });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** Remove `dir` with the places, once the test ends. */
export const removeLater = (dir: string): void => {
  made.push(dir);
};

/** Remove every folder a place made; for each test file's afterEach. */
export const removePlaces = async (): Promise<void> => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
};

/** A new repository on the stand-in GitHub, owner/demo, whose origin is a local bare repo. */
export const place = async (options: PlaceOptions = {}): Promise<Place> => {
  const cli = options.cli ?? join(ROOT, 'src/cli.ts');
  const root = await mkdtemp(join(tmpdir(), 'conductor-init-'));
  const fixture = await GitFixture.create(
    {
      'README.md': '# demo\n',
      ...(options.base ?? (options.policy === false ? {} : BASE_POLICY)),
    },
    'main',
  );
  made.push(root, dirname(fixture.origin));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const projects = join(root, 'projects');
  const agents = join(root, 'LaunchAgents');
  await Promise.all([bin, home, projects].map((dir) => mkdir(dir, { recursive: true })));
  await script(bin, 'gh', FAKE_GH);
  await script(bin, 'claude', FAKE_CLAUDE);
  await script(bin, 'launchctl', FAKE_LAUNCHCTL);
  if (options.conductor) await symlink(options.conductor, join(bin, 'conductor'));
  else await script(bin, 'conductor', FAKE_CONDUCTOR);
  const keyPath = join(home, '.conductor', 'github-app-owner.pem');
  await mkdir(dirname(keyPath), { recursive: true });
  await writeFile(keyPath, APP_KEY, { mode: 0o600 });
  const api = await fakeAppApi();
  const state = join(root, 'gh-state.json');
  await writeFile(
    state,
    JSON.stringify({
      repo: 'owner/demo',
      name: 'demo',
      url: fixture.origin,
      defaultBranch: 'main',
      login: LOGIN,
      labels: [{ name: 'bug', color: 'd73a4a', description: '' }],
      issues: [],
      pulls: [],
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ...ENV,
    HOME: home,
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    FAKE_GH_STATE: state,
    FAKE_CLAUDE_CALLS: join(root, 'claude-calls'),
    FAKE_LAUNCHCTL_CALLS: join(root, 'launchctl-calls'),
    FAKE_TOKEN: TOKEN,
    // GitHub's API, for init's process and the doctor's, is the stand-in.
    FAKE_GITHUB_API: api,
    NODE_OPTIONS: `--import ${pathToFileURL(join(ROOT, 'test', 'github-api-stand-in.ts')).href}`,
  };
  return {
    root,
    home,
    projects,
    agents,
    fixture,
    env,
    keyPath,
    run: (args, answers = '', extra = {}, where = {}) =>
      runCli(
        cli,
        [
          'init',
          ...args,
          ...(where.appFlags === false
            ? []
            : ['--app-id', String(APP_ID), '--private-key', keyPath, '--notify', LOGIN]),
          '--projects-dir',
          where.projectsDir ?? projects,
          '--launch-agents',
          agents,
        ],
        { cwd: where.cwd ?? options.cwd ?? ROOT, env: { ...env, ...extra }, input: answers },
      ),
    ghCalls: () => lines(join(root, 'gh-calls')),
    claudeCalls: () => lines(join(root, 'claude-calls')),
    ghState: async () => JSON.parse(await readFile(state, 'utf8')),
  };
};
