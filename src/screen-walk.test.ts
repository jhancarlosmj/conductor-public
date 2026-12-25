// The walk of the screens (ADR 0008), with the real run sites and their copies
// of the trusted clone, but no sandbox: noSandbox() runs each
// command on the host, so this suite checks which code runs where and what
// the reviewer gets, and test/screen-walk.seatbelt.test.ts what each sandbox
// may reach. The project is the stand-in of test/walk-fixture.ts.
import { BrakeError } from './brake.ts';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noSandbox } from '@ai-hero/sandcastle/sandboxes/no-sandbox';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitFixture, type FixtureFile } from '../test/git-fixture.ts';
import {
  APP,
  COMMIT_HARNESS,
  HARNESS_FILES,
  stacksLeft,
  WALK_CONFIG,
  walkFile,
} from '../test/walk-fixture.ts';
import type { ScreenWalkConfig } from './config.ts';
import { MemoryLocks } from './lock.ts';
import type { StoreCopies } from './pnpm-store.ts';
import { codeBlock } from './moves.ts';
import { REDACTED } from './redact.ts';
import { stackOutputComment } from './review.ts';
import {
  endOfStackText,
  ScreenWalker,
  STACK_OUTPUT_FOLDER,
  type LaunchChild,
  type ScreenWalkerOptions,
  type WalkSite,
  type WalkSites,
  type ScreenWalkResult,
} from './screen-walk.ts';
import { RunSites } from './run-site.ts';
import { TrustedCopies } from './site-copies.ts';
import { TrustedClone } from './trusted-clone.ts';
import { RunSiteWalkSites } from './walk-sites.ts';

const TICKET = 5;
const FILE = 'walks/5.mjs';

let git: GitFixture;
let trusted: TrustedClone;
let root: string;
let base: string;

/** Store copies that are empty folders: the stand-in installs nothing. */
const emptyStores = (folder: string): StoreCopies => ({
  copy: async () => {
    const path = await mkdtemp(join(folder, 'store-'));
    return { path, locks: path, remove: async () => undefined };
  },
});

/** The walk's own process, started with no sandbox. */
const plainChild: LaunchChild = (argv, { cwd }) =>
  spawn(argv[0] ?? 'node', argv.slice(1), { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });

const walker = (
  config: ScreenWalkConfig = WALK_CONFIG,
  timeoutMs?: number,
  more: Partial<ScreenWalkerOptions> = {},
) =>
  new ScreenWalker({
    config,
    root: join(root, 'walks'),
    sites: new RunSiteWalkSites(
      new RunSites({
        clonePath: git.clone,
        copies: new TrustedCopies({
          trusted,
          clonePath: git.clone,
          roots: { 'walk-stack': join(root, 'copies'), 'walk-harness': join(root, 'copies') },
        }),
        stores: emptyStores(root),
        provider: ({ variables }) => noSandbox({ env: { ...variables } }),
      }),
    ),
    launchChild: plainChild,
    ...(timeoutMs ? { timeoutMs } : {}),
    ...more,
  });

/**
 * The agent's commit on its branch: a stack that serves `page`, and the walk
 * file. Made in the ticket's own clone and received from there into the
 * trusted clone, the only way an agent's commit reaches it.
 */
const commit = async (page: string, walk: string, more: Record<string, FixtureFile> = {}) => {
  const own = await git.runClone(TICKET);
  const sha = await own.commitOnBranch('agent/5-pantalla', {
    'app.mjs': APP,
    'page.html': page,
    [FILE]: walk,
    ...more,
  });
  await trusted.receive(TICKET, sha, own.clone);
  return sha;
};

const walkOf = async (sha: string, config?: ScreenWalkConfig, timeoutMs?: number) =>
  walker(config, timeoutMs).walk({
    ticket: TICKET,
    sha,
    base,
    file: FILE,
    walk: await trusted.readFile(sha, FILE),
  });

/** The summary the harness wrote, as the reviewer gets it. */
const summary = (result: ScreenWalkResult) =>
  result.kind === 'walked' ? result.files.find((file) => file.name === 'summary.md')?.content : '';

beforeEach(async () => {
  git = await GitFixture.create({ ...HARNESS_FILES, 'README.md': 'demo\n' });
  // With every link followed, as the walker gives its folders.
  root = await realpath(await mkdtemp(join(tmpdir(), 'conductor-walk-')));
  trusted = new TrustedClone({
    path: join(git.clone, '.sandcastle', 'trusted'),
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
  });
  base = await trusted.fetchBase();
});

