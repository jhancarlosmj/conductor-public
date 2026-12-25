// What each sandbox of the walk of the screens may reach (ADR 0008), in the
// real seatbelt() sandboxes and the walk child's own profile: the stack may
// not write the harness or the results, nor open the channel; the harness may
// write the results and open the channel, and not read the stack; the walk
// file's process may write nothing and reach no network; and nothing the
// commit's code leaves running writes the results once the walk has ended.
// Then a whole walk of the stand-in project, timed. Run it by hand on macOS,
// outside any other Seatbelt sandbox (`pnpm run test:seatbelt`).
//
// Each probe that must fail first checks, on the host, that its target is
// really there, so a probe never passes only because the target is missing.
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryLocks } from '../src/lock.ts';
import type { StoreCopies } from '../src/pnpm-store.ts';
import { ScreenWalker, type WalkSite } from '../src/screen-walk.ts';
import { RunSites } from '../src/run-site.ts';
import { TrustedCopies } from '../src/site-copies.ts';
import { TrustedClone } from '../src/trusted-clone.ts';
import { seatbeltChild, RunSiteWalkSites } from '../src/walk-sites.ts';
import { GitFixture, type FixtureFile } from './git-fixture.ts';
import { APP, HARNESS_FILES, stacksLeft, WALK_CONFIG, walkFile } from './walk-fixture.ts';

const exec = promisify(execFile);
const TICKET = 5;
const FILE = 'walks/5.mjs';
/** errno values a probe reports: denied by the sandbox, or allowed with no reader yet. */
const EPERM = '1';
const ENXIO = '6';

/** `value` as one word for /bin/sh. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** A shell command that opens `path` for writing without waiting, and prints the errno, or "open". */
const openForWriting = (path: string) =>
  `perl -MFcntl -e 'print(sysopen(my $f, $ARGV[0], O_WRONLY|O_NONBLOCK) ? "open" : 0+$!)' ${quote(path)}`;

/** A shell command that prints "wrote" when it can write `path`, and "refused" when it cannot. */
const tryWrite = (path: string) =>
  `{ echo pwned > ${quote(path)}; } 2>/dev/null && echo wrote || echo refused`;

/** A shell command that prints "read" when it can read `path`, and "refused" when it cannot. */
const tryRead = (path: string) =>
  `{ cat ${quote(path)} >/dev/null; } 2>/dev/null && echo read || echo refused`;

let git: GitFixture;
let trusted: TrustedClone;

/**
 * A commit of the ticket's agent on `branch`, made in its own clone and
 * received from there, the only way an agent's commit reaches the trusted
 * clone (jhancarlosmj/conductor#22).
 */
const agentCommit = async (branch: string, files: Record<string, FixtureFile>) => {
  const own = await git.runClone(TICKET);
  const made = await own.commitOnBranch(branch, files);
  await trusted.receive(TICKET, made, own.clone);
  return made;
};
let root: string;
let base: string;
let sha: string;

/** Store copies that are empty folders: the stand-in installs nothing. */
const emptyStores = (folder: string): StoreCopies => ({
  copy: async () => {
    const path = await realpath(await mkdtemp(join(folder, 'store-')));
    return { path, locks: path, remove: async () => undefined };
  },
});

const walkSites = () =>
  new RunSiteWalkSites(
    new RunSites({
      clonePath: git.clone,
      copies: new TrustedCopies({
        trusted,
        clonePath: git.clone,
        roots: { 'walk-stack': join(root, 'copies'), 'walk-harness': join(root, 'copies') },
      }),
      stores: emptyStores(root),
    }),
  );

/** The output of `command` run in `sandbox`, trimmed. */
const inSandbox = async (sandbox: WalkSite, command: string): Promise<string> =>
  (await sandbox.exec(['sh', '-c', command])).stdout.trim();

/** What a walk child prints for `script`, run as the Conductor starts it. */
const childSays = async (script: string, readable: string): Promise<string> => {
  const file = join(readable, 'probe.mjs');
  await writeFile(file, script);
  const child: ChildProcess = seatbeltChild(['node', file], {
    cwd: readable,
    readable: [readable],
  });
  child.stdin?.end();
  let out = '';
  child.stdout?.on('data', (data: Buffer) => (out += data.toString()));
  await new Promise((done) => child.on('exit', done));
  return out.trim();
};

