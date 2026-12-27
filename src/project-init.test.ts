// `conductor init <owner/repo>` (jhancarlosmj/conductor#50), run as a person
// runs it in the place of test/init-place.ts: stand-ins for `gh`, `claude`
// and `launchctl`, and a home of its own. Its last step is the doctor
// (jhancarlosmj/conductor#49), which reads the same stand-ins.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import {
  APP_ID,
  FAKE_CONDUCTOR,
  lines,
  LOGIN,
  place,
  removeLater,
  removePlaces,
  script,
  TOKEN,
  type Place,
} from '../test/init-place.ts';
import { standInOrca } from '../test/orca-stand-in.ts';
import { loadConfig } from './config.ts';
import { parsePolicy } from './policy.ts';
import { tokenFile, trustedCloneDir } from './host-files.ts';
import { projectLabels } from './labels.ts';
import { readRepo, STARTER_AGENT } from './project-init.ts';
import { STARTER_BRANCH } from './project-setup.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OTHER_TOKEN = `sk-ant-oat01-${'OthEr7Pj'.repeat(11)}_zYxWvU-7654321`;

/** git, but a clone that dies midway, leaving half a folder, as a cut would. */
const CUT_GIT = `#!/bin/sh
for arg; do last=$arg; done
case " $* " in
  *" clone "*) mkdir -p "$last" && echo half > "$last/half"; echo 'fatal: the remote end hung up' >&2; exit 128 ;;
esac
exec /usr/bin/git "$@"
`;

const SSH_URL = 'git@github.com:owner/demo.git';

/**
 * git over SSH to github.com: `first` is the first line ssh prints while the
 * home's known_hosts lacks the host; once it is there, the clone is origin's.
 */
const sshGit = async (
  at: Place,
  first = 'Host key verification failed.',
  url = SSH_URL,
): Promise<NodeJS.ProcessEnv> => {
  const bin = join(at.root, 'ssh-bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
case " $* " in
  *" ${url} "*)
    grep -qs '^github.com ssh-ed25519 AAAAdemoKey$' "$HOME/.ssh/known_hosts" || { echo '${first}' >&2; exit 128; }
    for last; do :; done
    exec /usr/bin/git clone --quiet '${at.fixture.origin}' "$last" ;;
esac
exec /usr/bin/git "$@"
`,
  );
  await chmod(join(bin, 'git'), 0o755);
  return { PATH: `${bin}:${at.env['PATH'] ?? ''}`, FAKE_GH_SSH_URL: url };
};

/**
 * Run a command on a terminal of its own, as a person would: each answer is
 * typed only once the output shows its question, so the terminal's own echo
 * of what comes early never stands in for init's.
 */
const PTY_DRIVER = `
import json, os, pty, sys
steps = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
seen = b''
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    sys.stdout.buffer.write(chunk)
    seen += chunk
    if steps and steps[0][0].encode() in seen:
        seen = b''
        os.write(fd, steps.pop(0)[1].encode() + b'\\r')
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
import { testApp } from '../test/project-config.ts';

/**
 * Each run of init ends with the doctor, which runs a dry run of its own: three node
 * processes per run, and some tests run init three times.
 */
const INIT_TIMEOUT_MS = 30_000;

afterEach(removePlaces);

/** A PATH whose git cuts every clone. */
const cutGit = async (at: Place): Promise<NodeJS.ProcessEnv> => {
  const bin = join(at.root, 'cut-bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), CUT_GIT);
  await chmod(join(bin, 'git'), 0o755);
  return { PATH: `${bin}:${at.env['PATH'] ?? ''}` };
};

/** Another project in projects/, whose clone holds OTHER_TOKEN. */
const otherProject = async (at: Place): Promise<void> => {
  const other = join(at.root, 'other-clone');
  await mkdir(join(other, '.sandcastle'), { recursive: true });
  await writeFile(join(other, '.sandcastle/.env'), `CLAUDE_CODE_OAUTH_TOKEN=${OTHER_TOKEN}\n`);
  await writeFile(
    join(at.projects, 'other.json'),
    JSON.stringify({
      name: 'other',
      tracker: { kind: 'github', repo: 'owner/other' },
      clonePath: other,
      baseBranch: 'main',
      branchPrefix: 'agent/',
      pinnedIssue: 1,
      trustedAuthors: [LOGIN],
      ...testApp(at.home),
      agent: { model: 'claude-opus-5-5' },
    }),
  );
};

const git = (cwd: string, ...args: string[]) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { env: ENV });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(out))));
  });

const WRITES = [
  'label create',
  'issue create',
  'issue pin',
  'issue edit',
  'issue comment',
  'pr create',
  'pr edit',
];
const writesOf = (calls: string[][]) =>
  calls.filter((call) => WRITES.includes(call.slice(0, 2).join(' ')));

const plistOf = (agents: string, name: string) =>
  join(agents, `com.${userInfo().username}.conductor.${name}.plist`);

/** Every file under `dir`, but the token's own and git's objects, as text. */
const filesUnder = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (
      !entry.isFile() ||
      path.includes('/.git/objects/') ||
      path.endsWith('.sandcastle/.env') ||
      entry.name === 'terminal'
    )
      continue;
    out.push(await readFile(path, 'latin1'));
  }
  return out;
};

const DEFAULT_CLONE = (at: Place) => join(at.home, '.conductor/clones/demo');
const env = (at: Place) => tokenFile(DEFAULT_CLONE(at));

