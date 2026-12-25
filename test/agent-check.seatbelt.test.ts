// The check an agent of the Conductor runs on the Conductor's own repository
// (jhancarlosmj/conductor#75): the commands its release reviewer's prompt
// gives, an install from a filled store copy and `pnpm run check:agent`, on
// this checkout's HEAD, exit with 0 inside the real seatbelt() sandbox, with
// no Orca CLI on its PATH. A reviewer's sandbox is this one: a store copy and
// a checkout with no node_modules. The host runs it as check:agent:seatbelt.
// Run it by hand on macOS, outside any other Seatbelt sandbox, after a commit:
// it checks what HEAD holds, not the working tree.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSandbox, type Sandbox } from '@ai-hero/sandcastle';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MemoryLocks } from '../src/lock.ts';
import { guardedGitEnv, hostGitEnv } from '../src/host-git.ts';
import { ProjectStore, storeFill, type StoreCopy } from '../src/pnpm-store.ts';
import { RunClones, ProjectAgentClones } from '../src/run-clones.ts';
import { RunSites } from '../src/run-site.ts';
import { protectedGitPaths } from '../src/sandbox-git.ts';
import { TrustedCopies } from '../src/site-copies.ts';
import { siteSandbox } from '../src/site-sandbox.ts';
import { trustedClone } from '../src/trusted-clone.ts';
import { ENV } from './git-fixture.ts';
import { commandsOf } from './reviewer-commands.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASE = 'main';
const exec = promisify(execFile);
const git = (...args: string[]) => exec('git', args, { env: ENV, maxBuffer: 16 * 1024 * 1024 });

/** The host's PATH without any folder that holds an `orca`, as a host with no Orca has it. */
const pathWithoutOrca = (process.env['PATH'] ?? '')
  .split(delimiter)
  .filter((dir) => dir && !existsSync(join(dir, 'orca')))
  .join(delimiter);

/** `value` as one word for /bin/sh. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const savedEnv = { ...process.env };
let sandbox: Sandbox;
let copy: StoreCopy;

beforeAll(async () => {
  Object.assign(process.env, hostGitEnv(), guardedGitEnv());
  // An origin whose base is this checkout's HEAD, and the project's clone of it.
  const dir = await mkdtemp(join(tmpdir(), 'conductor-agent-check-'));
  const origin = join(dir, 'origin.git');
  const clonePath = join(dir, 'clone');
  await git('init', '--quiet', '--bare', `--initial-branch=${BASE}`, origin);
  await git('-C', ROOT, 'push', '--quiet', '--no-verify', origin, `HEAD:refs/heads/${BASE}`);
  await git('clone', '--quiet', origin, clonePath);
  // The project's Claude token, which each run's clone gets; no agent runs here.
  await mkdir(join(clonePath, '.sandcastle'), { recursive: true });
  await writeFile(join(clonePath, '.sandcastle', '.env'), 'CLAUDE_CODE_OAUTH_TOKEN=check\n');

  const trusted = trustedClone({ clonePath, baseBranch: BASE }, new MemoryLocks());
  const storeRoot = await mkdtemp(join(tmpdir(), 'conductor-agent-check-store-'));
  const fill = storeFill({
    clonePath,
    trusted,
    sites: new RunSites({
      clonePath,
      copies: new TrustedCopies({
        trusted,
        clonePath,
        roots: { 'store-fill': join(storeRoot, 'copies') },
      }),
      stores: { copy: () => Promise.reject(new Error('no store copy for a fill')) },
    }),
  });
  const store = new ProjectStore(storeRoot, new MemoryLocks(), fill);
  const clone = await new ProjectAgentClones({
    trusted,
    clones: new RunClones({ clonePath, baseBranch: BASE }),
  }).open(75, 'agent/75-check');
  copy = await store.copy(clone.base);
  sandbox = await createSandbox({
    branch: 'agent/75-check-sandbox',
    baseBranch: clone.base,
    cwd: clone.path,
    sandbox: siteSandbox(
      {},
      { store: copy, gitPaths: await protectedGitPaths(join(clone.path, '.git')) },
    ),
  });
});

afterAll(async () => {
  await sandbox?.close();
  await copy?.remove();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

it("runs the release reviewer's check with exit 0 inside seatbelt(), with no Orca CLI", async () => {
  const env = `PATH=${quote(pathWithoutOrca)}`;
  const orca = await sandbox.exec(`${env} sh -c 'command -v orca'`);
  expect(orca.exitCode, 'the sandbox still finds orca').not.toBe(0);

  const prompt = await readFile(join(ROOT, '.claude/reviewers/release-reviewer.md'), 'utf8');
  const commands = commandsOf(prompt);
  expect(commands.at(-1)).toBe('pnpm run check:agent');
  const logs = await mkdtemp(join(tmpdir(), 'conductor-agent-check-log-'));
  for (const [index, command] of commands.entries()) {
    const run = await sandbox.exec(`${env} ${command}`);
    // The whole output, for a failure the last lines do not explain.
    const log = join(logs, `${index}.log`);
    await writeFile(log, run.stdout + run.stderr);
    expect(
      run.exitCode,
      `${command}\n${(run.stdout + run.stderr).slice(-4000)}\n\nWhole output: ${log}`,
    ).toBe(0);
  }
});