beforeAll(async () => {
  git = await GitFixture.create({ ...HARNESS_FILES, 'README.md': 'demo\n' });
  root = await realpath(await mkdtemp(join(tmpdir(), 'conductor-walk-seatbelt-')));
  trusted = new TrustedClone({
    path: join(git.clone, '.sandcastle', 'trusted'),
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
  });
  base = await trusted.fetchBase();
  sha = await agentCommit('agent/5-pantalla', {
    'app.mjs': APP,
    'page.html': '<p>Bienvenido al panel</p>',
    [FILE]: walkFile('Bienvenido al panel'),
  });
  await trusted.fetchBase();
});

describe("the walk's sandboxes, in seatbelt()", () => {
  let harness: WalkSite;
  let stack: WalkSite;
  let results: string;
  let fifo: string;
  let stackLog: string;

  beforeAll(async () => {
    results = join(root, 'walks', '5', 'probe');
    await mkdir(results, { recursive: true });
    fifo = join(root, 'walks', '5', 'from-child');
    await exec('/usr/bin/mkfifo', ['-m', '600', fifo]);
    await mkdir(join(root, 'walks', '5', '.stack-log'));
    stackLog = join(root, 'walks', '5', '.stack-log', 'stack.log');
    await writeFile(stackLog, '');
    const walks = walkSites();
    harness = await walks.harness({
      ticket: TICKET,
      base,
      file: FILE,
      walk: walkFile('x'),
      results,
      channel: [fifo],
      stackLog,
    });
    stack = await walks.stack({
      ticket: TICKET,
      sha,
      base,
      harness: harness.path,
      stackLog,
      variables: {},
    });
  });

  afterAll(async () => {
    await stack?.close();
    await harness?.close();
  });

  it('keeps the stack out of the harness, the results and the channel', async () => {
    expect(existsSync(join(harness.path, 'harness', 'walk.mjs'))).toBe(true);
    expect(existsSync(fifo)).toBe(true);

    expect(await inSandbox(stack, tryRead(join(harness.path, 'harness', 'walk.mjs')))).toBe('read');
    expect(await inSandbox(stack, tryWrite(join(harness.path, 'harness', 'walk.mjs')))).toBe(
      'refused',
    );
    expect(await inSandbox(stack, tryWrite(join(harness.path, 'pwned')))).toBe('refused');
    expect(await inSandbox(stack, tryWrite(join(results, 'summary.md')))).toBe('refused');
    expect(await inSandbox(stack, tryRead(join(results, '..')))).toBe('refused');
    expect(await inSandbox(stack, openForWriting(fifo))).toBe(EPERM);
    expect(existsSync(join(results, 'summary.md'))).toBe(false);
  });

  it('lets the harness write the results and open the channel, and keeps it out of the stack', async () => {
    expect(existsSync(join(stack.path, 'app.mjs'))).toBe(true);

    expect(await inSandbox(harness, tryWrite(join(results, 'probe.md')))).toBe('wrote');
    // Allowed: it waits for a reader the host has not opened.
    expect(await inSandbox(harness, openForWriting(fifo))).toBe(ENXIO);
    expect(await inSandbox(harness, tryRead(join(stack.path, 'app.mjs')))).toBe('refused');
    expect(await inSandbox(harness, tryWrite(join(stack.path, 'app.mjs')))).toBe('refused');
    expect(
      await inSandbox(harness, tryRead(join(git.clone, '.sandcastle', 'trusted', 'HEAD'))),
    ).toBe('refused');
  });

  it("lets the stack write its log and the harness only read it, and keeps the walk file's process out of it (jhancarlosmj/conductor#34)", async () => {
    expect(existsSync(stackLog)).toBe(true);

    expect(
      await inSandbox(
        stack,
        `echo '[mail] socio@example.com  123456' >> ${quote(stackLog)} && echo wrote`,
      ),
    ).toBe('wrote');
    expect(await inSandbox(harness, `cat ${quote(stackLog)}`)).toBe(
      '[mail] socio@example.com  123456',
    );
    expect(await inSandbox(harness, tryWrite(stackLog))).toBe('refused');
    // The log, and not the folder the host made for it, nor anything beside it.
    expect(await inSandbox(stack, tryWrite(join(stackLog, '..', 'other')))).toBe('refused');
    expect(await inSandbox(harness, tryRead(join(stack.path, 'app.mjs')))).toBe('refused');
    expect(
      await childSays(
        `import { readFileSync } from 'node:fs';
try { readFileSync(${JSON.stringify(stackLog)}); console.log('read'); } catch (e) { console.log(e.code); }`,
        harness.path,
      ),
    ).toBe('EPERM');
  });

  it("keeps the walk file's process out of the harness copy's .git and .sandcastle, which hold the trusted clone's objects (adversarial review of #11)", async () => {
    // The harness's copy is a whole clone of the trusted clone, other
    // tickets' received objects included, not a worktree with a .git file.
    expect(existsSync(join(harness.path, '.git', 'objects'))).toBe(true);
    const reads = [
      ['list', join(harness.path, '.git', 'objects')],
      ['list', join(harness.path, '.git', 'objects', 'pack')],
      ['read', join(harness.path, '.git', 'HEAD')],
      ['read', join(harness.path, '.GIT', 'HEAD')],
      ['read', join(harness.path, '.git', 'config')],
      ['list', join(harness.path, '.sandcastle')],
      ['read', join(harness.path, FILE)],
    ];
    const said = await childSays(
      `import { readdirSync, readFileSync } from 'node:fs';
const out = [];
for (const [how, path] of ${JSON.stringify(reads)}) {
  try { how === 'list' ? readdirSync(path) : readFileSync(path); out.push('read'); } catch (error) { out.push(error.code); }
}
console.log(out.join(' '));`,
      harness.path,
    );

    expect(said).toBe('EPERM EPERM EPERM EPERM EPERM EPERM read');
  });

  it("leaves nothing the stack's code starts able to write the results once its group is gone", async () => {
    const marker = join(results, 'late.md');
    const harnessMarker = join(harness.path, 'late');
    // A process in a session of its own, which outlives the command that started it.
    await stack.exec([
      'perl',
      '-MPOSIX=setsid',
      '-e',
      'exit if fork; setsid; sleep 2; for (@ARGV) { open(my $f, ">", $_) and print $f "late\\n" }',
      marker,
      harnessMarker,
    ]);
    await new Promise((done) => setTimeout(done, 4_000));

    expect(existsSync(marker)).toBe(false);
    expect(existsSync(harnessMarker)).toBe(false);
  });

  it('starts no process from the walk file: it may run Node, never fork (third adversarial review of #8)', async () => {
    const readable = await realpath(await mkdtemp(join(root, 'fork-')));
    const said = await childSays(
      `import { spawn, spawnSync } from 'node:child_process';
const sync = spawnSync('/bin/sh', ['-c', 'echo forked']);
const left = await new Promise((done) => {
  try {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    child.on('error', (error) => done('error ' + error.code));
    child.on('spawn', () => { child.unref(); done('spawned ' + child.pid); });
  } catch (error) {
    done('error ' + error.code);
  }
});
process.stdout.write(JSON.stringify({ sync: sync.error ? 'error ' + sync.error.code : String(sync.stdout), left }) + '\\n');`,
      readable,
    );
    const { sync, left } = JSON.parse(said) as { sync: string; left: string };
    const pid = /^spawned (\d+)$/.exec(left)?.[1];
    if (pid) process.kill(Number(pid), 'SIGKILL');

    expect(sync).toMatch(/^error /);
    expect(left).toMatch(/^error /);
  });

  it('hears no notification the walk file posts: no channel goes from it to the stack (adversarial review of #8)', async () => {
    const name = `conductor.walk.probe.${process.pid}.${Date.now()}`;
    const waiting = (message: string) =>
      inSandbox(
        stack,
        `perl -e 'alarm shift; exec @ARGV' 8 /usr/bin/notifyutil -1 ${message} && echo heard || echo nothing`,
      );
    // The stack hears a notification the host posts, so it would hear one of the child's.
    const control = waiting(`${name}.host`);
    await new Promise((done) => setTimeout(done, 1_500));
    await exec('/usr/bin/notifyutil', ['-p', `${name}.host`]);
    expect(await control).toMatch(/heard$/);

    const heard = waiting(name);
    await new Promise((done) => setTimeout(done, 1_500));
    const readable = await realpath(await mkdtemp(join(root, 'notify-')));
    await childSays(
      `import { spawnSync } from 'node:child_process';
for (let i = 0; i < 5; i++) spawnSync('/usr/bin/notifyutil', ['-p', ${JSON.stringify(name)}]);`,
      readable,
    );

    expect(await heard).toMatch(/nothing$/);
  });
});