describe('conductor init (#50)', { timeout: INIT_TIMEOUT_MS }, () => {
  it('makes a new repository a project: the JSON, both clones, the token, the labels, the plist unloaded', async () => {
    const at = await place();

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const clonePath = DEFAULT_CLONE(at);
    const config = await loadConfig(join(at.projects, 'demo.json'), at.home);
    const { issues, labels } = await at.ghState();
    expect(issues).toEqual([expect.objectContaining({ number: 1, isPinned: true })]);
    expect(config).toEqual({
      name: 'demo',
      tracker: { kind: 'github', repo: 'owner/demo' },
      clonePath,
      baseBranch: 'main',
      branchPrefix: 'agent/',
      readyLabel: 'ready-for-agent',
      maxParallelTickets: 1,
      pinnedIssue: 1,
      trustedAuthors: [LOGIN],
      githubApp: { appId: APP_ID, privateKeyPath: at.keyPath },
      notify: LOGIN,
      policyPath: '.conductor/policy.json',
      agent: STARTER_AGENT,
    });
    const written = JSON.parse(await readFile(join(at.projects, 'demo.json'), 'utf8'));
    for (const key of ['services', 'screenWalk', 'gitHooksInstall'])
      expect(written).not.toHaveProperty(key);

    // The clone, and the trusted clone as the Conductor makes it, both of origin.
    expect(await git(clonePath, 'remote', 'get-url', 'origin')).toBe(at.fixture.origin);
    expect(await git(trustedCloneDir(clonePath), 'rev-parse', 'refs/remotes/origin/main')).toBe(
      await at.fixture.git('rev-parse', 'origin/main'),
    );
    await expect(git(clonePath, 'check-ignore', '.sandcastle/.env')).resolves.toBe(
      '.sandcastle/.env',
    );

    expect((await stat(env(at))).mode & 0o777).toBe(0o600);
    expect(await readFile(env(at), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
    expect(await at.claudeCalls()).toEqual([['setup-token']]);

    expect(labels).toEqual([
      { name: 'bug', color: 'd73a4a', description: '' },
      ...projectLabels('ready-for-agent'),
    ]);

    // The job runs the installed conductor on the JSON outside any checkout (#69).
    const plist = await readFile(plistOf(at.agents, 'demo'), 'utf8');
    expect(plist).toContain(
      [
        '<key>ProgramArguments</key>',
        '  <array>',
        `    <string>${await realpath(join(at.root, 'bin', 'conductor'))}</string>`,
        '    <string>tick</string>',
        `    <string>${join(at.projects, 'demo.json')}</string>`,
        '  </array>',
      ].join('\n'),
    );
    expect(plist).not.toContain('src/main.ts');
    expect(plist).not.toContain(ROOT);
    expect(plist).toContain('<key>StartInterval</key>');
    expect(plist).toContain(`<string>${join(at.home, 'Library/Logs/conductor/demo.log')}</string>`);
    expect(existsSync(join(at.home, 'Library/Logs/conductor'))).toBe(true);
    // Only the doctor asked launchctl, and only to read: nothing loaded the job.
    expect((await lines(join(at.root, 'launchctl-calls'))).map((call) => call.slice(0, 2))).toEqual(
      [['print', `gui/${process.getuid?.()}/com.${userInfo().username}.conductor.demo`]],
    );
    expect(result.stdout).toContain(
      `launchctl bootstrap gui/$(id -u) ${plistOf(at.agents, 'demo')}`,
    );
  });

  it('creates no label GitHub has with other capitals (jhancarlosmj/conductor#65)', async () => {
    const at = await place();
    const statePath = join(at.root, 'gh-state.json');
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    state.labels.push({ name: 'Ready-For-Agent', color: '000000', description: 'de la persona' });
    await writeFile(statePath, JSON.stringify(state));

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.stderr).toBe('');
    const created = writesOf(await at.ghCalls())
      .filter((call) => call.slice(0, 2).join(' ') === 'label create')
      .map((call) => call[2]);
    expect(created).toContain('agent:review');
    expect(created).not.toContain('ready-for-agent');
  });

  it('creates the triage labels a repository lacks, spec and needs-triage among them, and leaves those it has (#56)', async () => {
    const at = await place();
    const statePath = join(at.root, 'gh-state.json');
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    const own = [
      { name: 'ready-for-human', color: '000000', description: 'de la persona' },
      { name: 'needs-info', color: 'ffffff', description: 'falta información' },
    ];
    state.labels.push(...own);
    await writeFile(statePath, JSON.stringify(state));

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const { labels } = await at.ghState();
    expect(labels.find((label) => label.name === 'spec')).toMatchObject({
      color: expect.stringMatching(/^[0-9a-f]{6}$/),
      description: expect.stringContaining('Conductor'),
    });
    expect(labels.find((label) => label.name === 'needs-triage')).toMatchObject({
      color: expect.stringMatching(/^[0-9a-f]{6}$/),
      description: expect.stringContaining('Conductor'),
    });
    for (const label of own) expect(labels.filter((l) => l.name === label.name)).toEqual([label]);
    const created = writesOf(await at.ghCalls())
      .filter((call) => call.slice(0, 2).join(' ') === 'label create')
      .map((call) => call[2]);
    expect(created).toContain('spec');
    expect(created).toContain('needs-triage');
    expect(created).not.toContain('ready-for-human');
    expect(created).not.toContain('needs-info');
  });

  it('ends with the doctor, which finds every piece in place and the job not yet loaded', async () => {
    const at = await place();

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.code).toBe(0);
    const doctor = result.stdout.slice(result.stdout.indexOf('- Ejecuto el doctor.'));
    expect(doctor).toContain(`✓ ${join(at.projects, 'demo.json')} carga.`);
    expect(doctor).toContain(
      '✓ owner/demo tiene las etiquetas del Conductor y el issue fijado #1.',
    );
    expect(doctor).toContain('· El job de launchd está escrito');
    expect(doctor).toContain('✓ Un tick en seco termina.');
    expect(doctor).toContain('demo (owner/demo): tick en seco, no escribe nada.');
    expect(doctor).toContain('Todo en orden.');
    expect(doctor).not.toContain(TOKEN);
  });

  it('never calls Orca, nor does the doctor or its dry run, with an orca on the PATH (#74)', async () => {
    const at = await place();
    const orcaCalls = await standInOrca(join(at.root, 'bin'));

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('✓ Un tick en seco termina.');
    expect(await orcaCalls()).toEqual([]);
  });

  it('names the file a conductor on PATH links to, so the job never runs a link that moves (#68)', async () => {
    const at = await place();
    const real = join(at.root, 'lib', 'conductor', 'cli.js');
    await mkdir(dirname(real), { recursive: true });
    await writeFile(real, await readFile(join(at.root, 'bin', 'conductor')));
    await chmod(real, 0o755);
    await rm(join(at.root, 'bin', 'conductor'));
    await symlink(real, join(at.root, 'bin', 'conductor'));

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.code).toBe(0);
    const plist = await readFile(plistOf(at.agents, 'demo'), 'utf8');
    expect(plist).toContain(
      `    <string>${await realpath(real)}</string>\n    <string>tick</string>`,
    );
  });

  it('skips a conductor on PATH that it may not run, as a shell does (#68)', async () => {
    const at = await place();
    const first = join(at.root, 'first');
    await mkdir(first);
    await writeFile(join(first, 'conductor'), 'not runnable\n', { mode: 0o644 });

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`, {
      PATH: `${first}:${at.env['PATH'] ?? ''}`,
    });

    expect(result.code).toBe(0);
    const plist = await readFile(plistOf(at.agents, 'demo'), 'utf8');
    expect(plist).toContain(
      `<string>${await realpath(join(at.root, 'bin', 'conductor'))}</string>`,
    );
    expect(plist).not.toContain(first);
  });

  it("refuses npx's conductor, whose cache npm clears, and writes nothing, there nor here (#68)", async () => {
    const at = await place();
    const npx = join(at.home, '.npm', '_npx', '1a2b3c', 'node_modules', '.bin');
    await mkdir(npx, { recursive: true });
    await script(npx, 'conductor', FAKE_CONDUCTOR);

    const result = await at.run(['owner/demo'], 'sí\n', { PATH: `${npx}:${at.env['PATH'] ?? ''}` });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('npx');
    expect(result.stderr).toContain('npm i -g @jhancarlosmj/conductor');
    expect(writesOf(await at.ghCalls())).toEqual([]);
    expect(await readdir(at.projects)).toEqual([]);
    expect(existsSync(at.agents)).toBe(false);
  });

  it('reads a relative --projects-dir from the folder it runs in, and names it whole in the job (#68)', async () => {
    const at = await place();
    // As the process sees the folder it runs in: with every link resolved.
    const projects = join(await realpath(at.root), 'mine');

    const result = await at.run(
      ['owner/demo'],
      `sí\n${TOKEN}\n`,
      {},
      {
        cwd: at.root,
        projectsDir: 'mine',
      },
    );

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(existsSync(join(projects, 'demo.json'))).toBe(true);
    const plist = await readFile(plistOf(at.agents, 'demo'), 'utf8');
    expect(plist).toContain(
      `    <string>tick</string>\n    <string>${join(projects, 'demo.json')}</string>`,
    );
  });

  it('starts the agent as projects/example.json does, which the package does not carry (#68)', async () => {
    const example = JSON.parse(await readFile(join(ROOT, 'projects/example.json'), 'utf8'));

    expect(example.agent).toEqual(STARTER_AGENT);
  });

  it("in a checkout with no conductor installed, the job runs the checkout's own bin/conductor, and the doctor passes (#68)", async () => {
    const at = await place();
    await rm(join(at.root, 'bin', 'conductor'));

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const plist = await readFile(plistOf(at.agents, 'demo'), 'utf8');
    expect(plist).toContain(
      [
        '<key>ProgramArguments</key>',
        '  <array>',
        `    <string>${join(ROOT, 'bin', 'conductor')}</string>`,
        '    <string>tick</string>',
        `    <string>${join(at.projects, 'demo.json')}</string>`,
        '  </array>',
      ].join('\n'),
    );
    const doctor = result.stdout.slice(result.stdout.indexOf('- Ejecuto el doctor.'));
    expect(doctor).toContain('✓ Un tick en seco termina.');
    expect(doctor).toContain('Todo en orden.');
  });

  it('shows what it will create on GitHub, and writes nothing there nor here without a «sí»', async () => {
    const at = await place();

    const result = await at.run(['owner/demo'], 'no\n');

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('la etiqueta ready-for-agent');
    expect(result.stdout).toContain('el issue fijado');
    expect(result.stdout).toContain('No escribo nada en GitHub');
    expect(writesOf(await at.ghCalls())).toEqual([]);
    expect(existsSync(join(at.projects, 'demo.json'))).toBe(false);
    expect(existsSync(DEFAULT_CLONE(at))).toBe(false);
  });

  it('takes a flag for each value it deduces, and --yes skips the question of GitHub', async () => {
    const at = await place();
    const clonePath = join(at.root, 'elsewhere/demo-clone');

    const result = await at.run(
      [
        'owner/demo',
        '--yes',
        '--name',
        'demo-two',
        '--clone-path',
        clonePath,
        '--ready-label',
        'agent-ready',
        '--branch-prefix',
        'bot/',
        '--max-parallel-tickets',
        '3',
        '--base-branch',
        'main',
      ],
      `${TOKEN}\n`,
    );

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await loadConfig(join(at.projects, 'demo-two.json'), at.home)).toMatchObject({
      name: 'demo-two',
      clonePath,
      readyLabel: 'agent-ready',
      branchPrefix: 'bot/',
      maxParallelTickets: 3,
    });
    expect((await at.ghState()).labels.map((l) => l.name)).toContain('agent-ready');
    expect(existsSync(plistOf(at.agents, 'demo-two'))).toBe(true);
  });

  it('a JSON already written wins: a flag that says otherwise stops it, and changes nothing', async () => {
    const at = await place();
    const clonePath = join(at.root, 'mine');
    expect((await at.run(['owner/demo', '--clone-path', clonePath], `sí\n${TOKEN}\n`)).code).toBe(
      0,
    );
    const before = await readFile(join(at.projects, 'demo.json'), 'utf8');

    const refused = await at.run(['owner/demo', '--branch-prefix', 'bot/']);
    const same = await at.run(['owner/demo', '--clone-path', clonePath]);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('branchPrefix');
    expect(refused.stderr).toContain('demo.json');
    expect(same.code).toBe(0);
    expect(await readFile(join(at.projects, 'demo.json'), 'utf8')).toBe(before);
  });
});

describe('conductor init, the clone (#50)', { timeout: INIT_TIMEOUT_MS }, () => {
  it('refuses a clone of another origin at the path, and leaves it as it is', async () => {
    const at = await place();
    const elsewhere = await GitFixture.create({ 'other.md': 'x\n' }, 'main');
    removeLater(dirname(elsewhere.origin));

    const result = await at.run(['owner/demo', '--clone-path', elsewhere.clone], 'sí\n');

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`es un clon de ${elsewhere.origin}`);
    expect(await git(elsewhere.clone, 'remote', 'get-url', 'origin')).toBe(elsewhere.origin);
    expect(existsSync(tokenFile(elsewhere.clone))).toBe(false);
  });

  it('a run cut in the middle of the clone leaves no half clone, and the next run makes it at the path of the first', async () => {
    const at = await place();
    const clonePath = join(at.root, 'chosen/demo');

    const cut = await at.run(['owner/demo', '--clone-path', clonePath], 'sí\n', await cutGit(at));

    expect(cut.code).toBe(1);
    expect(existsSync(clonePath)).toBe(false);
    expect(await readdir(dirname(clonePath))).toEqual([]);
    // The JSON was written before the clone, so the next run needs no flag.
    expect((await loadConfig(join(at.projects, 'demo.json'), at.home)).clonePath).toBe(clonePath);

    const again = await at.run(['owner/demo'], `${TOKEN}\n`);

    expect(again.stderr).toBe('');
    expect(again.code).toBe(0);
    expect(await git(clonePath, 'remote', 'get-url', 'origin')).toBe(at.fixture.origin);
    expect(existsSync(DEFAULT_CLONE(at))).toBe(false);
    expect(await readFile(tokenFile(clonePath), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
  });

  it("adds GitHub's published SSH keys after a «sí» when the Mac does not know github.com (#77)", async () => {
    const at = await place();
    const known = join(at.home, '.ssh/known_hosts');
    await mkdir(dirname(known));
    await writeFile(known, 'example.com ssh-rsa AAAAkept');

    const result = await at.run(['owner/demo'], `sí\nsí\n${TOKEN}\n`, await sshGit(at));

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await readFile(known, 'utf8')).toBe(
      'example.com ssh-rsa AAAAkept\ngithub.com ssh-ed25519 AAAAdemoKey\ngithub.com ssh-rsa AAAAotherKey=\n',
    );
    expect(existsSync(join(DEFAULT_CLONE(at), '.git'))).toBe(true);
  });

  it('without a «sí» it leaves known_hosts alone and says how to accept the key', async () => {
    const at = await place();

    const result = await at.run(['owner/demo'], 'sí\nno\n', await sshGit(at));

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('ssh -T git@github.com');
    expect(existsSync(join(at.home, '.ssh'))).toBe(false);
    expect(existsSync(DEFAULT_CLONE(at))).toBe(false);
  });

  it('says how to keep the passphrase in the keychain when GitHub takes no SSH key (#77)', async () => {
    const at = await place();
    const refused = await sshGit(at, 'git@github.com: Permission denied (publickey).');
    await mkdir(join(at.home, '.ssh'));
    await writeFile(join(at.home, '.ssh', 'id_rsa'), 'key\n');

    const result = await at.run(['owner/demo'], 'sí\n', refused);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('ssh-add --apple-use-keychain ~/.ssh/id_rsa');
    expect(result.stderr).toContain('elegir HTTPS');
    expect(result.stdout).not.toContain('known_hosts');
    expect(existsSync(DEFAULT_CLONE(at))).toBe(false);
  });

  it('says how to give git the login of gh when it has none for HTTPS (#77)', async () => {
    const at = await place();
    const refused = await sshGit(
      at,
      'fatal: could not read Username: Device not configured',
      'https://github.com/owner/demo.git',
    );

    const result = await at.run(['owner/demo'], 'sí\n', refused);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('gh auth setup-git');
    expect(existsSync(DEFAULT_CLONE(at))).toBe(false);
  });

  it('never offers to add the keys when the host key it knows has changed', async () => {
    const at = await place();
    const changed = await sshGit(at, '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@');

    const result = await at.run(['owner/demo'], 'sí\nsí\n', changed);

    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('known_hosts');
    expect(existsSync(join(at.home, '.ssh'))).toBe(false);
  });

  it('run again after a cut on GitHub, it does only what was left, and a third run does nothing', async () => {
    const at = await place();
    const cut = await at.run(['owner/demo'], 'sí\n', { FAKE_GH_FAIL: 'issue create' });
    expect(cut.code).toBe(1);
    expect(existsSync(join(at.projects, 'demo.json'))).toBe(false);
    const before = (await at.ghCalls()).length;

    const again = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(again.stderr).toBe('');
    expect(again.code).toBe(0);
    expect(
      writesOf((await at.ghCalls()).slice(before)).map((c) => c.slice(0, 2).join(' ')),
    ).toEqual(['issue create', 'issue pin']);
    expect((await at.ghState()).labels).toHaveLength(1 + projectLabels().length);
    expect((await loadConfig(join(at.projects, 'demo.json'), at.home)).pinnedIssue).toBe(1);
    expect(existsSync(plistOf(at.agents, 'demo'))).toBe(true);
    // A mark in the clone tells whether a third run makes it again.
    await writeFile(join(DEFAULT_CLONE(at), '.git/kept'), '');

    const written = writesOf(await at.ghCalls()).length;
    const third = await at.run(['owner/demo']);
    expect(third.stderr).toBe('');
    expect(third.code).toBe(0);
    expect(third.stdout).not.toContain('¿');
    expect(writesOf(await at.ghCalls())).toHaveLength(written);
    expect(await at.claudeCalls()).toHaveLength(1);
    expect(existsSync(join(DEFAULT_CLONE(at), '.git/kept'))).toBe(true);
  });

  it('says so when the pinned issue of the JSON is closed', async () => {
    const at = await place();
    expect((await at.run(['owner/demo'], `sí\n${TOKEN}\n`)).code).toBe(0);
    const state = JSON.parse(await readFile(at.env['FAKE_GH_STATE'] ?? '', 'utf8'));
    state.issues[0].state = 'CLOSED';
    await writeFile(at.env['FAKE_GH_STATE'] ?? '', JSON.stringify(state));

    const before = writesOf(await at.ghCalls()).length;

    const result = await at.run(['owner/demo']);

    expect(result.stdout).toContain('El issue fijado #1 está cerrado');
    expect(writesOf(await at.ghCalls())).toHaveLength(before);
    // The doctor finds the same, and init fails with it.
    expect(result.stdout).toContain('Arreglo: gh issue reopen 1 -R owner/demo');
    expect(result.code).toBe(1);
  });
});

describe('conductor init, the token (#50)', { timeout: INIT_TIMEOUT_MS }, () => {
  it('takes the token the person pastes after claude setup-token, whole, though claude cut its line', async () => {
    const at = await place();

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.code).toBe(0);
    // claude spoke on the person's terminal itself, the token cut in two.
    expect(result.stdout).toContain(`${TOKEN.slice(0, 80)}\n${TOKEN.slice(80)}`);
    expect(result.stdout).toContain('Pega el token');
    expect(await readFile(env(at), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
  });

  it('refuses what is not a whole token, writes nothing, and does not print it', async () => {
    for (const pasted of [TOKEN.slice(0, 80), `${TOKEN.slice(0, 60)} ${TOKEN.slice(61)}`, 'x9Q']) {
      const at = await place();

      const result = await at.run(['owner/demo'], `sí\n${pasted}\n`, {
        FAKE_CLAUDE_TERMINAL: join(at.root, 'terminal'),
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('no tiene la forma de un token');
      expect(existsSync(env(at))).toBe(false);
      expect(result.stdout + result.stderr).not.toContain(pasted.slice(-20));
    }
  });

  it('--yes does not copy the token of another project: it asks, and --copy-token-from copies it', async () => {
    const at = await place();
    await otherProject(at);

    const asked = await at.run(['owner/demo', '--yes'], `no\n${TOKEN}\n`);

    expect(asked.code).toBe(0);
    expect(asked.stdout).toContain('¿Copio el token de Claude del proyecto other?');
    expect(await readFile(env(at), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);

    const second = await place();
    await otherProject(second);
    const copied = await second.run(['owner/demo', '--yes', '--copy-token-from', 'other']);

    expect(copied.stderr).toBe('');
    expect(copied.code).toBe(0);
    expect(copied.stdout).not.toContain('¿Copio');
    expect(await readFile(env(second), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${OTHER_TOKEN}\n`);
    expect((await stat(env(second))).mode & 0o777).toBe(0o600);
    expect(await second.claudeCalls()).toEqual([]);
    expect(copied.stdout + copied.stderr).not.toContain(OTHER_TOKEN);
  });

  it('offers the token of another project and copies it with 0600 on a «sí»', async () => {
    const at = await place();
    await otherProject(at);

    const result = await at.run(['owner/demo'], 'sí\nsí\n');

    expect(result.code).toBe(0);
    expect(await readFile(env(at), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${OTHER_TOKEN}\n`);
    expect((await stat(env(at))).mode & 0o777).toBe(0o600);
    expect(await at.claudeCalls()).toEqual([]);
    expect(result.stdout + result.stderr).not.toContain(OTHER_TOKEN);
  });

  it('puts a token file it finds open to others back to 0600, and says so', async () => {
    const at = await place();
    expect((await at.run(['owner/demo'], `sí\n${TOKEN}\n`)).code).toBe(0);
    await chmod(env(at), 0o644);

    const result = await at.run(['owner/demo']);

    expect(result.code).toBe(0);
    expect((await stat(env(at))).mode & 0o777).toBe(0o600);
    expect(result.stdout).toContain('0600');
    expect(await readFile(env(at), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
  });

  it('writes the token again over an empty file a cut left', async () => {
    const at = await place();
    await at.run(['owner/demo'], 'sí\n', { FAKE_CLAUDE_FAIL: '1' });
    await writeFile(env(at), '', { mode: 0o600 });

    const result = await at.run(['owner/demo'], `${TOKEN}\n`);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await readFile(env(at), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
    expect((await stat(env(at))).mode & 0o777).toBe(0o600);
  });

  it('on a terminal, echoes an answer but not the token pasted', async () => {
    const at = await place();
    const driver = join(at.root, 'terminal-driver.py');
    await writeFile(driver, PTY_DRIVER);
    const steps = [
      ['para seguir.', 'sí'],
      ['Pega el token', TOKEN],
    ];

    const result = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(
        '/usr/bin/python3',
        [
          '-I',
          driver,
          JSON.stringify(steps),
          process.execPath,
          join(ROOT, 'src/cli.ts'),
          'init',
          'owner/demo',
          '--app-id',
          String(APP_ID),
          '--private-key',
          at.keyPath,
          '--notify',
          LOGIN,
          '--projects-dir',
          at.projects,
          '--launch-agents',
          at.agents,
        ],
        { cwd: ROOT, env: { ...at.env, FAKE_CLAUDE_TERMINAL: join(at.root, 'terminal') } },
      );
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out }));
    });

    expect(result.code).toBe(0);
    expect(result.out).toMatch(/para seguir\. sí/);
    expect(result.out).not.toContain(TOKEN.slice(12, 40));
    expect(result.out).not.toContain(TOKEN.slice(-20));
    expect(await readFile(env(at), 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
  });

  it('never prints the token nor writes it anywhere but its own file, even when a step fails', async () => {
    const at = await place();
    const terminal = { FAKE_CLAUDE_TERMINAL: join(at.root, 'terminal') };

    const done = await at.run(['owner/demo'], `sí\n${TOKEN}\n`, terminal);
    expect(done.code).toBe(0);
    const failing = await place();
    const failed = await failing.run(['owner/demo'], `sí\n${TOKEN}\n`, {
      FAKE_CLAUDE_FAIL: '1',
      FAKE_CLAUDE_TERMINAL: join(failing.root, 'terminal'),
    });
    expect(failed.code).toBe(1);
    const copied = await place();
    await otherProject(copied);
    const copy = await copied.run(['owner/demo', '--copy-token-from', 'other'], 'sí\n');
    expect(copy.code).toBe(0);

    for (const { stdout, stderr } of [done, failed, copy]) {
      for (const secret of [TOKEN, OTHER_TOKEN]) {
        expect(stdout + stderr).not.toContain(secret.slice(12, 60));
        expect(stdout + stderr).not.toContain(secret.slice(60));
      }
    }
    for (const root of [at.root, failing.root, copied.root]) {
      for (const text of await filesUnder(root)) {
        expect(text).not.toContain(TOKEN.slice(12, 60));
        // The other project's own file holds its token; no other file does.
        if (!text.startsWith('CLAUDE_CODE_OAUTH_TOKEN=')) {
          expect(text).not.toContain(OTHER_TOKEN.slice(12, 60));
        }
      }
    }
  });
});

/** The starter policy's templates, as the checkout keeps them (#70). */
const template = (name: string) => readFile(join(ROOT, 'templates/starter-policy', name), 'utf8');

/** The branches of origin, the stand-in GitHub's repository. */
const branchesOf = async (at: Place) =>
  (await git(at.fixture.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'))
    .split('\n')
    .filter(Boolean);

describe('the starter policy init proposes (#70)', { timeout: INIT_TIMEOUT_MS }, () => {
  it('with no policy on the base, opens a pull request from a branch of its own with the policy and its reviewer, which src/policy.ts loads', async () => {
    const at = await place({ policy: false });

    const result = await at.run(['owner/demo'], `sí\nsí\n${TOKEN}\n`);

    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('.conductor/policy.json');
    expect(result.stdout).toContain('.claude/reviewers/release-reviewer.md');
    const { pulls } = await at.ghState();
    expect(pulls).toEqual([
      expect.objectContaining({
        number: 2,
        headRefName: STARTER_BRANCH,
        baseRefName: 'main',
        state: 'OPEN',
      }),
    ]);
    const creates = (await at.ghCalls()).filter(
      (call) => call.slice(0, 2).join(' ') === 'pr create',
    );
    expect(creates).toHaveLength(1);
    expect(creates[0]).toEqual(expect.arrayContaining(['-R', 'owner/demo']));

    // One commit on top of the base, with the two files and nothing else.
    const origin = at.fixture.origin;
    expect(await git(origin, 'rev-parse', `${STARTER_BRANCH}^`)).toBe(
      await git(origin, 'rev-parse', 'main'),
    );
    expect(
      (await git(origin, 'diff', '--name-only', 'main', STARTER_BRANCH)).split('\n').sort(),
    ).toEqual(['.claude/reviewers/release-reviewer.md', '.conductor/policy.json']);
    const policyText = await git(origin, 'show', `${STARTER_BRANCH}:.conductor/policy.json`);
    expect(`${policyText}\n`).toBe(await template('policy.json'));
    const policy = parsePolicy(policyText);
    expect(policy.protectedPaths).toEqual(['.conductor/**', '.claude/**', '.github/**']);
    expect(policy.verdictReviewer.prompt).toBe('.claude/reviewers/release-reviewer.md');
    expect(
      `${await git(origin, 'show', `${STARTER_BRANCH}:${policy.verdictReviewer.prompt}`)}\n`,
    ).toBe(await template('release-reviewer.md'));

    // Until it is merged the project has no policy: the doctor says so, and names the pull
    // request. That is the one failure left, so init ends well, and says what is left.
    const doctor = result.stdout.slice(result.stdout.indexOf('- Ejecuto el doctor.'));
    expect(doctor).toContain('✗ owner/demo no tiene política');
    expect(doctor).toContain(pulls[0]?.url);
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split('\n').at(-1)).toBe(
      `Falta mezclar la PR de la política inicial: ${pulls[0]?.url}`,
    );
  });

  it('with a policy on the base, proposes nothing and opens nothing', async () => {
    const at = await place();

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('- origin/main ya tiene la política .conductor/policy.json.');
    expect(result.stdout).not.toContain('política inicial');
    expect((await at.ghState()).pulls).toEqual([]);
    expect(await branchesOf(at)).toEqual(['main']);
  });

  it("makes the Conductor's own repository a project with its own policy and one ticket at a time (#75)", async () => {
    const own = ['.conductor/policy.json', '.claude/reviewers/release-reviewer.md'];
    const base = Object.fromEntries(
      await Promise.all(own.map(async (path) => [path, await readFile(join(ROOT, path), 'utf8')])),
    );
    const at = await place({ base });

    const result = await at.run(['owner/demo'], `sí\n${TOKEN}\n`);

    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('- origin/main ya tiene la política .conductor/policy.json.');
    expect((await at.ghState()).pulls).toEqual([]);
    const config = await loadConfig(join(at.projects, 'demo.json'), at.home);
    expect(config.maxParallelTickets).toBe(1);
    expect(config.policyPath).toBe('.conductor/policy.json');
  });

  it('with the pull request already open, opens no other and pushes nothing', async () => {
    const at = await place({ policy: false });
    expect((await at.run(['owner/demo'], `sí\nsí\n${TOKEN}\n`)).code).toBe(0);
    const tip = await git(at.fixture.origin, 'rev-parse', STARTER_BRANCH);
    const before = (await at.ghCalls()).length;

    const again = await at.run(['owner/demo'], '');

    expect(again.code).toBe(0);
    const { pulls } = await at.ghState();
    expect(pulls).toHaveLength(1);
    expect(again.stdout).toContain(
      `- La PR de la política inicial ya está abierta: ${pulls[0]?.url}`,
    );
    expect(writesOf((await at.ghCalls()).slice(before))).toEqual([]);
    expect(await git(at.fixture.origin, 'rev-parse', STARTER_BRANCH)).toBe(tip);
  });

  it('without a «sí», writes nothing on GitHub: no branch, no pull request', async () => {
    const at = await place({ policy: false });

    const result = await at.run(['owner/demo'], `sí\nno\n${TOKEN}\n`);

    expect(result.stdout).toContain('¿Abro la PR de la política inicial?');
    expect(result.stdout).toContain('No abro la PR de la política inicial');
    expect((await at.ghState()).pulls).toEqual([]);
    expect((await at.ghCalls()).filter((call) => call[0] === 'pr' && call[1] !== 'list')).toEqual(
      [],
    );
    expect(await branchesOf(at)).toEqual(['main']);
    // The rest is done all the same, and the doctor says the project has no policy.
    expect(existsSync(env(at))).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('✗ owner/demo no tiene política');
  });

  it('ends with 1 when the doctor fails on more than the policy awaiting its pull request', async () => {
    const at = await place({ policy: false });
    const clonePath = join(at.root, 'clone');

    const result = await at.run(['owner/demo', '--clone-path', clonePath], `sí\nsí\n${TOKEN}\n`, {
      FAKE_GH_FAIL: 'issue list',
    });

    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('Falta mezclar la PR');
  });

  it('refuses a base branch that is the branch of the starter policy, which its push would move unreviewed', async () => {
    const at = await place({ policy: false });
    const main = await at.fixture.git('rev-parse', 'origin/main');
    await at.fixture.git('push', '--quiet', 'origin', `${main}:refs/heads/${STARTER_BRANCH}`);

    const result = await at.run(
      ['owner/demo', '--base-branch', STARTER_BRANCH],
      `sí\nsí\n${TOKEN}\n`,
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`la rama base es ${STARTER_BRANCH}`);
    expect(result.stdout).not.toContain('¿Abro la PR de la política inicial?');
    expect(await git(at.fixture.origin, 'rev-parse', STARTER_BRANCH)).toBe(main);
    expect((await at.ghState()).pulls).toEqual([]);
  });

  it('--yes answers its question too, as one more write on GitHub', async () => {
    const at = await place({ policy: false });

    const result = await at.run(['owner/demo', '--yes'], `${TOKEN}\n`);

    expect(result.stdout).not.toContain('¿Abro la PR de la política inicial?');
    expect((await at.ghState()).pulls).toHaveLength(1);
  });

  it('pushes its branch again over one a cut run left with no pull request', async () => {
    const at = await place({ policy: false });
    const stale = await at.fixture.commit('origin/main', { 'stale.txt': 'left\n' });
    await at.fixture.git('push', '--quiet', 'origin', `${stale}:refs/heads/${STARTER_BRANCH}`);

    await at.run(['owner/demo'], `sí\nsí\n${TOKEN}\n`);

    expect((await at.ghState()).pulls).toHaveLength(1);
    expect(
      (await git(at.fixture.origin, 'diff', '--name-only', 'main', STARTER_BRANCH))
        .split('\n')
        .sort(),
    ).toEqual(['.claude/reviewers/release-reviewer.md', '.conductor/policy.json']);
  });
});

describe(
  'conductor init, the GitHub App and the notified person (#62)',
  { timeout: INIT_TIMEOUT_MS },
  () => {
    it("asks for the App's id, its key and the login to mention, before any write, and the doctor passes with them", async () => {
      const at = await place();

      const result = await at.run(
        ['owner/demo'],
        `${APP_ID}\n${at.keyPath}\nsomeone\nsí\n${TOKEN}\n`,
        {},
        { appFlags: false },
      );

      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Id de la GitHub App del Conductor');
      expect(result.stdout.indexOf('Id de la GitHub App')).toBeLessThan(
        result.stdout.indexOf('¿Lo creo en GitHub?'),
      );
      expect(await loadConfig(join(at.projects, 'demo.json'), at.home)).toMatchObject({
        githubApp: { appId: APP_ID, privateKeyPath: at.keyPath },
        notify: 'someone',
        trustedAuthors: [LOGIN],
      });
      const doctor = result.stdout.slice(result.stdout.indexOf('- Ejecuto el doctor.'));
      expect(doctor).toContain('✓ La App conductor-demo[bot]');
      expect(doctor).toContain('Todo en orden.');
    });

    it("offers the key in the home's .conductor/ and the person's own login, which an empty answer takes", async () => {
      const at = await place();

      const result = await at.run(
        ['owner/demo'],
        `${APP_ID}\n\n\nsí\n${TOKEN}\n`,
        {},
        { appFlags: false },
      );

      expect(result.code).toBe(0);
      // As init says every path under the home.
      expect(result.stdout).toContain('[~/.conductor/github-app-owner.pem]');
      expect(result.stdout).toContain(`[${LOGIN}]`);
      expect(await loadConfig(join(at.projects, 'demo.json'), at.home)).toMatchObject({
        githubApp: { appId: APP_ID, privateKeyPath: at.keyPath },
        notify: LOGIN,
      });
    });

    it.each([
      ['no id', '\n'],
      ['an id that is not a number', 'abc\n'],
      ['a relative key path', `${APP_ID}\nkeys/app.pem\n`],
      ['a login with an @', `${APP_ID}\n\n@octo\n`],
      ['a key outside ~/.conductor/', `${APP_ID}\n/tmp/app.pem\n`],
    ])('stops on %s, and writes nothing there nor here', async (_, answers) => {
      const at = await place();

      const result = await at.run(['owner/demo'], answers, {}, { appFlags: false });

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(
        /init se paró: .*(id de la GitHub App|ruta absoluta|login de GitHub|~\/\.conductor\/)/,
      );
      expect(writesOf(await at.ghCalls())).toEqual([]);
      expect(existsSync(join(at.projects, 'demo.json'))).toBe(false);
    });

    it('adds the App and the notified person to a JSON written before them, keeping the rest of it', async () => {
      const at = await place();
      expect((await at.run(['owner/demo'], `sí\n${TOKEN}\n`)).code).toBe(0);
      const path = join(at.projects, 'demo.json');
      const before = JSON.parse(await readFile(path, 'utf8'));
      delete before.githubApp;
      delete before.notify;
      await writeFile(path, `${JSON.stringify({ ...before, maxParallelTickets: 2 }, null, 2)}\n`);

      const result = await at.run(['owner/demo'], `${APP_ID}\n\n\n`, {}, { appFlags: false });

      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`- ${path}: le añado githubApp y notify.`);
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
        ...before,
        maxParallelTickets: 2,
        githubApp: { appId: APP_ID, privateKeyPath: at.keyPath },
        notify: LOGIN,
      });
    });

    it('a JSON already written wins over a flag for the App that says otherwise', async () => {
      const at = await place();
      expect((await at.run(['owner/demo'], `sí\n${TOKEN}\n`)).code).toBe(0);
      const before = await readFile(join(at.projects, 'demo.json'), 'utf8');

      const refused = await at.run(
        ['owner/demo', '--app-id', '1', '--private-key', at.keyPath, '--notify', LOGIN],
        '',
        {},
        { appFlags: false },
      );

      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('githubApp.appId');
      expect(await readFile(join(at.projects, 'demo.json'), 'utf8')).toBe(before);
    });
  },
);

describe('the URL init clones from', () => {
  const gh = (protocols: Record<string, string>) => async (args: readonly string[]) => {
    if (args[0] === 'repo') {
      return JSON.stringify({
        name: 'conductor',
        defaultBranchRef: { name: 'main' },
        url: 'https://github.com/o/conductor',
        sshUrl: 'git@github.com:o/conductor.git',
      });
    }
    const host = args.includes('-h') ? args[args.indexOf('-h') + 1] : '';
    return `${protocols[host ?? ''] ?? ''}\n`;
  };

  it("is gh's protocol for the repository's host, over the global one", async () => {
    // gh auth login set ssh for github.com, and the global value stayed https.
    const repo = await readRepo(gh({ '': 'https', 'github.com': 'ssh' }), 'o/conductor');
    expect(repo.urls[0]).toBe('git@github.com:o/conductor.git');
  });

  it('is https when gh uses https for the host', async () => {
    const repo = await readRepo(gh({ '': 'ssh', 'github.com': 'https' }), 'o/conductor');
    expect(repo.urls[0]).toBe('https://github.com/o/conductor');
  });
});