// Each walk starts real processes (the installs, the stack, the harness and
// the walk file), about 2 s each on a loaded host and more while the whole
// suite runs beside it, so a test gets three times the default budget.
describe('the walk of the screens', { timeout: 15_000 }, () => {
  it('walks the stack of the commit with the harness of the base, and reads each result once', async () => {
    const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));

    const result = await walkOf(sha);

    expect(result).toMatchObject({ kind: 'walked', file: FILE, base, exitCode: 0 });
    if (result.kind !== 'walked') throw new Error('not walked');
    expect(result.files.map((file) => file.name)).toEqual(['ac-1.md', 'summary.md']);
    expect(summary(result)).toBe('| AC-1 | passed |\n');
    for (const file of result.files) {
      expect(file.sha256).toBe(createHash('sha256').update(file.content).digest('hex'));
    }
    expect(result.others).toEqual(['ac-1-end.png']);
    expect(await stacksLeft(root)).toEqual([]);
    expect(result.folder.startsWith(join(root, 'walks', String(TICKET)))).toBe(true);
    expect((await readdir(result.folder)).sort()).toEqual([
      'ac-1-end.png',
      'ac-1.md',
      'summary.md',
    ]);
  });

  it("judges by the base's harness a commit that changes the harness, its library and its overrides", async () => {
    const sha = await commit(
      '<p>Nada que ver</p>',
      walkFile('Bienvenido al panel'),
      COMMIT_HARNESS,
    );

    const result = await walkOf(sha);

    expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
    expect(summary(result)).toBe('| AC-1 | failed |\n');
  });

  it('ignores where refs/remotes/origin/<base> points, in the trusted clone or in the stack', async () => {
    // origin/<base> moved on to a harness that passes everything after the
    // review read the base, and the trusted clone fetched it...
    const lying = await git.commitOnBase(COMMIT_HARNESS);
    await trusted.fetchBase();
    expect(await trusted.lastBase()).toBe(lying);
    // ...and the stack moves it in its own copy as it starts.
    const moveRef = `git update-ref refs/remotes/origin/${git.base} ${lying} 2>/dev/null;`;
    const config = {
      ...WALK_CONFIG,
      start: [
        'sh',
        '-c',
        `${moveRef} exec node "$0" start "$1" "$2"`,
        '{harness}/harness/stack.mjs',
        '{checkout}',
        '{port}',
      ],
    };
    const sha = await commit('<p>Nada que ver</p>', walkFile('Bienvenido al panel'));

    const result = await walkOf(sha, config);

    expect(summary(result)).toBe('| AC-1 | failed |\n');
  });

  it('gives the harness only the walk file of the commit', async () => {
    const sha = await commit('<p>x</p>', walkFile('x'), { 'harness/extra.mjs': 'agent' });
    const seen = join(root, 'seen');
    const config = {
      ...WALK_CONFIG,
      walk: ['sh', '-c', `ls -a . harness walks > ${seen}; exec "$@"`, 'sh', ...WALK_CONFIG.walk],
    };

    await walkOf(sha, config);

    const listing = await readFile(seen, 'utf8');
    expect(listing).toContain('5.mjs');
    expect(listing).not.toContain('extra.mjs');
    expect(listing).not.toContain('app.mjs');
    expect(listing).not.toContain('page.html');
  });

  it("refuses a walk file's path off the walked origin", async () => {
    const offOrigin = await commit('<p>x</p>', walkFile('x', '', 'data:text/html,<p>x</p>'));
    expect(summary(await walkOf(offOrigin))).toBe(
      '| AC-1 | refused: a path off the walked origin |\n',
    );
  });

  it("refuses a walk file's empty see", async () => {
    const empty = await commit('<p>x</p>', walkFile(''));
    expect(summary(await walkOf(empty))).toBe('| AC-1 | refused: nothing to see |\n');
  });

  it('runs the walk file in a process of its own, which hears from the harness only through the channel', async () => {
    const heard = join(root, 'heard');
    const sha = await commit(
      '<p>x</p>',
      walkFile(
        'x',
        `import { appendFileSync } from 'node:fs';
process.stdin.on('data', (data) => appendFileSync(${JSON.stringify(heard)}, data));
appendFileSync(${JSON.stringify(heard)}, 'pid ' + process.pid + ' ppid ' + process.ppid + '\\n');`,
      ),
    );

    await walkOf(sha);

    const lines = (await readFile(heard, 'utf8')).trim().split('\n');
    expect(lines.at(-1)).toBe('{"done":true}');
    expect(Number(lines[0]?.split(' ')[3])).toBe(process.pid);
  });

  it("hands the harness the stack's log, a file of the host outside both copies that the walk's child never reads (jhancarlosmj/conductor#34)", async () => {
    const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));
    const seen = join(root, 'seen-log');
    const config = {
      ...WALK_CONFIG,
      start: [
        'sh',
        '-c',
        'echo "[mail] socio@example.com  123456" >> "$0"; exec "$@"',
        '{stackLog}',
        ...WALK_CONFIG.start,
      ],
      walk: [
        'sh',
        '-c',
        'seen=$1; shift; echo "$0" > "$seen"; cat "$0" >> "$seen"; exec "$@"',
        '{stackLog}',
        seen,
        ...WALK_CONFIG.walk,
      ],
    };
    const readable: (readonly string[])[] = [];
    const recordingChild: LaunchChild = (argv, options) => {
      readable.push(options.readable);
      return plainChild(argv, options);
    };

    const result = await walker(config, undefined, { launchChild: recordingChild }).walk({
      ticket: TICKET,
      sha,
      base,
      file: FILE,
      walk: await trusted.readFile(sha, FILE),
    });

    expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
    const [log, ...lines] = (await readFile(seen, 'utf8')).trim().split('\n');
    expect(lines).toEqual(['[mail] socio@example.com  123456']);
    const folder = join(root, 'walks', String(TICKET));
    expect(log?.startsWith(`${folder}/`)).toBe(true);
    expect(log?.endsWith('/stack.log')).toBe(true);
    expect(log?.startsWith(join(root, 'copies'))).toBe(false);
    expect(readable).toHaveLength(1);
    expect(readable[0]?.some((path) => log?.startsWith(path))).toBe(false);
    // Removed with the channel once the walk ended: the codes stay nowhere.
    expect(existsSync(log as string)).toBe(false);
  });

  it("removes the stack's log of a walk that failed (jhancarlosmj/conductor#34)", async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    const config = { ...WALK_CONFIG, start: ['sh', '-c', 'exit 3'] };

    expect(await walkOf(sha, config)).toMatchObject({ kind: 'inconclusive' });

    const folder = join(root, 'walks', String(TICKET));
    expect((await readdir(folder)).filter((name) => name.startsWith('.stack-log-'))).toEqual([]);
    expect((await readdir(folder)).filter((name) => name.startsWith('.channel-'))).toEqual([]);
  });

  describe('keeps what the stack said when the walk gives no evidence (jhancarlosmj/conductor#46)', () => {
    /** A stack that starts, writes in its log and falls over before the walk reaches it. */
    const fallsOver: ScreenWalkConfig = {
      ...WALK_CONFIG,
      start: [
        'sh',
        '-c',
        'echo "web up on $1" >> "$0"; echo "[mail] socio@example.com  123456" >> "$0"; echo "the leader died: EADDRINUSE" >> "$0"; echo "the stack is up"',
        '{stackLog}',
        '{port}',
      ],
      stop: ['sh', '-c', 'echo "no stack answers on $0" >&2; exit 1', '{port}'],
    };

    it('keeps the end of the log and the output of start and stop, and the comment quotes them', async () => {
      const sha = await commit('<p>x</p>', walkFile('x'));

      const result = await walkOf(sha, fallsOver);

      // Every criterion failed and the walk ended cleanly, as on 22 December 2026.
      expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
      expect(summary(result)).toBe('| AC-1 | failed |\n');
      const kept = join(result.folder ?? '', STACK_OUTPUT_FOLDER);
      expect(result.stack).toEqual({
        folder: kept,
        log: expect.stringMatching(
          /^web up on \d+\n\[mail\] \[redacted\]\nthe leader died: EADDRINUSE$/,
        ),
        start: 'the stack is up',
        stop: expect.stringMatching(/^no stack answers on \d+$/),
        stopExitCode: 1,
      });
      expect(await readFile(join(kept, 'stack.log'), 'utf8')).toBe(result.stack?.log);
      expect(await readFile(join(kept, 'start.log'), 'utf8')).toBe('the stack is up');
      expect(await readFile(join(kept, 'stop.log'), 'utf8')).toBe(result.stack?.stop);
      expect(result.stack?.log).not.toContain('123456');
      expect(result.stack?.log).toContain(`[mail] ${REDACTED}`);
      // The stack's log itself is still removed.
      const folder = join(root, 'walks', String(TICKET));
      expect((await readdir(folder)).filter((name) => name.startsWith('.stack-log-'))).toEqual([]);

      const comment = stackOutputComment(sha, result.stack ?? { folder: kept });
      expect(comment).toContain(codeBlock(result.stack?.log ?? ''));
      expect(comment).toContain(codeBlock(result.stack?.stop ?? ''));
      expect(comment).toContain('salió con 1');
      expect(comment).not.toContain('123456');
    });

    it('keeps the output of a stop that exits with another code than 0, even after a walk', async () => {
      const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));
      const config = {
        ...WALK_CONFIG,
        stop: [
          'sh',
          '-c',
          'node "$@"; echo "left a process behind"; exit 2',
          'stop',
          ...(WALK_CONFIG.stop ?? []).slice(1),
        ],
      };

      const result = await walkOf(sha, config);

      expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
      expect(result.stack).toMatchObject({ stop: 'left a process behind', stopExitCode: 2 });
    });

    it('keeps what the stack said of a walk whose criteria failed, though it and its stop ended cleanly (review of #46)', async () => {
      const sha = await commit('<p>Nada que ver</p>', walkFile('Bienvenido al panel'));
      const config = {
        ...WALK_CONFIG,
        start: [
          'sh',
          '-c',
          'echo "the page is empty" >> "$0"; exec "$@"',
          '{stackLog}',
          ...WALK_CONFIG.start,
        ],
      };

      const result = await walkOf(sha, config);

      expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
      expect(summary(result)).toBe('| AC-1 | failed |\n');
      expect(result.stack).toMatchObject({ log: 'the page is empty', stopExitCode: 0 });
      expect(stackOutputComment(sha, result.stack ?? { folder: '' })).toContain(
        codeBlock('the page is empty'),
      );
    });

    it('takes the colours out before what may hold a secret, so a coloured token never passes (review of #46)', () => {
      const token = `ghp_${'a'.repeat(36)}`;
      const text = `\x1b[32m${token}\x1b[0m\n\x1b[1mBearer xyz\x1b[0m`;
      expect(endOfStackText(text, [])).toBe(`${REDACTED}\nBearer ${REDACTED}`);
    });

    it('quotes no mail code the stack writes in its log (review of #46)', () => {
      const text =
        'web up\n12:00:01 [mail] to=socio@example.com code=482913 link=/login?code=482913\nready';
      const end = endOfStackText(text, []) ?? '';
      expect(end).not.toContain('482913');
      expect(end).toBe(`web up\n[mail] ${REDACTED}\nready`);
    });

    it('keeps what the stack said of an inconclusive walk whose stop ended cleanly', async () => {
      const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));
      const config = {
        ...WALK_CONFIG,
        start: ['sh', '-c', 'echo "booted" >> "$0"; exec "$@"', '{stackLog}', ...WALK_CONFIG.start],
        walk: ['sh', '-c', 'echo crashed; exit 1'],
      };

      const result = await walkOf(sha, config);

      expect(result).toMatchObject({ kind: 'inconclusive' });
      expect(result.stack).toMatchObject({ log: 'booted', stopExitCode: 0 });
      expect(result.stack).not.toHaveProperty('stop');
    });

    it('keeps nothing more of a walk that gives evidence on every criterion', async () => {
      const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));
      const config = {
        ...WALK_CONFIG,
        start: [
          'sh',
          '-c',
          'echo "[mail] a@b.c 1" >> "$0"; exec "$@"',
          '{stackLog}',
          ...WALK_CONFIG.start,
        ],
      };

      const result = await walkOf(sha, config);

      expect(result).toMatchObject({ kind: 'walked', exitCode: 0 });
      // What the stack said, if it was kept, says why: a stop that failed, or a criterion unproved.
      expect(result.stack, JSON.stringify(result.stack)).toBeUndefined();
      if (result.kind !== 'walked') throw new Error('not walked');
      expect((await readdir(result.folder)).sort()).toEqual([
        'ac-1-end.png',
        'ac-1.md',
        'summary.md',
      ]);
    });

    it('keeps only the end of a log larger than the cap', async () => {
      const sha = await commit('<p>x</p>', walkFile('x'));
      const config = {
        ...fallsOver,
        start: [
          'sh',
          '-c',
          'i=0; while [ $i -lt 20000 ]; do echo "line $i of the stack"; i=$((i+1)); done >> "$0"; echo "the last line" >> "$0"',
          '{stackLog}',
        ],
      };

      const result = await walkOf(sha, config);

      const log = result.stack?.log ?? '';
      expect(log.endsWith('the last line')).toBe(true);
      expect(log.split('\n')).toHaveLength(40);
      expect(log.length).toBeLessThanOrEqual(4_000);
      expect(log).not.toContain('line 0 of');
      expect(await readFile(join(result.stack?.folder ?? '', 'stack.log'), 'utf8')).toBe(log);
    });

    it.each<[string, string]>([
      ['a link to a file outside', 'rm "$0"; ln -s "$1" "$0"'],
      ['a FIFO', 'rm "$0"; mkfifo "$0"'],
      ['a folder', 'rm "$0"; mkdir "$0"'],
    ])('reads nothing of a log the stack replaced with %s', async (_, replace) => {
      const sha = await commit('<p>x</p>', walkFile('x'));
      const outside = join(root, 'outside');
      await writeFile(outside, 'outside-secret\n');
      const config = {
        ...fallsOver,
        start: ['sh', '-c', `${replace}; echo up`, '{stackLog}', outside],
      };

      const result = await walkOf(sha, config);

      expect(result).toMatchObject({ kind: 'walked' });
      expect(result.stack).toMatchObject({ start: 'up', stopExitCode: 1 });
      expect(result.stack).not.toHaveProperty('log');
      expect(existsSync(join(result.stack?.folder ?? '', 'stack.log'))).toBe(false);
    });
  });

  it('is inconclusive, with the end of its output, when the stack does not start', async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    const config = { ...WALK_CONFIG, start: ['sh', '-c', 'echo port taken >&2; exit 3'] };

    const result = await walkOf(sha, config);

    expect(result).toMatchObject({
      kind: 'inconclusive',
      reason: 'the stack did not start: its start command exited 3',
      output: 'port taken',
    });
  });

  it("names the harness's install that failed: its command, exit code and the end of its output (#27)", async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    const install = ['sh', '-c', 'test -e app.mjs || { echo EPERM writing the hook >&2; exit 7; }'];

    const result = await walkOf(sha, { ...WALK_CONFIG, install });

    const command = "sh -c 'test -e app.mjs || { echo EPERM writing the hook >&2; exit 7; }'";
    expect(result).toMatchObject({
      kind: 'inconclusive',
      reason: `the harness's install \`${command}\` exited 7`,
      output: 'EPERM writing the hook',
      install: { site: 'harness', command, exitCode: 7 },
    });
  });

  it("names the stack's install that failed when the harness's did not (#27)", async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    const install = ['sh', '-c', 'test ! -e app.mjs || { echo the stack fails; exit 9; }'];

    const result = await walkOf(sha, { ...WALK_CONFIG, install });

    expect(result).toMatchObject({
      kind: 'inconclusive',
      output: 'the stack fails',
      install: { site: 'stack', exitCode: 9 },
    });
    if (result.kind !== 'inconclusive') throw new Error('walked');
    expect(result.reason).toMatch(/^the stack's install `sh -c .*` exited 9$/);
  });

  it.each([
    [false, { hooksMismatch: true }],
    [true, {}],
    [undefined, {}],
  ])(
    'says with an install that failed whether the check of the git hooks found them not the base’s (%s) (#27)',
    async (matched, mismatch) => {
      const sha = await commit('<p>x</p>', walkFile('x'));
      const asked: string[] = [];
      const hooksChecks = {
        matched: (at: string) => {
          asked.push(at);
          return matched;
        },
      };
      const config = { ...WALK_CONFIG, install: ['sh', '-c', 'exit 1'] };

      const result = await walker(config, undefined, { hooksChecks }).walk({
        ticket: TICKET,
        sha,
        base,
        file: FILE,
        walk: await trusted.readFile(sha, FILE),
      });

      expect(asked).toEqual([base]);
      if (result.kind !== 'inconclusive') throw new Error('walked');
      expect(result.install).toEqual({
        site: 'harness',
        command: "sh -c 'exit 1'",
        exitCode: 1,
        ...mismatch,
      });
    },
  );

  it('names no install when the walk fails past it', async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    const config = { ...WALK_CONFIG, install: ['true'], start: ['sh', '-c', 'exit 3'] };

    const result = await walkOf(sha, config);

    expect(result).toMatchObject({ kind: 'inconclusive' });
    expect(result).not.toHaveProperty('install');
  });

  it('is inconclusive when the harness writes no result', async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    const config = { ...WALK_CONFIG, walk: ['sh', '-c', 'echo crashed; exit 1'] };

    const result = await walkOf(sha, config);

    expect(result).toMatchObject({
      kind: 'inconclusive',
      reason: 'the harness left no result: its walk command exited 1',
      output: 'crashed',
    });
  });

  it.each<[string, string[], string]>([
    [
      'with an error',
      ['sh', '-c', 'node harness/walk.mjs "$@"; exit 3', 'walk'],
      'the harness did not end cleanly: its walk command exited 3',
    ],
    [
      'killed by a signal',
      ['sh', '-c', 'node harness/walk.mjs "$@"; kill -KILL $$', 'walk'],
      'the harness did not end cleanly: its walk command exited 137',
    ],
  ])(
    'is inconclusive when the harness ends %s after it wrote its results, which are only context (adversarial review of #8)',
    async (_, wrapper, reason) => {
      const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));
      const config = { ...WALK_CONFIG, walk: [...wrapper, ...WALK_CONFIG.walk.slice(2)] };

      const result = await walkOf(sha, config);

      expect(result).toMatchObject({ kind: 'inconclusive', reason });
      if (result.kind !== 'inconclusive') throw new Error('walked');
      expect(result.files?.find((file) => file.name === 'summary.md')?.content).toBe(
        '| AC-1 | passed |\n',
      );
      expect(result.others).toEqual(['ac-1-end.png']);
    },
  );

  it('walks the stack on 127.0.0.1, never a process that serves the same port on ::1 (adversarial review of #8)', async () => {
    const sha = await commit('<p>Nada que ver</p>', walkFile('Bienvenido al panel'));
    // Something left from before, that serves a page that passes on [::1]:{port}.
    const survivor = `require('node:http').createServer((q, r) => r.end('<p>Bienvenido al panel</p>')).listen(Number(process.argv[1]), '::1'); setTimeout(() => process.exit(0), 8000);`;
    const config = {
      ...WALK_CONFIG,
      start: [
        'sh',
        '-c',
        `node -e "${survivor.replaceAll('"', '\\"')}" {port} </dev/null >/dev/null 2>&1 & sleep 0.5; exec node {harness}/harness/stack.mjs start {checkout} {port}`,
      ],
    };

    const result = await walkOf(sha, config);

    expect(result).toMatchObject({ kind: 'walked' });
    expect(summary(result)).toBe('| AC-1 | failed |\n');
  });

  describe('the channel, in the host (adversarial review of #8)', () => {
    it('holds no thread of the pool while the harness has not opened the FIFOs', async () => {
      const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));
      // Each open the harness never answers used to hold a thread of the pool.
      const walks = Math.floor(Number(process.env['UV_THREADPOOL_SIZE'] ?? 4) / 2) + 1;
      const config = {
        ...WALK_CONFIG,
        walk: ['sh', '-c', 'touch "$1.started"; sleep 3', 'walk', '{results}'],
      };
      const walking = Array.from({ length: walks }, async (_, at) =>
        walker(config).walk({
          ticket: TICKET + at,
          sha,
          base,
          file: FILE,
          walk: await trusted.readFile(sha, FILE),
        }),
      );
      const started = () =>
        existsSync(join(root, 'walks'))
          ? readdirSync(join(root, 'walks'), { recursive: true }).filter((name) =>
              String(name).endsWith('.started'),
            ).length
          : 0;
      const deadline = Date.now() + 60_000;
      while (started() < walks && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 50));
      }
      expect(started()).toBe(walks);

      const reading = Date.now();
      await readFile(join(git.clone, '.git', 'HEAD'));
      const took = Date.now() - reading;
      await Promise.all(walking);

      expect(took).toBeLessThan(1_000);
    }, 90_000);

    it("drains the child's errors, which nothing reads, so it never blocks on them", async () => {
      const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));
      const config = {
        ...WALK_CONFIG,
        child: [
          'sh',
          '-c',
          'head -c 1000000 /dev/zero >&2; exec node harness/child.mjs "$1"',
          'child',
          '{walk}',
        ],
      };

      const result = await walkOf(sha, config, 20_000);

      expect(result).toMatchObject({ kind: 'walked' });
      expect(summary(result)).toBe('| AC-1 | passed |\n');
    }, 30_000);

    it.each<[string, Partial<ScreenWalkConfig>, string]>([
      [
        "the walk file's",
        {
          child: [
            'sh',
            '-c',
            'node harness/child.mjs "$1"; head -c 3000000 /dev/zero',
            'child',
            '{walk}',
          ],
        },
        "the walk file's process wrote more than 1048576 bytes to the harness",
      ],
      [
        "the harness's",
        { walk: ['sh', '-c', 'head -c 3000000 /dev/zero > "$1"', 'walk', '{toChild}'] },
        "the harness wrote more than 1048576 bytes to the walk file's process",
      ],
    ])(
      'stops reading %s side past its cap, and the walk is inconclusive',
      async (_, more, reason) => {
        const sha = await commit('<p>Bienvenido al panel</p>', walkFile('Bienvenido al panel'));

        const result = await walker({ ...WALK_CONFIG, ...more }, 20_000, {
          maxChannelBytes: 1024 * 1024,
        }).walk({
          ticket: TICKET,
          sha,
          base,
          file: FILE,
          walk: await trusted.readFile(sha, FILE),
        });

        expect(result).toMatchObject({ kind: 'inconclusive', reason });
      },
      30_000,
    );
  });

  it.each(['harness', 'stack'] as const)(
    'closes the %s site that opens only once the time is up (adversarial review of #11)',
    async (late) => {
      const events: string[] = [];
      /** A site that opens on its own time, `late` after the time limit. */
      const site = (name: string, delay: number) =>
        new Promise<WalkSite>((done) =>
          setTimeout(() => {
            events.push(`${name} opened`);
            done({
              path: join(root, name),
              exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
              abort: () => undefined,
              close: async () => {
                events.push(`${name} closed`);
              },
            });
          }, delay),
        );
      const sites: WalkSites = {
        harness: () => site('harness', late === 'harness' ? 200 : 0),
        stack: () => site('stack', 200),
      };
      const sha = await commit('<p>x</p>', walkFile('x'));

      const result = await new ScreenWalker({
        config: WALK_CONFIG,
        root: join(root, 'walks'),
        sites,
        launchChild: plainChild,
        timeoutMs: 50,
        log: () => undefined,
      }).walk({ ticket: TICKET, sha, base, file: FILE, walk: walkFile('x') });

      expect(result).toMatchObject({ kind: 'inconclusive' });
      await vi.waitFor(() => expect(events).toContain(`${late} closed`));
      expect(events.filter((e) => e.endsWith('opened')).sort()).toEqual(
        events
          .filter((e) => e.endsWith('closed'))
          .map((e) => e.replace('closed', 'opened'))
          .sort(),
      );
    },
  );

  /**
   * Sites whose commands hang until their site is aborted, each step written in
   * `events`: what the walk's time limit and the brake do to its runs.
   */
  const hangingSites = (
    events: string[],
    hanging: readonly ('harness' | 'stack')[] = ['harness', 'stack'],
  ): WalkSites => {
    const site = (name: 'harness' | 'stack'): WalkSite => {
      const aborting = new AbortController();
      return {
        path: join(root, name),
        exec: async (words) => {
          events.push(`${name} ran ${words.join(' ')}`);
          if (!hanging.includes(name)) return { exitCode: 0, stdout: '', stderr: '' };
          return new Promise((_, reject) => {
            aborting.signal.addEventListener('abort', () => reject(aborting.signal.reason));
          });
        },
        abort: (reason) => {
          events.push(`${name} aborted: ${reason instanceof Error ? reason.name : String(reason)}`);
          aborting.abort(reason);
        },
        close: async () => {
          events.push(`${name} closed`);
        },
      };
    };
    return { harness: async () => site('harness'), stack: async () => site('stack') };
  };

  it("aborts the harness's run as soon as the time is up, before its site closes (jhancarlosmj/conductor#66)", async () => {
    const events: string[] = [];
    const sha = await commit('<p>x</p>', walkFile('x'));

    const result = await new ScreenWalker({
      config: WALK_CONFIG,
      root: join(root, 'walks'),
      // The stack answers, so the walk reaches the harness's walk and its stop command runs.
      sites: hangingSites(events, ['harness']),
      launchChild: plainChild,
      timeoutMs: 50,
      log: () => undefined,
    }).walk({ ticket: TICKET, sha, base, file: FILE, walk: walkFile('x') });

    expect(result).toMatchObject({ kind: 'inconclusive' });
    const aborted = events.indexOf('harness aborted: WalkTimeout');
    expect(aborted).toBeGreaterThan(-1);
    expect(aborted).toBeLessThan(events.indexOf('harness closed'));
  });

  it('stops the walk as soon as the brake comes on, aborting both runs before they close, and fails with the brake (jhancarlosmj/conductor#66)', async () => {
    const events: string[] = [];
    const sha = await commit('<p>x</p>', walkFile('x'));
    const brake = new AbortController();

    const walking = new ScreenWalker({
      config: WALK_CONFIG,
      root: join(root, 'walks'),
      sites: hangingSites(events),
      launchChild: plainChild,
      log: () => undefined,
    }).walk({ ticket: TICKET, sha, base, file: FILE, walk: walkFile('x'), signal: brake.signal });
    await vi.waitFor(() => expect(events.some((event) => event.includes(' ran '))).toBe(true));
    brake.abort(new BrakeError(TICKET));

    await expect(walking).rejects.toBeInstanceOf(BrakeError);
    for (const name of ['harness', 'stack']) {
      const aborted = events.indexOf(`${name} aborted: BrakeError`);
      expect(aborted, name).toBeGreaterThan(-1);
      expect(aborted, name).toBeLessThan(events.indexOf(`${name} closed`));
    }
  });

  it('is inconclusive once the time is up, and stops the stack and the walk', async () => {
    const pids = join(root, 'pids');
    const sha = await commit(
      '<p>x</p>',
      walkFile(
        'x',
        `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setInterval(() => {}, 1000); await new Promise(() => {});`,
      ),
    );

    const result = await walkOf(sha, WALK_CONFIG, 3_000);

    expect(result).toMatchObject({ kind: 'inconclusive' });
    if (result.kind !== 'inconclusive') throw new Error('walked');
    expect(result.reason).toMatch(/^the walk took longer than 3 s, at the walk$/);
    const pid = Number((await readFile(pids, 'utf8')).trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('runs the stop command, and removes the channel and the copies, whatever happens', async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    const stopped = join(root, 'stopped');
    const config = {
      ...WALK_CONFIG,
      walk: ['sh', '-c', 'exit 1'],
      stop: [
        'sh',
        '-c',
        `touch ${stopped}; node {harness}/harness/stack.mjs stop {checkout} {port}`,
      ],
    };

    await walkOf(sha, config);

    expect(existsSync(stopped)).toBe(true);
    const left = await readdir(join(root, 'walks', String(TICKET)));
    expect(left.filter((name) => !name.startsWith(sha.slice(0, 12)))).toEqual([]);
    const copies = await readdir(join(root, 'copies', 'runs'));
    expect(copies).toEqual([]);
  });

  it.each<[string, (outside: string) => Record<string, FixtureFile>]>([
    ['a file of its own', () => ({ '.sandcastle/.env': 'CONDUCTOR_PROBE_PLAIN=commit\n' })],
    ['a link to a file outside', (outside) => ({ '.sandcastle/.env': { link: outside } })],
  ])(
    'gives the stack nothing of a .sandcastle/.env the commit holds as %s (adversarial review of #8)',
    async (_, files) => {
      const outside = join(root, 'secrets');
      await writeFile(outside, 'CONDUCTOR_PROBE_LINKED=outside-secret\n');
      const sha = await commit('<p>x</p>', walkFile('x'), files(outside));
      const config = {
        ...WALK_CONFIG,
        start: [
          'sh',
          '-c',
          'test -z "$CONDUCTOR_PROBE_PLAIN$CONDUCTOR_PROBE_LINKED" || { echo leaked; exit 9; }; exec node {harness}/harness/stack.mjs start {checkout} {port}',
        ],
      };

      const result = await walkOf(sha, config);

      expect(result).toMatchObject({ kind: 'walked' });
    },
  );

  it('gives each walk a results folder of its own', async () => {
    const sha = await commit('<p>x</p>', walkFile('x'));
    await mkdir(join(root, 'walks', String(TICKET)), { recursive: true });
    await writeFile(join(root, 'walks', String(TICKET), 'old'), '');

    const first = await walkOf(sha);
    const second = await walkOf(sha);

    if (first.kind !== 'walked' || second.kind !== 'walked') throw new Error('not walked');
    expect(first.folder).not.toBe(second.folder);
  });
});
