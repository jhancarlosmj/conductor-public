// A whole walk of one screen in the real seatbelt() sandboxes, for a project
// whose install writes a git hook (jhancarlosmj/conductor#27): with no hook
// in the project's clone the walk names the install that failed, and with the
// hook a person installed on the host as the Conductor says (ADR 0004), a real
// headless Chromium in the harness's sandbox takes the evidence of the screen
// at 390 and 1280 pixels wide. The stand-in project is test/walk-fixture.ts;
// the browser is Playwright's headless shell, which every sandbox may run.
// Run it by hand on macOS (`pnpm run test:seatbelt`).
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, open, readFile, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryLocks } from '../src/lock.ts';
import { hooksInstallCommand, type StoreCopies } from '../src/pnpm-store.ts';
import { RunSites } from '../src/run-site.ts';
import { ScreenWalker, type ScreenWalkResult } from '../src/screen-walk.ts';
import { TrustedCopies } from '../src/site-copies.ts';
import { TrustedClone } from '../src/trusted-clone.ts';
import { RunSiteWalkSites, seatbeltChild } from '../src/walk-sites.ts';
import { GitFixture } from './git-fixture.ts';
import {
  APP,
  HARNESS_FILES,
  HOOK,
  HOOK_INSTALLER,
  HOOKS_INSTALL,
  INSTALLER,
  stacksLeft,
  WALK_CONFIG,
  walkFile,
} from './walk-fixture.ts';

const exec = promisify(execFile);
const TICKET = 5;
const FILE = 'walks/5.mjs';

/** Playwright's newest headless shell on this host, which the sandboxes may read and run. */
const headlessShell = (): string => {
  const browsers =
    process.env['PLAYWRIGHT_BROWSERS_PATH'] ??
    join(homedir(), 'Library', 'Caches', 'ms-playwright');
  const newest = readdirSync(browsers)
    .filter((name) => name.startsWith('chromium_headless_shell-'))
    .sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))
    .at(-1);
  if (!newest) throw new Error(`no chromium_headless_shell in ${browsers}: run playwright install`);
  const path = join(browsers, newest, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
  if (!existsSync(path)) throw new Error(`no headless shell at ${path}`);
  return path;
};

/** The width and height a PNG file says it has, from its IHDR chunk. */
const pngSize = async (path: string): Promise<[number, number]> => {
  const file = await open(path);
  try {
    const head = Buffer.alloc(24);
    await file.read(head, 0, 24, 0);
    expect(head.subarray(1, 4).toString('latin1')).toBe('PNG');
    return [head.readUInt32BE(16), head.readUInt32BE(20)];
  } finally {
    await file.close();
  }
};

let git: GitFixture;
let trusted: TrustedClone;
let root: string;
let base: string;
let sha: string;

/** Store copies that are empty folders: the stand-in installs no package. */
const emptyStores = (folder: string): StoreCopies => ({
  copy: async () => {
    const path = await realpath(await mkdtemp(join(folder, 'store-')));
    return { path, locks: path, remove: async () => undefined };
  },
});

/** The walk with the install that runs the hook installer, and the browser for the evidence. */
const walker = () =>
  new ScreenWalker({
    config: {
      ...WALK_CONFIG,
      install: HOOKS_INSTALL,
      walk: [...WALK_CONFIG.walk, '--browser', headlessShell()],
    },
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
      }),
    ),
    launchChild: seatbeltChild,
    log: (line) => console.log(line),
  });

const walkOnce = async (): Promise<ScreenWalkResult> =>
  walker().walk({ ticket: TICKET, sha, base, file: FILE, walk: await trusted.readFile(sha, FILE) });

beforeEach(async () => {
  git = await GitFixture.create({
    ...HARNESS_FILES,
    [HOOK_INSTALLER]: INSTALLER,
    'README.md': 'demo\n',
  });
  root = await realpath(await mkdtemp(join(tmpdir(), 'conductor-walk-install-seatbelt-')));
  trusted = new TrustedClone({
    path: join(git.clone, '.sandcastle', 'trusted'),
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
  });
  base = await trusted.fetchBase();
  const own = await git.runClone(TICKET);
  sha = await own.commitOnBranch('agent/5-pantalla', {
    'app.mjs': APP,
    'page.html': '<h1>Inicio</h1><p>Bienvenido al panel</p>',
    [FILE]: walkFile('Bienvenido al panel'),
  });
  await trusted.receive(TICKET, sha, own.clone);
});

describe('a walk whose install writes a git hook, in seatbelt()', () => {
  it("names the install that failed when the project's clone has no hook", async () => {
    expect(existsSync(join(git.clone, '.git', 'hooks', 'pre-commit'))).toBe(false);

    const result = await walkOnce();

    expect(result).toMatchObject({
      kind: 'inconclusive',
      install: { site: 'harness', command: 'node tooling/git-hooks/install.mjs', exitCode: 1 },
    });
    if (result.kind !== 'inconclusive') throw new Error('walked');
    expect(result.output).toMatch(/EPERM|operation not permitted/);
    // The sandbox wrote nothing into the clone's hooks.
    expect(existsSync(join(git.clone, '.git', 'hooks', 'pre-commit'))).toBe(false);
  });

  it('takes the evidence of one screen at 390 and 1280 once a person installed the hook', async () => {
    // The person's one step on the host, as the Conductor prints it.
    await exec('/bin/sh', [
      '-c',
      hooksInstallCommand(HOOKS_INSTALL, {
        clonePath: git.clone,
        exportBase: trusted.exportCommand(base),
      }),
    ]);
    expect(await readFile(join(git.clone, '.git', 'hooks', 'pre-commit'), 'utf8')).toBe(HOOK);

    const started = Date.now();
    const result = await walkOnce();
    console.log(`the walk with evidence took ${((Date.now() - started) / 1000).toFixed(1)} s`);

    if (result.kind !== 'walked') throw new Error(`not walked: ${JSON.stringify(result)}`);
    expect(result.files.find((file) => file.name === 'summary.md')?.content).toBe(
      '| AC-1 | passed |\n',
    );
    expect(result.others).toEqual(['ac-1-1280.png', 'ac-1-390.png']);
    expect(await pngSize(join(result.folder, 'ac-1-390.png'))).toEqual([390, 844]);
    expect(await pngSize(join(result.folder, 'ac-1-1280.png'))).toEqual([1280, 800]);
    expect(await stacksLeft(root)).toEqual([]);
  });
});
