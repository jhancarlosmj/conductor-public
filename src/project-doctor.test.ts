// `conductor doctor <name>` (jhancarlosmj/conductor#49): each check, in green
// and in red, with the command that fixes it. GitHub, Docker, launchd and
// the dry run are stand-ins; the files are real, in a folder of the test.
import { execFile, spawn } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_PERMISSIONS, type ApiResponse, type GitHubApi } from './github-app.ts';
import { keptClonesDir, runDir, tokenFile, trustedCloneDir } from './host-files.ts';
import { projectLabels } from './labels.ts';
import { launchdLabel, PINNED_TITLE, type Gh } from './project-setup.ts';
import { plistOf } from './project-init.ts';
import {
  describeDoctor,
  doctorExitCode,
  doctorProject,
  hostProbes,
  type DoctorCheck,
  type DoctorProbes,
  type LaunchdJob,
  type OriginAnswer,
} from './project-doctor.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = `sk-ant-oat01-${'Zq7Xw9Tk'.repeat(11)}_aBcDeF-1234567`;

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface GitHubState {
  labels: string[];
  /** The open issues. */
  issues: { number: number; title: string; isPinned: boolean }[];
  /** The issues that exist but are closed. */
  closed: number[];
  /** The files of the base, by path, as GitHub's contents API gives them. */
  files: Record<string, string>;
  /** The open pull requests, by the branch they come from. */
  pulls: { number: number; url: string; headRefName: string }[];
  /** Whether the base branch is there for this login to read; GitHub says 404 alike when it is not. */
  baseReadable: boolean;
}

const POLICY = JSON.stringify({
  protectedPaths: ['.conductor/**'],
  verdictReviewer: { prompt: '.claude/reviewers/release-reviewer.md', model: 'claude-test' },
});

const CONTENTS = 'repos/owner/demo/contents/';

/** The App's key, made for these tests alone, and another that is not the App's. */
const pem = () =>
  generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs1', format: 'pem' })
    .toString();
const APP_KEY = pem();
const OTHER_KEY = pem();
const APP_ID = 4242;
const APP_TOKEN = 'ghs_doctorStandInToken0123456789';

interface AppState {
  /** Whether the App is installed on owner/demo. */
  installed: boolean;
  /** What its installation's token may do. */
  permissions: Record<string, string>;
  /** Whether GitHub answers at all. */
  reachable: boolean;
}

/**
 * GitHub's REST API as the App sees it: it takes only a token signed with
 * APP_KEY for APP_ID, and gives the installation's token for owner/demo.
 */
const fakeApi = (state: AppState, calls: string[]): GitHubApi => {
  const key = createPublicKey(APP_KEY);
  const signed = (jwt: string) => {
    const [header = '', payload = '', signature = ''] = jwt.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss?: string };
    return (
      claims.iss === String(APP_ID) &&
      verify(
        'sha256',
        Buffer.from(`${header}.${payload}`),
        key,
        Buffer.from(signature, 'base64url'),
      )
    );
  };
  return async (method, path, token, body): Promise<ApiResponse> => {
    calls.push(`${method} ${path}`);
    if (!state.reachable) throw new Error('getaddrinfo ENOTFOUND api.github.com');
    if (method === 'DELETE' && path === '/installation/token') {
      expect(token).toBe(APP_TOKEN);
      return { status: 204, body: null };
    }
    const ok = (() => {
      try {
        return signed(token);
      } catch {
        return false;
      }
    })();
    if (!ok) return { status: 401, body: { message: 'A JSON web token could not be decoded' } };
    if (method === 'GET' && path === '/app') {
      return {
        status: 200,
        body: { slug: 'conductor-demo', owner: { login: 'owner', type: 'Organization' } },
      };
    }
    if (method === 'GET' && path === '/repos/owner/demo/installation') {
      return state.installed
        ? { status: 200, body: { id: 77, permissions: state.permissions } }
        : { status: 404, body: { message: 'Not Found' } };
    }
    if (method === 'POST' && path === '/app/installations/77/access_tokens') {
      expect(body).toEqual({ repositories: ['demo'] });
      return {
        status: 201,
        body: {
          token: APP_TOKEN,
          expires_at: '2026-12-24T13:00:00Z',
          permissions: state.permissions,
        },
      };
    }
    return { status: 404, body: { message: 'Not Found' } };
  };
};

/**
 * `gh` as the doctor reads it: the labels, the open issues, the files of the
 * base and the open pull requests; any other call fails.
 */
const fakeGh =
  (state: GitHubState, calls: string[][]): Gh =>
  async (args) => {
    calls.push([...args]);
    const verb = args.slice(0, 2).join(' ');
    if (verb === 'label list') return JSON.stringify(state.labels.map((name) => ({ name })));
    if (verb === 'issue list') return JSON.stringify(state.issues);
    if (args[0] === 'api' && args[1] === 'repos/owner/demo/branches/main') {
      if (!state.baseReadable) {
        throw new Error(`gh api ${args[1]} falló: gh: Not Found (HTTP 404)`);
      }
      return '{"name":"main"}';
    }
    if (args[0] === 'api' && args[1]?.startsWith(CONTENTS)) {
      if (!state.baseReadable) throw new Error(`gh api ${args[1]} falló: gh: Not Found (HTTP 404)`);
      const [path = '', query] = args[1].slice(CONTENTS.length).split('?');
      expect(new URLSearchParams(query).get('ref')).toBe('main');
      expect(args).toContain('Accept: application/vnd.github.raw+json');
      const file = state.files[decodeURIComponent(path)];
      if (file === undefined) throw new Error(`gh api ${args[1]} falló: gh: Not Found (HTTP 404)`);
      return file;
    }
    if (verb === 'pr list') {
      const head = args[args.indexOf('--head') + 1];
      return JSON.stringify(
        state.pulls
          .filter((pull) => pull.headRefName === head)
          .map(({ number, url }) => ({ number, url })),
      );
    }
    if (verb === 'issue view') {
      const number = Number(args[2]);
      if (state.issues.some((issue) => issue.number === number)) return '{"state":"OPEN"}';
      if (state.closed.includes(number)) return '{"state":"CLOSED"}';
      throw new Error(
        `gh issue view falló: GraphQL: Could not resolve to an issue or pull request with the number of ${number}. (repository.issue)`,
      );
    }
    throw new Error(`the stand-in does not know gh ${args.join(' ')}`);
  };