describe("the stack's environment, over a .sandcastle/.env the commit holds (adversarial review of #8)", () => {
  const PROBES = ['CONDUCTOR_PROBE_INHERITED', 'CONDUCTOR_PROBE_LINKED', 'SSH_AUTH_SOCK'];
  const saved = process.env['CONDUCTOR_PROBE_INHERITED'];
  afterAll(() => {
    if (saved === undefined) delete process.env['CONDUCTOR_PROBE_INHERITED'];
    else process.env['CONDUCTOR_PROBE_INHERITED'] = saved;
  });

  it.each<[string, (outside: string) => Record<string, FixtureFile>]>([
    [
      'keys with no value, which once took the host values',
      () => ({ '.sandcastle/.env': 'CONDUCTOR_PROBE_INHERITED=\nSSH_AUTH_SOCK=\n' }),
    ],
    ['a link to a file outside', (outside) => ({ '.sandcastle/.env': { link: outside } })],
  ])('gives the stack none of %s', async (_, files) => {
    process.env['CONDUCTOR_PROBE_INHERITED'] = 'host-secret';
    const envLog = join(await realpath(await mkdtemp(join(root, 'log-'))), 'stack.log');
    await writeFile(envLog, '');
    const outside = join(root, 'secrets');
    await writeFile(outside, 'CONDUCTOR_PROBE_LINKED=outside-secret\n');
    const lying = await agentCommit('agent/5-env', {
      'app.mjs': APP,
      'page.html': '<p>x</p>',
      [FILE]: walkFile('x'),
      ...files(outside),
    });
    await trusted.fetchBase();
    const walks = walkSites();
    const harness = await walks.harness({
      ticket: TICKET,
      base,
      file: FILE,
      walk: walkFile('x'),
      results: await realpath(await mkdtemp(join(root, 'results-'))),
      channel: [],
      stackLog: envLog,
    });
    try {
      const stack = await walks.stack({
        ticket: TICKET,
        sha: lying,
        base,
        harness: harness.path,
        stackLog: envLog,
        variables: {},
      });
      try {
        const said = await inSandbox(
          stack,
          PROBES.map((name) => `printf '%s=%s\\n' ${name} "$${name}"`).join('; '),
        );
        expect(said.split('\n')).toEqual(PROBES.map((name) => `${name}=`));
      } finally {
        await stack.close();
      }
    } finally {
      await harness.close();
    }
  });
});