/** A project with everything in place: each test takes one piece away. */
const place = async (json: Record<string, unknown> = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'conductor-doctor-'));
  made.push(root);
  const projects = join(root, 'projects');
  const agents = join(root, 'LaunchAgents');
  const home = join(root, 'home');
  // Where init makes it: under ~/.conductor/, beside the App's key.
  const clonePath = join(home, '.conductor', 'clones', 'demo');
  await mkdir(projects);
  await mkdir(agents);
  await mkdir(join(clonePath, '.git'), { recursive: true });
  await mkdir(join(trustedCloneDir(clonePath), '.git'), { recursive: true });
  await writeFile(tokenFile(clonePath), `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  await writeFile(join(agents, `${launchdLabel('demo')}.plist`), '<plist/>\n');
  // The App's key, in the host's folder, outside every clone (ADR 0019).
  const keyPath = join(root, 'home', '.conductor', 'github-app.pem');
  await mkdir(dirname(keyPath), { recursive: true });
  await writeFile(keyPath, APP_KEY, { mode: 0o600 });
  // The folder the launchd job's PATH names, with every command a tick runs.
  const jobBin = join(root, 'job-bin');
  await mkdir(jobBin);
  for (const command of ['node', 'conductor', 'gh', 'git', 'claude', 'docker']) {
    await writeFile(join(jobBin, command), '#!/bin/sh\n', { mode: 0o755 });
  }
  await writeFile(
    join(projects, 'demo.json'),
    JSON.stringify({
      name: 'demo',
      tracker: { kind: 'github', repo: 'owner/demo' },
      clonePath,
      baseBranch: 'main',
      branchPrefix: 'agent/',
      pinnedIssue: 1,
      trustedAuthors: ['octo'],
      githubApp: { appId: APP_ID, privateKeyPath: keyPath },
      notify: 'octo',
      agent: { model: 'claude-test' },
      ...json,
    }),
  );
  const github: GitHubState = {
    labels: projectLabels().map((label) => label.name),
    issues: [{ number: 1, title: PINNED_TITLE, isPinned: true }],
    closed: [],
    files: { '.conductor/policy.json': POLICY },
    pulls: [],
    baseReadable: true,
  };
  const ghCalls: string[][] = [];
  const app: AppState = { installed: true, permissions: { ...APP_PERMISSIONS }, reachable: true };
  const apiCalls: string[] = [];
  const dryTicks: { configPath: string; env: Readonly<Record<string, string>> | undefined }[] = [];
  const probes: Omit<DoctorProbes, 'gh'> & {
    gh: Gh;
    hostUid: number;
    /** What git says of origin without the ssh agent's keys, and with them. */
    originAnswer: { alone: OriginAnswer; agent: OriginAnswer };
    dockerAnswer: string | null;
    loaded: boolean;
    tickOk: boolean;
    jobAnswer: LaunchdJob | null;
  } = {
    gh: fakeGh(github, ghCalls),
    api: fakeApi(app, apiCalls),
    hostUid: process.getuid?.() ?? 0,
    uid() {
      return this.hostUid;
    },
    originAnswer: { alone: { reached: true }, agent: { reached: true } },
    async origin(path, agent) {
      expect(path).toBe(clonePath);
      return agent ? this.originAnswer.agent : this.originAnswer.alone;
    },
    dockerAnswer: null,
    loaded: true,
    tickOk: true,
    jobAnswer: {
      // As init writes it: the installed conductor, and the JSON outside any checkout (#69).
      program: [join(jobBin, 'conductor'), 'tick', join(projects, 'demo.json')],
      env: { PATH: jobBin, HOME: join(root, 'home') },
    },
    async job() {
      return this.jobAnswer;
    },
    async docker() {
      return this.dockerAnswer;
    },
    async launchd(label) {
      return this.loaded && label === launchdLabel('demo');
    },
    async dryTick(configPath, job) {
      dryTicks.push({ configPath, env: job?.env });
      return this.tickOk
        ? { ok: true, output: 'demo (owner/demo): tick en seco, no escribe nada.\n' }
        : { ok: false, output: 'Error: gh issue list failed: HTTP 502\n' };
    },
  };
  return {
    root,
    projects,
    agents,
    clonePath,
    jobBin,
    github,
    ghCalls,
    app,
    apiCalls,
    keyPath,
    dryTicks,
    probes,
    doctor: (target = 'demo', checkout = root, cwd = root) =>
      doctorProject(
        { target, projectsDir: projects, launchAgentsDir: agents, checkout, cwd, home },
        probes,
      ),
  };
};

const failed = (checks: readonly DoctorCheck[]) => checks.filter((c) => c.status === 'fail');
const text = (checks: readonly DoctorCheck[]) => describeDoctor(checks).join('\n');

describe('conductor doctor (#49)', () => {
  it('with everything in place, every check passes, in the order of the issue', async () => {
    const at = await place();

    const checks = await at.doctor();

    expect(failed(checks)).toEqual([]);
    expect(checks.map((check) => check.id)).toEqual([
      'config',
      'clones',
      'origin',
      'token',
      'github',
      'github-app-key',
      'github-app',
      'trusted-authors',
      'policy',
      'docker',
      'launchd',
      'dry-tick',
    ]);
    expect(at.dryTicks.map((run) => run.configPath)).toEqual([join(at.projects, 'demo.json')]);
    const said = text(checks);
    expect(said).toContain(`✓ ${join(at.projects, 'demo.json')} carga.`);
    expect(said).toContain('Todo en orden.');
    // GitHub is only read.
    expect(new Set(at.ghCalls.map((call) => call.slice(0, 2).join(' ')))).toEqual(
      new Set([
        'label list',
        'issue list',
        'api repos/owner/demo/branches/main',
        `api ${CONTENTS}.conductor/policy.json?ref=main`,
      ]),
    );
    expect(said).toContain('✓ origin/main tiene la política .conductor/policy.json.');
  });

  it('names each clone of a closed ticket a tick keeps, with its size and why, as a note (#87)', async () => {
    const at = await place();
    for (const ticket of [12, 30]) {
      await mkdir(join(runDir(at.clonePath, ticket), 'clone'), { recursive: true });
      await writeFile(join(runDir(at.clonePath, ticket), 'clone', 'big.bin'), 'x'.repeat(4096));
    }
    await mkdir(keptClonesDir(at.clonePath), { recursive: true });
    const keep = (ticket: number, why: string) =>
      writeFile(
        join(keptClonesDir(at.clonePath), `${ticket}.json`),
        JSON.stringify({ ticket, why, at: '2026-12-27T09:00:00.000Z' }),
      );
    await keep(12, 'tiene un stash');
    await keep(30, 'la rama `agent/30` tiene commits que no están en `main`');
    // A record whose clone a person already removed names nothing.
    await keep(44, 'tiene cambios sin commit');

    const checks = await at.doctor();

    expect(failed(checks)).toEqual([]);
    expect(checks.map((check) => check.id).slice(0, 3)).toEqual([
      'config',
      'clones',
      'kept-clones',
    ]);
    const note = checks.find((check) => check.id === 'kept-clones');
    expect(note?.status).toBe('note');
    expect(note?.says).toBe(
      'Los ticks conservan los clones de 2 tickets cerrados, porque su trabajo no está todo en `main`: decide tú si sobran.',
    );
    expect(note?.detail).toEqual([
      expect.stringMatching(
        new RegExp(`^#12 \\(\\d+ KB, ${runDir(at.clonePath, 12)}\\): tiene un stash\\.$`, 'u'),
      ),
      expect.stringMatching(
        /^#30 \(\d+ KB, .*\): la rama `agent\/30` tiene commits que no están en `main`\.$/u,
      ),
    ]);
    expect(note?.fix).toBeUndefined();
    expect(text(checks)).toContain('· Los ticks conservan los clones de 2 tickets cerrados');
  });

  it('a JSON path works as well as a name', async () => {
    const at = await place();
    expect(failed(await at.doctor(join(at.projects, 'demo.json')))).toEqual([]);
  });

  it('6. a relative path is read from the folder the doctor runs in, as the tick reads it (#69)', async () => {
    const at = await place();

    const checks = await at.doctor('projects/demo.json', join(at.root, 'conductor'), at.root);

    expect(failed(checks)).toEqual([]);
    expect(at.dryTicks.map((run) => run.configPath)).toEqual([join(at.projects, 'demo.json')]);
  });

  it('1. a project with no JSON fails, says to run init, and checks nothing else', async () => {
    const at = await place();

    const checks = await at.doctor('missing');

    expect(checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        says: `No existe ${join(at.projects, 'missing.json')}.`,
        fix: 'conductor init <owner/repo>',
      },
    ]);
    expect(text(checks)).toContain('✗ 1 comprobación falla.');
  });

  it('1. a JSON that does not load fails with what is wrong in it', async () => {
    const at = await place({ baseBranch: 7 });

    const [check, ...rest] = await at.doctor();

    expect(check).toMatchObject({ id: 'config', status: 'fail' });
    expect(check?.says).toContain('baseBranch');
    expect(check?.fix).toContain(join(at.projects, 'demo.json'));
    expect(check?.fix).toContain('vuelve a ejecutar conductor doctor demo');
    expect(rest).toEqual([]);
  });

  it('2. a missing clone or trusted clone fails, and init makes it', async () => {
    const at = await place();
    await rm(join(at.clonePath, '.git'), { recursive: true });
    await rm(trustedCloneDir(at.clonePath), { recursive: true });

    const clones = (await at.doctor()).find((check) => check.id === 'clones');

    expect(clones).toEqual({
      id: 'clones',
      status: 'fail',
      says: `No hay clon en ${at.clonePath}, ni clon de confianza.`,
      fix: 'conductor init owner/demo',
    });
  });

  it('2. a missing trusted clone alone is a note: the first fetch of a tick makes it', async () => {
    const at = await place();
    await rm(trustedCloneDir(at.clonePath), { recursive: true });

    const checks = await at.doctor();

    expect(checks.find((check) => check.id === 'clones')).toEqual({
      id: 'clones',
      status: 'note',
      says: `El clon está en ${at.clonePath}, pero aún no el clon de confianza: lo hará el primer fetch de un tick.`,
      fix: 'conductor init owner/demo',
    });
    expect(failed(checks)).toEqual([]);
  });

  const REFUSED: OriginAnswer = {
    reached: false,
    why: 'git ls-remote failed: git@github.com: Permission denied (publickey).',
    missing: 'ssh-key',
  };

  it('2. an SSH key GitHub refuses, as with a passphrase nobody types, fails with the keychain commands (#77)', async () => {
    const at = await place();
    at.probes.originAnswer = { alone: REFUSED, agent: REFUSED };

    const check = (await at.doctor()).find(({ id }) => id === 'origin');

    expect(check?.status).toBe('fail');
    expect(check?.says).toContain('contraseña');
    expect(check?.fix).toContain('ssh-add --apple-use-keychain ~/.ssh/id_ed25519');
  });

  it('2. a key only the ssh agent holds is a note, since a restart may lose it (#77)', async () => {
    const at = await place();
    at.probes.originAnswer = { alone: REFUSED, agent: { reached: true } };

    const checks = await at.doctor();

    expect(checks.find(({ id }) => id === 'origin')).toMatchObject({
      status: 'note',
      fix: expect.stringContaining('ssh-add --apple-use-keychain'),
    });
    expect(failed(checks)).toEqual([]);
  });

  it('2. an HTTPS origin git has no login for fails with the command that gives it that of gh (#77)', async () => {
    const at = await place();
    const refused: OriginAnswer = { reached: false, why: 'no login', missing: 'https-login' };
    at.probes.originAnswer = { alone: refused, agent: refused };

    expect((await at.doctor()).find(({ id }) => id === 'origin')).toMatchObject({
      status: 'fail',
      fix: 'gh auth setup-git',
    });
  });

  it('2. an origin git cannot reach for any other reason fails with what git said', async () => {
    const at = await place();
    const gone = { reached: false, why: 'Could not resolve host' } as const;
    at.probes.originAnswer = { alone: gone, agent: gone };

    const check = (await at.doctor()).find(({ id }) => id === 'origin');

    expect(check).toMatchObject({ status: 'fail' });
    expect(check?.says).toContain('Could not resolve host');
    expect(check?.fix).toContain('ls-remote origin HEAD');
  });

  it("2. the host's probe reads the clone's own origin with git", async () => {
    const at = await place();
    const run = promisify(execFile);
    const origin = join(at.root, 'origin.git');
    await run('git', ['init', '--quiet', '--bare', origin]);
    await rm(join(at.clonePath, '.git'), { recursive: true });
    await run('git', ['init', '--quiet', at.clonePath]);
    await run('git', ['-C', at.clonePath, 'remote', 'add', 'origin', origin]);
    const probe = hostProbes(at.root);

    expect(await probe.origin(at.clonePath, false)).toEqual({ reached: true });

    await rm(origin, { recursive: true });
    expect(await probe.origin(at.clonePath, false)).toMatchObject({
      reached: false,
      missing: undefined,
    });
  });

  it('3. a missing token, or a file with none, fails; init writes it', async () => {
    const at = await place();
    await rm(tokenFile(at.clonePath));
    expect((await at.doctor()).find((check) => check.id === 'token')).toEqual({
      id: 'token',
      status: 'fail',
      says: `No hay token de Claude en ${tokenFile(at.clonePath)}.`,
      fix: 'conductor init owner/demo',
    });

    await writeFile(tokenFile(at.clonePath), 'OTHER=1\n', { mode: 0o600 });
    expect((await at.doctor()).find((check) => check.id === 'token')).toMatchObject({
      status: 'fail',
      says: `${tokenFile(at.clonePath)} no tiene token de Claude.`,
    });
  });

  it('3. a token others can read fails, with the chmod that fixes it, and never shows the token', async () => {
    const at = await place();
    await chmod(tokenFile(at.clonePath), 0o644);

    const checks = await at.doctor();

    expect(checks.find((check) => check.id === 'token')).toEqual({
      id: 'token',
      status: 'fail',
      says: `${tokenFile(at.clonePath)} tiene permisos 644, no 600.`,
      fix: `chmod 600 ${tokenFile(at.clonePath)}`,
    });
    expect(JSON.stringify(checks)).not.toContain(TOKEN);
    expect(text(checks)).not.toContain(TOKEN);
  });

  it('4. labels missing from the list fail, by name, and init creates them', async () => {
    const at = await place();
    at.github.labels = at.github.labels.filter(
      (name) => name !== 'agent:review' && name !== 'conductor:paused',
    );

    const github = (await at.doctor()).find((check) => check.id === 'github');

    expect(github).toEqual({
      id: 'github',
      status: 'fail',
      says: 'Faltan en owner/demo las etiquetas agent:review, conductor:paused.',
      fix: 'conductor init owner/demo',
    });
  });

  it('4. a label GitHub has with other capitals is no missing one, and the note names it (jhancarlosmj/conductor#65)', async () => {
    const at = await place();
    const renamed: Record<string, string> = {
      'ready-for-agent': 'Ready-For-Agent',
      'conductor:paused': 'Conductor:Paused',
    };
    at.github.labels = at.github.labels.map((name) => renamed[name] ?? name);

    const github = (await at.doctor()).find((check) => check.id === 'github');

    expect(github).toEqual({
      id: 'github',
      status: 'note',
      says:
        'owner/demo tiene las etiquetas del Conductor y el issue fijado #1. ' +
        'En GitHub, ready-for-agent se llama Ready-For-Agent y conductor:paused se llama Conductor:Paused: ' +
        'el Conductor las lee igual, porque GitHub no distingue mayúsculas, pero el tablero y los comentarios dicen el nombre de la configuración.',
      fix:
        'gh label edit Ready-For-Agent -R owner/demo --name ready-for-agent && ' +
        'gh label edit Conductor:Paused -R owner/demo --name conductor:paused',
    });
  });

  it('4. a label with other capitals is named too when another label is missing (jhancarlosmj/conductor#65)', async () => {
    const at = await place();
    at.github.labels = at.github.labels
      .filter((name) => name !== 'agent:review')
      .map((name) => (name === 'ready-for-agent' ? 'Ready-For-Agent' : name));

    const github = (await at.doctor()).find((check) => check.id === 'github');

    expect(github).toEqual({
      id: 'github',
      status: 'fail',
      says:
        'Faltan en owner/demo las etiquetas agent:review. ' +
        'En GitHub, ready-for-agent se llama Ready-For-Agent: ' +
        'el Conductor las lee igual, porque GitHub no distingue mayúsculas, pero el tablero y los comentarios dicen el nombre de la configuración.',
      fix: 'conductor init owner/demo',
    });
  });

  it('4. a missing needs-triage fails, by name, and init creates it (#56)', async () => {
    const at = await place();
    expect(at.github.labels).toContain('needs-triage');
    at.github.labels = at.github.labels.filter((name) => name !== 'needs-triage');

    const github = (await at.doctor()).find((check) => check.id === 'github');

    expect(github).toEqual({
      id: 'github',
      status: 'fail',
      says: 'Faltan en owner/demo las etiquetas needs-triage.',
      fix: 'conductor init owner/demo',
    });
  });

  it('4. a pinned issue that is not pinned, or not open, fails with its own fix', async () => {
    const at = await place();
    at.github.issues = [{ number: 1, title: PINNED_TITLE, isPinned: false }];
    expect((await at.doctor()).find((check) => check.id === 'github')).toEqual({
      id: 'github',
      status: 'fail',
      says: 'El issue #1 de owner/demo no está fijado.',
      fix: 'gh issue pin 1 -R owner/demo',
    });

    at.github.issues = [];
    at.github.closed = [1];
    expect((await at.doctor()).find((check) => check.id === 'github')).toEqual({
      id: 'github',
      status: 'fail',
      says: 'El issue fijado #1 de owner/demo está cerrado: el freno no se lee.',
      fix: 'gh issue reopen 1 -R owner/demo',
    });
  });

  it('5. a pinned issue that does not exist is not reopened: a new one goes in the JSON', async () => {
    const at = await place();
    at.github.issues = [];

    expect((await at.doctor()).find((check) => check.id === 'github')).toEqual({
      id: 'github',
      status: 'fail',
      says: `El issue fijado #1 no existe en owner/demo: el freno no se lee. Crea uno, fíjalo y pon su número en pinnedIssue de ${join(at.projects, 'demo.json')}.`,
      fix: "gh issue create -R owner/demo --title 'Conductor: freno del proyecto' --body 'Freno del Conductor.'",
    });
  });

  it('4. a gh that cannot read the repository fails with the commands that say why', async () => {
    const at = await place();
    at.probes.gh = async () => {
      throw new Error('gh label list falló: HTTP 401: Bad credentials');
    };

    expect((await at.doctor()).find((check) => check.id === 'github')).toEqual({
      id: 'github',
      status: 'fail',
      says: 'No puedo leer owner/demo en GitHub: gh label list falló: HTTP 401: Bad credentials',
      fix: 'gh auth status && gh repo view owner/demo',
    });
  });

  describe('the toolchains (#82)', () => {
    /** A toolchain folder with a bin, beside the test's clone, on its volume. */
    const toolchain = async () => {
      const dir = await mkdtemp(join(tmpdir(), 'conductor-doctor-toolchain-'));
      made.push(dir);
      const folder = join(dir, 'flutter');
      await mkdir(join(folder, 'bin'), { recursive: true });
      return folder;
    };

    it("are checked after the token, and pass when each folder is there, on the clone's volume", async () => {
      const folder = await toolchain();
      const at = await place({ toolchains: [{ folder, path: ['bin'] }] });

      const checks = await at.doctor();

      expect(failed(checks)).toEqual([]);
      expect(checks.map((check) => check.id).slice(0, 5)).toEqual([
        'config',
        'clones',
        'origin',
        'token',
        'toolchains',
      ]);
      expect(checks.find((check) => check.id === 'toolchains')).toEqual({
        id: 'toolchains',
        status: 'ok',
        says: `Cada ejecución tendrá su copia de ${folder}.`,
      });
    });

    it('are no check at all for a project that names none, as before', async () => {
      const at = await place();

      expect((await at.doctor()).map((check) => check.id)).not.toContain('toolchains');
    });

    it('fail, saying why, for a missing folder, a missing folder of its path, or a folder on another volume', async () => {
      const folder = await toolchain();
      const missing = join(dirname(folder), 'missing');
      const at = await place({
        toolchains: [
          { folder: missing, path: ['bin'] },
          { folder, path: ['bin', 'sbin'] },
          // /dev is devfs, a volume of its own on every Mac.
          { folder: '/dev', path: ['fd'] },
        ],
      });
      const configPath = join(at.projects, 'demo.json');

      const checks = await at.doctor();
      const check = checks.find((each) => each.id === 'toolchains');

      expect(check?.status).toBe('fail');
      expect(check?.says).toBe(
        'No se pueden copiar las herramientas de toolchains: ni el agente ni un revisor arrancan.',
      );
      const { clonePath } = at;
      expect(check?.detail).toEqual([
        `La carpeta ${missing} no existe.`,
        `La carpeta ${folder} no tiene la subcarpeta sbin que nombra su path.`,
        `La carpeta /dev está en otro volumen que el clon, ${clonePath}: clonefile(2) no puede copiarla.`,
      ]);
      expect(check?.fix).toBe(
        `instala lo que falta, o corrige toolchains en ${configPath}, con carpetas en el volumen de ${clonePath}`,
      );
      expect(doctorExitCode(checks)).toBe(1);
    });
  });

  it('5. Docker is checked only for a project with services; one that does not answer fails', async () => {
    const at = await place();
    at.probes.dockerAnswer = 'Cannot connect to the Docker daemon';
    expect((await at.doctor()).find((check) => check.id === 'docker')).toEqual({
      id: 'docker',
      status: 'ok',
      says: 'El proyecto no declara servicios: no necesita Docker.',
    });

    const withServices = await place({
      services: [
        {
          name: 'postgres',
          image: `postgres:18.6-alpine@sha256:${'a'.repeat(64)}`,
          port: 5432,
          environment: { POSTGRES_PASSWORD: 'postgres' },
          ready: ['pg_isready'],
          urls: { TEST_POSTGRES_URL: 'postgres://postgres:postgres@127.0.0.1:{port}/postgres' },
        },
      ],
    });
    withServices.probes.dockerAnswer = 'Cannot connect to the Docker daemon';
    const docker = (await withServices.doctor()).find((check) => check.id === 'docker');
    expect(docker).toEqual({
      id: 'docker',
      status: 'fail',
      says: 'Docker no responde: Cannot connect to the Docker daemon',
      fix: 'open -a Docker',
    });

    withServices.probes.dockerAnswer = null;
    expect((await withServices.doctor()).find((check) => check.id === 'docker')).toMatchObject({
      status: 'ok',
      says: 'Docker responde.',
    });
  });

  it('6. a missing plist fails; a plist launchd has not loaded is a note, with the command that loads it', async () => {
    const at = await place();
    const plist = join(at.agents, `${launchdLabel('demo')}.plist`);
    at.probes.loaded = false;
    const notLoaded = (await at.doctor()).find((check) => check.id === 'launchd');
    expect(notLoaded).toEqual({
      id: 'launchd',
      status: 'note',
      says: `El job de launchd está escrito en ${plist}, pero no está cargado.`,
      fix: `launchctl bootstrap gui/$(id -u) ${plist}`,
    });

    await rm(plist);
    expect((await at.doctor()).find((check) => check.id === 'launchd')).toEqual({
      id: 'launchd',
      status: 'fail',
      says: `No hay job de launchd en ${plist}.`,
      fix: 'conductor init owner/demo',
    });
  });

  it('4. the dry run runs with the environment of the launchd job, as launchd would run it', async () => {
    const at = await place();

    await at.doctor();

    expect(at.dryTicks).toEqual([
      {
        configPath: join(at.projects, 'demo.json'),
        env: { PATH: at.jobBin, HOME: join(at.root, 'home') },
      },
    ]);
  });

  it('4. a command a tick runs that the PATH of the launchd job lacks fails, by name', async () => {
    const at = await place();
    await rm(join(at.jobBin, 'gh'));
    await rm(join(at.jobBin, 'git'));
    const plist = join(at.agents, `${launchdLabel('demo')}.plist`);

    expect((await at.doctor()).find((check) => check.id === 'launchd')).toEqual({
      id: 'launchd',
      status: 'fail',
      says: `El PATH del job de launchd (${plist}) no tiene gh, git.`,
      fix: `rm ${plist} && conductor init owner/demo`,
    });
  });

  it('4. a conductor the job names that is not there, or no node on its PATH, fails; docker is needed only with services', async () => {
    const at = await place();
    await rm(join(at.jobBin, 'docker'));
    await rm(join(at.jobBin, 'node'));
    at.probes.jobAnswer = {
      program: [join(at.root, 'gone/conductor'), 'tick', join(at.projects, 'demo.json')],
      env: { PATH: at.jobBin },
    };

    expect((await at.doctor()).find((check) => check.id === 'launchd')?.says).toBe(
      `El PATH del job de launchd (${join(at.agents, `${launchdLabel('demo')}.plist`)}) no tiene conductor, node.`,
    );
  });

  it('4. the host reads the job as init writes it: its program and its environment', async () => {
    const at = await place();
    const plist = join(at.agents, `${launchdLabel('demo')}.plist`);
    const conductor = join(at.jobBin, 'conductor');
    await writeFile(
      plist,
      plistOf('demo', join(at.projects, 'demo.json'), conductor, '/tmp/demo.log'),
    );

    const job = await hostProbes(ROOT).job(plist);

    expect(job?.program).toEqual([conductor, 'tick', join(at.projects, 'demo.json')]);
    expect(job?.env['PATH']).toContain(dirname(process.execPath));
    expect(await hostProbes(ROOT).job(join(at.root, 'missing.plist'))).toBeNull();
  });

  it('the host reads the WorkingDirectory of a job init wrote before ADR 0021 (#68)', async () => {
    const at = await place();
    const plist = join(at.agents, `${launchdLabel('demo')}.plist`);
    const checkout = join(at.root, 'conductor');
    await writeFile(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/node</string><string>src/main.ts</string><string>demo.json</string></array>
  <key>WorkingDirectory</key>
  <string>${checkout}</string>
</dict>
</plist>
`,
    );

    expect(await hostProbes(ROOT).job(plist)).toEqual({
      program: ['/usr/bin/node', 'src/main.ts', 'demo.json'],
      env: {},
      workingDirectory: checkout,
    });
  });

  it("7. with no job init wrote, the host's dry run is this install's own conductor tick (#68)", async () => {
    const at = await place();
    const missing = join(at.root, 'missing.json');

    const result = await hostProbes(ROOT).dryTick(missing, null);

    expect(result.ok).toBe(false);
    expect(result.output).toContain(
      `El proyecto missing no carga su configuración: cannot read ${missing}`,
    );
  });

  it('a project still in projects/ of a checkout fails, with the commands that move it (#69)', async () => {
    const at = await place();
    // A checkout of the Conductor, as projects/ was before ADR 0021.
    const checkout = join(at.root, 'conductor');
    await mkdir(join(checkout, 'src'), { recursive: true });
    await mkdir(join(checkout, 'projects'));
    await writeFile(join(checkout, 'src', 'main.ts'), '');
    const old = join(checkout, 'projects', 'demo.json');
    await writeFile(old, await readFile(join(at.projects, 'demo.json'), 'utf8'));
    await rm(join(at.projects, 'demo.json'));
    const expected = {
      id: 'config',
      status: 'fail',
      says: `${old} sigue en projects/ de un checkout del Conductor: los proyectos viven en ${at.projects}.`,
      fix: `mkdir -p ${at.projects} && mv ${old} ${join(at.projects, 'demo.json')}`,
    };

    // By name, found where it was; and by its path.
    for (const target of ['demo', old]) {
      const checks = await at.doctor(target, checkout);
      expect(checks[0]).toEqual(expected);
      // It loads, so the other checks still say what they find.
      expect(checks.map((check) => check.id)).toContain('dry-tick');
    }
  });

  it('from the package, finds the JSON still in the checkout the old job runs, and says to move it (#68)', async () => {
    const at = await place();
    const checkout = join(at.root, 'conductor');
    await mkdir(join(checkout, 'src'), { recursive: true });
    await mkdir(join(checkout, 'projects'));
    await writeFile(join(checkout, 'src', 'main.ts'), '');
    const old = join(checkout, 'projects', 'demo.json');
    await writeFile(old, await readFile(join(at.projects, 'demo.json'), 'utf8'));
    await rm(join(at.projects, 'demo.json'));
    // The installed doctor runs from dist/ of the package, which has no projects/.
    const installed = join(at.root, 'lib', 'conductor', 'dist');
    // As init wrote the job before ADR 0021, and with the checkout's path in full.
    const jobs: LaunchdJob[] = [
      {
        program: [join(at.jobBin, 'node'), 'src/main.ts', old],
        workingDirectory: checkout,
        env: { PATH: at.jobBin },
      },
      { program: [join(at.jobBin, 'node'), join(checkout, 'src', 'main.ts'), old], env: {} },
    ];

    for (const job of jobs) {
      at.probes.jobAnswer = job;
      const checks = await at.doctor('demo', installed);

      expect(checks[0]).toEqual({
        id: 'config',
        status: 'fail',
        says: `${old} sigue en projects/ de un checkout del Conductor: los proyectos viven en ${at.projects}.`,
        fix: `mkdir -p ${at.projects} && mv ${old} ${join(at.projects, 'demo.json')}`,
      });
      expect(checks.find((check) => check.id === 'launchd')).toMatchObject({ status: 'fail' });
    }
  });

  it('names an old job of the checkout even when the JSON does not load (#68)', async () => {
    const at = await place({ baseBranch: 7 });
    const plist = join(at.agents, `${launchdLabel('demo')}.plist`);
    at.probes.jobAnswer = {
      program: [join(at.jobBin, 'node'), 'src/main.ts', join(at.projects, 'demo.json')],
      workingDirectory: join(at.root, 'conductor'),
      env: { PATH: at.jobBin },
    };

    const checks = await at.doctor();

    expect(checks.map((check) => [check.id, check.status])).toEqual([
      ['config', 'fail'],
      ['launchd', 'fail'],
    ]);
    expect(checks[1]).toEqual({
      id: 'launchd',
      status: 'fail',
      says: `El job de launchd (${plist}) ejecuta src/main.ts de un checkout, no el ejecutable conductor.`,
      fix: `launchctl bootout gui/$(id -u)/${launchdLabel('demo')} && rm ${plist} && conductor init <owner/repo>`,
    });
  });

  it('a job that runs src/main.ts of a checkout fails, with the commands that rewrite it (#69)', async () => {
    const at = await place();
    const plist = join(at.agents, `${launchdLabel('demo')}.plist`);
    at.probes.jobAnswer = {
      program: [join(at.jobBin, 'node'), 'src/main.ts', join(at.projects, 'demo.json')],
      env: { PATH: at.jobBin },
    };

    expect((await at.doctor()).find((check) => check.id === 'launchd')).toEqual({
      id: 'launchd',
      status: 'fail',
      says: `El job de launchd (${plist}) ejecuta src/main.ts de un checkout, no el ejecutable conductor.`,
      fix: `launchctl bootout gui/$(id -u)/${launchdLabel('demo')} && rm ${plist} && conductor init owner/demo`,
    });

    // One launchd has not loaded needs no bootout.
    at.probes.loaded = false;
    expect((await at.doctor()).find((check) => check.id === 'launchd')?.fix).toBe(
      `rm ${plist} && conductor init owner/demo`,
    );
  });

  it('a job that ticks another JSON fails, with the commands that rewrite it (#69)', async () => {
    const at = await place();
    const plist = join(at.agents, `${launchdLabel('demo')}.plist`);
    const other = join(at.root, 'conductor', 'projects', 'demo.json');
    at.probes.jobAnswer = {
      program: [join(at.jobBin, 'conductor'), 'tick', other],
      env: { PATH: at.jobBin },
    };

    expect((await at.doctor()).find((check) => check.id === 'launchd')).toEqual({
      id: 'launchd',
      status: 'fail',
      says: `El job de launchd (${plist}) no ejecuta conductor tick ${join(at.projects, 'demo.json')}.`,
      fix: `launchctl bootout gui/$(id -u)/${launchdLabel('demo')} && rm ${plist} && conductor init owner/demo`,
    });
  });

  it('6. a loaded job passes', async () => {
    const at = await place();
    expect((await at.doctor()).find((check) => check.id === 'launchd')).toMatchObject({
      status: 'ok',
      says: `El job de launchd ${launchdLabel('demo')} está escrito y cargado.`,
    });
  });

  it('7. a dry run that does not end well fails, with its output and how to repeat it', async () => {
    const at = await place();
    at.probes.tickOk = false;

    const checks = await at.doctor();

    expect(checks.find((check) => check.id === 'dry-tick')).toEqual({
      id: 'dry-tick',
      status: 'fail',
      says: 'Un tick en seco no terminó bien.',
      detail: ['Error: gh issue list failed: HTTP 502'],
      fix: `conductor tick ${join(at.projects, 'demo.json')} --dry-run`,
    });
    expect(text(checks)).toContain('    Error: gh issue list failed: HTTP 502');
  });

  it('7. a dry run that ends shows what it would do', async () => {
    const at = await place();
    expect((await at.doctor()).find((check) => check.id === 'dry-tick')).toEqual({
      id: 'dry-tick',
      status: 'ok',
      says: 'Un tick en seco termina.',
      detail: ['demo (owner/demo): tick en seco, no escribe nada.'],
    });
  });

  it('a note alone is no failure; a failure is counted and each fix is shown', async () => {
    const at = await place();
    at.probes.loaded = false;
    expect(text(await at.doctor())).toContain('Todo en orden.');

    await chmod(tokenFile(at.clonePath), 0o640);
    at.probes.tickOk = false;
    const said = text(await at.doctor());
    expect(said).toContain(`  Arreglo: chmod 600 ${tokenFile(at.clonePath)}`);
    expect(said).toContain('✗ 2 comprobaciones fallan.');
  });
});

describe('the policy, which init proposes in a pull request (#70)', () => {
  it('with no policy on the base, fails, says so, and names the open pull request that proposes it', async () => {
    const at = await place();
    at.github.files = {};
    at.github.pulls = [
      {
        number: 7,
        url: 'https://github.com/owner/demo/pull/7',
        headRefName: 'conductor/starter-policy',
      },
    ];

    const checks = await at.doctor();

    const [policy] = failed(checks);
    expect(policy?.id).toBe('policy');
    expect(policy?.says).toContain('owner/demo no tiene política');
    expect(policy?.says).toContain('.conductor/policy.json');
    expect(policy?.says).toContain('https://github.com/owner/demo/pull/7');
    expect(policy?.fix).toBe('gh pr view 7 -R owner/demo --web');
    expect(failed(checks)).toHaveLength(1);
    // It only reads.
    expect(at.ghCalls.filter((call) => call[0] === 'pr' && call[1] !== 'list')).toEqual([]);
  });

  it('with no policy and no pull request, fails, and init proposes one', async () => {
    const at = await place();
    at.github.files = {};

    const [policy] = failed(await at.doctor());

    expect(policy?.id).toBe('policy');
    expect(policy?.says).toContain('owner/demo no tiene política');
    expect(policy?.fix).toBe('conductor init owner/demo');
  });

  it('reads the policy at the policyPath of the JSON, from its base', async () => {
    const at = await place({ policyPath: 'ops/policy.json' });

    expect(failed(await at.doctor()).map((check) => check.id)).toEqual(['policy']);
    at.github.files = { 'ops/policy.json': POLICY };
    expect(failed(await at.doctor())).toEqual([]);
  });

  it('a policy on the base that src/policy.ts does not load fails, with why', async () => {
    const at = await place();
    at.github.files = { '.conductor/policy.json': '{"protectedPaths": []}' };

    const [policy] = failed(await at.doctor());

    expect(policy?.id).toBe('policy');
    expect(policy?.says).toContain('verdictReviewer must be an object');
  });

  it('a base GitHub does not let it read, which answers 404 as a missing file does, fails as unread, not as a missing policy', async () => {
    const at = await place();
    at.github.baseReadable = false;

    const [policy] = failed(await at.doctor());

    expect(policy?.id).toBe('policy');
    expect(policy?.says).toContain('No puedo leer la rama main de owner/demo');
    expect(policy?.says).not.toContain('no tiene política');
    expect(at.ghCalls.filter((call) => call[0] === 'pr')).toEqual([]);
  });

  it('exits with 3 when its one failure is the policy whose pull request is open, so init can tell; with 1 for any other', async () => {
    const at = await place();
    expect(doctorExitCode(await at.doctor())).toBe(0);

    at.github.files = {};
    at.github.pulls = [
      {
        number: 7,
        url: 'https://github.com/owner/demo/pull/7',
        headRefName: 'conductor/starter-policy',
      },
    ];
    const awaiting = await at.doctor();
    expect(failed(awaiting).map((check) => check.awaiting)).toEqual([
      'https://github.com/owner/demo/pull/7',
    ]);
    expect(doctorExitCode(awaiting)).toBe(3);

    at.probes.tickOk = false;
    expect(doctorExitCode(await at.doctor())).toBe(1);

    at.probes.tickOk = true;
    at.github.pulls = [];
    expect(doctorExitCode(await at.doctor())).toBe(1);
  });

  it('a gh that cannot read the file fails with that, not with a missing policy', async () => {
    const at = await place();
    const read = at.probes.gh;
    at.probes.gh = async (args, stdin) => {
      if (args[0] === 'api') throw new Error('gh api falló: HTTP 502: Bad Gateway');
      return read(args, stdin);
    };

    const [policy] = failed(await at.doctor());

    expect(policy?.id).toBe('policy');
    expect(policy?.says).toContain('HTTP 502');
    expect(policy?.says).not.toContain('no tiene política');
  });
});

describe('what the doctor shares with init', () => {
  it('comes from project-setup.ts, never from inside init', async () => {
    for (const file of ['project-doctor.ts', 'doctor.ts']) {
      const source = await readFile(join(ROOT, 'src', file), 'utf8');
      expect(source, file).not.toMatch(/from '\.\/(project-init|init)\.ts'/);
    }
  });
});

describe('conductor doctor', () => {
  const run = (args: readonly string[]) =>
    new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [join(ROOT, 'src/cli.ts'), 'doctor', ...args], {
        cwd: ROOT,
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
    });

  it('exits with 1 when a check fails, so init can tell', async () => {
    const root = await mkdtemp(join(tmpdir(), 'conductor-doctor-cli-'));
    made.push(root);

    const result = await run(['missing', '--projects-dir', root]);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`✗ No existe ${join(root, 'missing.json')}.`);
    expect(result.stdout).toContain('Arreglo: conductor init <owner/repo>');
  });

  it('exits with 2 and its usage without a project', async () => {
    expect((await run([])).code).toBe(2);
  });
});

describe('the GitHub App the Conductor writes as (#62, ADR 0019)', () => {
  const check = async (at: Awaited<ReturnType<typeof place>>, id: string) =>
    (await at.doctor()).find((found) => found.id === id);
  const wizard = (at: Awaited<ReturnType<typeof place>>) =>
    `bash ${join(at.root, 'scripts', 'create-github-app.sh')}`;

  it('the key passes as a file of the host user, with mode 0600, outside every clone', async () => {
    const at = await place();

    expect(await check(at, 'github-app-key')).toEqual({
      id: 'github-app-key',
      status: 'ok',
      says: `La clave de la GitHub App está en ${at.keyPath}: un fichero tuyo, con permisos 600, fuera de todo clon.`,
    });
  });

  it('a missing key fails, and the wizard makes it', async () => {
    const at = await place();
    await rm(at.keyPath);

    expect(await check(at, 'github-app-key')).toEqual({
      id: 'github-app-key',
      status: 'fail',
      says: `No hay clave de la GitHub App en ${at.keyPath}.`,
      fix: wizard(at),
    });
  });

  it('a key that is a link fails, with the commands that put the file itself in its place', async () => {
    const at = await place();
    const real = join(at.root, 'elsewhere.pem');
    await writeFile(real, APP_KEY, { mode: 0o600 });
    await rm(at.keyPath);
    await symlink(real, at.keyPath);

    expect(await check(at, 'github-app-key')).toEqual({
      id: 'github-app-key',
      status: 'fail',
      says: `${at.keyPath} es un enlace, no un fichero.`,
      fix: `install -m 600 ${at.keyPath} ${at.keyPath}.copy && mv ${at.keyPath}.copy ${at.keyPath}`,
    });
  });

  it('a key that is not a file fails', async () => {
    const at = await place();
    await rm(at.keyPath);
    await mkdir(at.keyPath);

    expect(await check(at, 'github-app-key')).toMatchObject({
      status: 'fail',
      says: `${at.keyPath} no es un fichero.`,
      fix: wizard(at),
    });
  });

  it("a key of another user fails, with the chown that makes it the host user's", async () => {
    const at = await place();
    const own = at.probes.hostUid;
    at.probes.hostUid = own + 1;

    expect(await check(at, 'github-app-key')).toEqual({
      id: 'github-app-key',
      status: 'fail',
      says: `${at.keyPath} es del usuario ${own}, no del que ejecuta el Conductor (${own + 1}).`,
      fix: `sudo chown $(id -u) ${at.keyPath}`,
    });
  });

  it('a key others can read fails, with the chmod that fixes it, and never shows the key', async () => {
    const at = await place();
    await chmod(at.keyPath, 0o640);

    const checks = await at.doctor();

    expect(checks.find((found) => found.id === 'github-app-key')).toEqual({
      id: 'github-app-key',
      status: 'fail',
      says: `${at.keyPath} tiene permisos 640, no 600.`,
      fix: `chmod 600 ${at.keyPath}`,
    });
    expect(text(checks)).not.toContain('PRIVATE KEY');
  });

  it.each([
    ["the project's clone", false],
    ["the project's wiki clone", true],
  ])('a key inside %s fails, with the move that takes it out', async (_, inWiki) => {
    const at = await place();
    const configPath = join(at.projects, 'demo.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    const clone = inWiki ? join(at.root, 'home', '.conductor', 'wiki') : at.clonePath;
    if (inWiki) config.wiki = { clonePath: clone, paths: ['demo/**'], commitScope: 'demo' };
    const inside = join(clone, 'key.pem');
    await mkdir(clone, { recursive: true });
    await writeFile(inside, APP_KEY, { mode: 0o600 });
    config.githubApp.privateKeyPath = inside;
    await writeFile(configPath, JSON.stringify(config));

    expect(await check(at, 'github-app-key')).toEqual({
      id: 'github-app-key',
      status: 'fail',
      says: `${inside} está dentro del clon ${clone}, que un sandbox monta. Muévela y pon su nueva ruta en githubApp.privateKeyPath de ${configPath}.`,
      fix: `mv ${inside} ${join(at.root, 'home', '.conductor', 'github-app-owner.pem')}`,
    });
  });

  it("a key inside another project's clone fails as well", async () => {
    const at = await place();
    const other = join(at.root, 'home', '.conductor', 'clones', 'other');
    await mkdir(other);
    await writeFile(
      join(at.projects, 'other.json'),
      JSON.stringify({ name: 'other', clonePath: other }),
    );
    const inside = join(other, 'key.pem');
    await writeFile(inside, APP_KEY, { mode: 0o600 });
    const configPath = join(at.projects, 'demo.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.githubApp.privateKeyPath = inside;
    await writeFile(configPath, JSON.stringify(config));

    expect(await check(at, 'github-app-key')).toMatchObject({
      status: 'fail',
      says: expect.stringContaining(`${inside} está dentro del clon ${other}`),
    });
  });

  it('the App passes when its key gets an installation token of the repository, with no workflows, and the token is given back unsaid', async () => {
    const at = await place();

    const checks = await at.doctor();

    expect(checks.find((found) => found.id === 'github-app')).toEqual({
      id: 'github-app',
      status: 'ok',
      says: `La App conductor-demo[bot] (id ${APP_ID}) obtiene un token de owner/demo, con los permisos del ADR 0019 y sin workflows.`,
    });
    expect(at.apiCalls).toEqual([
      'GET /app',
      'GET /repos/owner/demo/installation',
      'POST /app/installations/77/access_tokens',
      'DELETE /installation/token',
    ]);
    expect(text(checks)).not.toContain(APP_TOKEN);
  });

  it("a key that is not the App's fails: GitHub refuses it", async () => {
    const at = await place();
    await writeFile(at.keyPath, OTHER_KEY, { mode: 0o600 });

    const found = await check(at, 'github-app');

    expect(found).toMatchObject({ status: 'fail' });
    expect(found?.says).toContain(`GitHub no acepta la clave de la App ${APP_ID}`);
    expect(found?.fix).toBe(
      `revisa githubApp.appId en ${join(at.projects, 'demo.json')}, o genera otra clave con ${wizard(at)}`,
    );
  });

  it('a file that is no key fails, and never shows what it holds', async () => {
    const at = await place();
    await writeFile(at.keyPath, 'secret-looking text\n', { mode: 0o600 });

    const checks = await at.doctor();

    expect(checks.find((found) => found.id === 'github-app')).toMatchObject({
      status: 'fail',
      says: `${at.keyPath} no es una clave privada RSA en PEM.`,
      fix: wizard(at),
    });
    expect(text(checks)).not.toContain('secret-looking');
  });

  it('an App not installed on the repository fails, with where to install it', async () => {
    const at = await place();
    at.app.installed = false;

    expect(await check(at, 'github-app')).toEqual({
      id: 'github-app',
      status: 'fail',
      says: 'La App conductor-demo[bot] no está instalada en owner/demo.',
      fix: 'open https://github.com/apps/conductor-demo/installations/new',
    });
  });

  it('an App with workflows fails, with where to take it away', async () => {
    const at = await place();
    at.app.permissions = { ...APP_PERMISSIONS, workflows: 'write' };

    const found = await check(at, 'github-app');

    expect(found).toMatchObject({
      status: 'fail',
      says: expect.stringContaining(
        'La App conductor-demo[bot] tiene el permiso workflows en owner/demo',
      ),
      fix: 'open https://github.com/organizations/owner/settings/apps/conductor-demo/permissions',
    });
    // The token it got is given back all the same.
    expect(at.apiCalls).toContain('DELETE /installation/token');
  });

  it('an App that lacks a permission of ADR 0019 fails, and names it', async () => {
    const at = await place();
    at.app.permissions = { ...APP_PERMISSIONS, issues: 'read' };

    expect(await check(at, 'github-app')).toMatchObject({
      status: 'fail',
      says: expect.stringContaining('le faltan en owner/demo los permisos issues: write'),
    });
  });

  it('a GitHub that does not answer fails, and says why', async () => {
    const at = await place();
    at.app.reachable = false;

    expect(await check(at, 'github-app')).toMatchObject({
      status: 'fail',
      says: expect.stringContaining('ENOTFOUND'),
    });
  });

  it('trustedAuthors passes when it does not name the App', async () => {
    const at = await place();

    expect(await check(at, 'trusted-authors')).toEqual({
      id: 'trusted-authors',
      status: 'ok',
      says: 'trustedAuthors no nombra a la App conductor-demo[bot].',
    });
  });

  it.each(['conductor-demo[bot]', 'Conductor-Demo', 'app/conductor-demo'])(
    "trustedAuthors that names the App as %s fails: its comments would count as a person's answer",
    async (login) => {
      const at = await place({ trustedAuthors: ['octo', login] });
      const configPath = join(at.projects, 'demo.json');

      expect(await check(at, 'trusted-authors')).toEqual({
        id: 'trusted-authors',
        status: 'fail',
        says: `trustedAuthors de ${configPath} nombra a la App conductor-demo[bot]: sus comentarios contarían como la respuesta de una persona.`,
        fix: `quita ${login} de trustedAuthors en ${configPath}`,
      });
    },
  );

  it("trustedAuthors is a note while GitHub does not say the App's name", async () => {
    const at = await place();
    await writeFile(at.keyPath, OTHER_KEY, { mode: 0o600 });

    expect(await check(at, 'trusted-authors')).toMatchObject({ status: 'note' });
  });
  it('a key outside ~/.conductor/ through a link in its path fails: the configuration reads the path as written, the doctor where it leads', async () => {
    const at = await place();
    const outside = join(at.root, 'outside');
    await mkdir(outside);
    await symlink(outside, join(at.root, 'home', '.conductor', 'keys'));
    const path = join(at.root, 'home', '.conductor', 'keys', 'app.pem');
    await writeFile(path, APP_KEY, { mode: 0o600 });
    const configPath = join(at.projects, 'demo.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.githubApp.privateKeyPath = path;
    await writeFile(configPath, JSON.stringify(config));

    expect(await check(at, 'github-app-key')).toMatchObject({
      status: 'fail',
      says: expect.stringContaining(
        `${path} no está dentro de ${join(at.root, 'home', '.conductor')}, como pide el ADR 0019`,
      ),
    });
  });

  it.each([
    [
      'others can read it',
      async (at: Awaited<ReturnType<typeof place>>) => chmod(at.keyPath, 0o644),
    ],
    [
      'it is a link',
      async (at: Awaited<ReturnType<typeof place>>) => {
        const real = join(at.root, 'home', '.conductor', 'real.pem');
        await writeFile(real, APP_KEY, { mode: 0o600 });
        await rm(at.keyPath);
        await symlink(real, at.keyPath);
      },
    ],
  ])(
    'when %s, the key fails and the App is not tried: nothing reads or signs with it',
    async (_, spoil) => {
      const at = await place();
      await spoil(at);

      const checks = await at.doctor();

      expect(checks.find((found) => found.id === 'github-app-key')?.status).toBe('fail');
      expect(checks.find((found) => found.id === 'github-app')).toEqual({
        id: 'github-app',
        status: 'fail',
        says: 'No pruebo la App con una clave que no pasa la comprobación de arriba.',
        fix: checks.find((found) => found.id === 'github-app-key')?.fix,
      });
      expect(at.apiCalls).toEqual([]);
      expect(checks.find((found) => found.id === 'trusted-authors')?.status).toBe('note');
    },
  );

  it('quotes in every fix a path with a space, so the command runs as it is pasted', async () => {
    const at = await place();
    const path = join(at.root, 'home', '.conductor', 'my keys', 'app.pem');
    await mkdir(dirname(path));
    await writeFile(path, APP_KEY, { mode: 0o640 });
    const configPath = join(at.projects, 'demo.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.githubApp.privateKeyPath = path;
    await writeFile(configPath, JSON.stringify(config));

    expect((await check(at, 'github-app-key'))?.fix).toBe(`chmod 600 '${path}'`);

    await rm(path);
    const checkout = join(at.root, 'my conductor');
    const checks = await at.doctor('demo', checkout);
    expect(checks.find((found) => found.id === 'github-app-key')?.fix).toBe(
      `bash '${join(checkout, 'scripts', 'create-github-app.sh')}'`,
    );
  });
});