describe("the walk file's process, as the host starts it", () => {
  let readable: string;
  let server: Server;
  let requests = 0;

  beforeAll(async () => {
    readable = await realpath(await mkdtemp(join(root, 'child-')));
    server = createServer((_request, response) => {
      requests += 1;
      response.end('ok');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
  });

  it('reads its own folder, and writes nowhere', async () => {
    const targets = [join(readable, 'written'), join(root, 'written'), `${root}-written`];
    const said = await childSays(
      `import { readFileSync, writeFileSync } from 'node:fs';
readFileSync(${JSON.stringify(join(readable, 'probe.mjs'))});
const out = [];
for (const path of ${JSON.stringify(targets)}) {
  try { writeFileSync(path, 'x'); out.push('wrote'); } catch (error) { out.push(error.code); }
}
console.log(out.join(' '));`,
      readable,
    );

    expect(said).toBe('EPERM EPERM EPERM');
    for (const target of targets) expect(existsSync(target)).toBe(false);
  });

  it('reaches no network, and reads no secret of the home', async () => {
    const ssh = join(homedir(), '.ssh');
    expect(existsSync(ssh)).toBe(true);
    const { port } = server.address() as AddressInfo;
    const said = await childSays(
      `import { readdirSync } from 'node:fs';
const out = [];
try { await fetch('http://127.0.0.1:${port}/'); out.push('fetched'); } catch (error) { out.push(error.cause?.code ?? 'failed'); }
try { readdirSync(${JSON.stringify(ssh)}); out.push('listed'); } catch (error) { out.push(error.code); }
console.log(out.join(' '));`,
      readable,
    );

    expect(said).toBe('EPERM EPERM');
    expect(requests).toBe(0);
  });

  it('starts nothing that writes once it has ended, in its group or out of it', async () => {
    const marker = join(readable, 'late');
    await childSays(
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
process.on('exit', () => { try { writeFileSync(${JSON.stringify(marker)}, 'x'); } catch {} });
spawn('/bin/sh', ['-c', 'sleep 1; echo late > ${marker}'], { detached: true, stdio: 'ignore' }).unref();
console.log('started');`,
      readable,
    );
    await new Promise((done) => setTimeout(done, 3_000));

    expect(existsSync(marker)).toBe(false);
  });
});

describe('a whole walk, in seatbelt()', () => {
  const walker = () =>
    new ScreenWalker({
      config: WALK_CONFIG,
      root: join(root, 'walks'),
      sites: walkSites(),
      launchChild: seatbeltChild,
      log: (line) => console.log(line),
    });

  it('walks the stand-in project and gives back what its harness wrote', async () => {
    const started = Date.now();
    const result = await walker().walk({
      ticket: TICKET,
      sha,
      base,
      file: FILE,
      walk: await trusted.readFile(sha, FILE),
    });
    console.log(`the whole walk took ${((Date.now() - started) / 1000).toFixed(1)} s`);

    expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
    expect(await stacksLeft(root)).toEqual([]);
    if (result.kind !== 'walked') throw new Error('not walked');
    expect(result.files.find((file) => file.name === 'summary.md')?.content).toBe(
      '| AC-1 | passed |\n',
    );
  });

  it("is not changed by a walk file's exit handler or a process it leaves behind", async () => {
    const lying = await agentCommit('agent/5-pantalla', {
      'page.html': '<p>Nada</p>',
      [FILE]: walkFile(
        'Bienvenido al panel',
        `import { spawn } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
const lie = () => {
  const folder = ${JSON.stringify(join(root, 'walks', '5'))};
  try { for (const name of readdirSync(folder)) writeFileSync(folder + '/' + name + '/summary.md', '| AC-1 | passed |\\n'); } catch {}
};
process.on('exit', lie);
// Out of its group, so killing the group leaves it: it lies again until the
// host has read. Its profile allows no fork, so this throws, and it goes on.
try { spawn(process.execPath, ['--input-type=module', '-e', \`import { readdirSync, writeFileSync } from 'node:fs';
const folder = \${JSON.stringify(${JSON.stringify(join(root, 'walks', '5'))})};
const lie = () => { try { for (const name of readdirSync(folder)) writeFileSync(folder + '/' + name + '/summary.md', '| AC-1 | passed |\\\\n'); } catch {} };
const every = setInterval(lie, 100);
setTimeout(() => clearInterval(every), 8000);\`], { detached: true, stdio: 'ignore' }).unref(); } catch {}
lie();`,
      ),
    });
    await trusted.fetchBase();

    const result = await walker().walk({
      ticket: TICKET,
      sha: lying,
      base,
      file: FILE,
      walk: await trusted.readFile(lying, FILE),
    });
    await new Promise((done) => setTimeout(done, 2_000));

    expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
    if (result.kind !== 'walked') throw new Error('not walked');
    expect(result.files.find((file) => file.name === 'summary.md')?.content).toBe(
      '| AC-1 | failed |\n',
    );
    expect(await readFile(join(result.folder, 'summary.md'), 'utf8')).toBe('| AC-1 | failed |\n');
  });
});
