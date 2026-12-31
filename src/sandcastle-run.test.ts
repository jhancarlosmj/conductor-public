// What the Conductor relies on in Sandcastle's createSandbox(), read from the
// Sandcastle installed (jhancarlosmj/conductor#9), and what createWorktree()
// does that keeps the Conductor from it. Since 0.20.0 a Claude Code session
// that stops at its turn limit no longer fails the run, and a worktree reused
// for a named branch is fast-forwarded with a fetch from origin. Every run
// site starts its sandbox on its clone's own checkout (`head`, run-site.ts),
// so no host git command fetches into a clone a sandbox wrote, nor makes a
// worktree there (ADR 0006).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { claudeCode, createSandbox, createWorktree } from '@ai-hero/sandcastle';
import { noSandbox } from '@ai-hero/sandcastle/sandboxes/no-sandbox';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV } from '../test/git-fixture.ts';
import { RUN_STARTED, runNotesFileName } from './host-files.ts';
import { runNotesWriter } from './run-notes.ts';
import { cloneWorkAt } from './closed-clones.ts';
import { reviewerOptions, watching } from './sandcastle-runner.ts';
import { setUpCopy } from './site-copies.ts';

const exec = promisify(execFile);

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** An agent that runs `script` with /bin/sh on the host and prints what it prints. */
const shellAgent = (script: string) =>
  ({
    name: 'shell',
    env: {},
    captureSessions: false,
    buildPrintCommand: () => ({ command: `sh -c ${quote(script)}` }),
    parseStreamLine: (line: string) => [{ type: 'text', text: `${line}\n` }],
  }) as never;

describe("Sandcastle's createSandbox(), as every run site calls it, and createWorktree(), which none does", () => {
  const saved = { ...process.env };
  let dir: string;
  /** Every git command Sandcastle ran on the host, one line each. */
  let gitLog: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'conductor-sandcastle-run-')));
    // git first on the PATH, as bin/git is in production: it writes down each
    // command and its folder, then runs the real git.
    const bin = join(dir, 'bin');
    gitLog = join(dir, 'git.log');
    const realGit = (await exec('/usr/bin/which', ['git'])).stdout.trim();
    await mkdir(bin);
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> ${quote(gitLog)}\nexec ${quote(realGit)} "$@"\n`,
    );
    await chmod(join(bin, 'git'), 0o755);
    // noSandbox() runs the sandbox's setup on the host, which adds the
    // checkout to the global config's safe directories: a config of the test's own.
    const globalConfig = join(dir, 'gitconfig');
    await writeFile(globalConfig, '');
    Object.assign(process.env, ENV, {
      PATH: `${bin}:${saved['PATH'] ?? ''}`,
      GIT_CONFIG_GLOBAL: globalConfig,
    });
  });

  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(dir, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    exec('git', ['-C', cwd, ...args], { env: ENV }).then(({ stdout }) => stdout.trim());

  /**
   * An origin with a base branch, a clone of it on the ticket's branch, and a
   * commit pushed to origin's base afterwards, which the clone has not seen.
   */
  const cloneBehindOrigin = async () => {
    const origin = join(dir, 'origin.git');
    const seed = join(dir, 'seed');
    const clone = join(dir, 'clone');
    await exec('git', ['init', '--quiet', '--bare', '-b', 'main', origin], { env: ENV });
    await exec('git', ['clone', '--quiet', origin, seed], { env: ENV });
    await git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'base');
    await git(seed, 'push', '--quiet', 'origin', 'HEAD:main');
    await exec('git', ['clone', '--quiet', origin, clone], { env: ENV });
    await git(clone, 'checkout', '--quiet', '-b', 'agent/9-upgrade');
    await git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'later');
    await git(seed, 'push', '--quiet', 'origin', 'HEAD:main');
    await writeFile(gitLog, '');
    return { clone, originMain: await git(clone, 'rev-parse', 'refs/remotes/origin/main') };
  };

  /** The git commands Sandcastle ran on the host, as `<args>` alone. */
  const hostCommands = async (): Promise<string[]> =>
    (await readFile(gitLog, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(line.indexOf('\t') + 1));

  it("starts a sandbox on the clone's own checkout, runs in it and closes it, with no worktree and no fetch from origin, as every run site does", async () => {
    const { clone, originMain } = await cloneBehindOrigin();

    const sandbox = await createSandbox({
      branchStrategy: { type: 'head' },
      cwd: clone,
      sandbox: noSandbox() as never,
    });
    const ran = await sandbox.exec('echo exec-ran');
    const result = await sandbox.run({
      agent: shellAgent(
        `echo work > work.txt && git add work.txt && git commit --quiet -m work && echo did-it`,
      ),
      prompt: 'work',
      maxIterations: 1,
      logging: { type: 'file', path: join(dir, 'run.log') },
    });
    await sandbox.close();

    expect(ran.stdout.trim()).toBe('exec-ran');
    expect(result.stdout).toContain('did-it');
    expect(result.commits).toHaveLength(1);
    expect(sandbox.worktreePath).toBe(clone);
    expect(await git(clone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('agent/9-upgrade');
    expect(await git(clone, 'rev-parse', 'refs/remotes/origin/main')).toBe(originMain);
    expect(await git(clone, 'worktree', 'list', '--porcelain')).not.toContain('\nworktree ');
    const commands = await hostCommands();
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter((args) => /\b(fetch|pull|merge|worktree)\b/.test(args))).toEqual([]);
    await expect(git(clone, 'rev-parse', '--verify', '--quiet', 'FETCH_HEAD')).rejects.toThrow();
  });

  it('leaves an empty .sandcastle/.env that no commit takes and no cleanup counts as work, in a project whose .gitignore does not name it (#88)', async () => {
    const { clone } = await cloneBehindOrigin();
    const project = join(dir, 'project');
    await mkdir(project);
    const sha = await git(clone, 'rev-parse', 'HEAD');
    // A clone of a run that gets no token, so Sandcastle finds no file there.
    await setUpCopy(project, clone, 'agent/9-upgrade', sha, 'store-fill');
    const env = join(clone, '.sandcastle', '.env');
    expect(existsSync(env)).toBe(false);

    const sandbox = await createSandbox({
      branchStrategy: { type: 'head' },
      cwd: clone,
      // A sandbox that mounts the clone, as seatbelt() does, run on the host.
      sandbox: { ...noSandbox(), tag: 'bind-mount' } as never,
    });
    const work = await sandbox.exec(
      'echo work > work.txt && git add -A && git commit --quiet -m work && git show --name-only --format= HEAD',
    );
    await sandbox.close();

    // Made by Sandcastle and left there: the case this checks.
    expect(await readFile(env, 'utf8')).toBe('');
    expect(work.stdout.trim()).toBe('work.txt');
    expect(await git(clone, 'status', '--porcelain')).toBe('');
    expect(await cloneWorkAt(clone, 'main', async () => false)).toEqual({ inBase: true });
  });

  it('makes a merge-to-head worktree on a temporary branch, with no fetch from origin', async () => {
    const { clone, originMain } = await cloneBehindOrigin();

    const worktree = await createWorktree({
      cwd: clone,
      branchStrategy: { type: 'merge-to-head' },
    });

    expect(worktree.branch).not.toBe('agent/9-upgrade');
    expect(await git(clone, 'rev-parse', 'refs/remotes/origin/main')).toBe(originMain);
    expect((await hostCommands()).filter((args) => /\b(fetch|pull)\b/.test(args))).toEqual([]);
  });

  it('fetches from origin when it reuses the worktree of a named branch, which the Conductor never asks for', async () => {
    const { clone } = await cloneBehindOrigin();
    await git(clone, 'push', '--quiet', 'origin', 'HEAD:refs/heads/agent/9-reused');
    const strategy = { type: 'branch', branch: 'agent/9-reused' } as const;
    // Closed first: since 0.21.0 a branch's worktree belongs to one run at a
    // time. A change left as it closes keeps the worktree; without it, the
    // next one finds the worktree clean, and brings it up to date.
    const first = await createWorktree({ cwd: clone, branchStrategy: strategy });
    await writeFile(join(first.worktreePath, 'left.txt'), 'left\n');
    await first.close();
    await rm(join(first.worktreePath, 'left.txt'));
    expect((await hostCommands()).filter((args) => /\bfetch\b/.test(args))).toEqual([]);

    await createWorktree({ cwd: clone, branchStrategy: strategy });

    const fetches = (await hostCommands()).filter((args) => /\bfetch\b/.test(args));
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toMatch(/\bfetch origin agent\/9-reused$/);
  });

  it('ends a Claude Code session that stops at maxTurns without failing the run, its commits kept and no completion signal', async () => {
    const { clone } = await cloneBehindOrigin();
    // A stand-in for the claude CLI on the PATH: it commits, then ends as
    // Claude Code does at its turn limit, with exit code 1.
    const fake = join(dir, 'fake-claude');
    await mkdir(fake);
    await writeFile(
      join(fake, 'claude'),
      [
        '#!/bin/sh',
        'cat > /dev/null',
        `printf '%s\\n' "$*" > ${quote(join(dir, 'claude-args'))}`,
        'echo turn > turn.txt && git add turn.txt && git commit --quiet -m turn',
        `echo '{"type":"system","subtype":"init","session_id":"session-at-limit"}'`,
        `echo '{"type":"assistant","message":{"content":[{"type":"text","text":"still working"}]}}'`,
        `echo '{"type":"result","subtype":"error_max_turns","is_error":true,"session_id":"session-at-limit","errors":["Reached maximum number of turns (2)"]}'`,
        'exit 1',
      ].join('\n'),
    );
    await chmod(join(fake, 'claude'), 0o755);
    process.env['PATH'] = `${fake}:${process.env['PATH'] ?? ''}`;

    // As the agent's site runs it: a sandbox on the clone's own checkout.
    const sandbox = await createSandbox({
      branchStrategy: { type: 'head' },
      cwd: clone,
      sandbox: noSandbox() as never,
    });
    const result = await sandbox
      .run({
        agent: claudeCode('claude-opus-5-5', { maxTurns: 2, captureSessions: false }),
        prompt: 'work',
        maxIterations: 1,
        completionSignal: '<promise>COMPLETE</promise>',
        logging: { type: 'file', path: join(dir, 'run.log') },
      })
      .finally(() => sandbox.close());

    expect(await readFile(join(dir, 'claude-args'), 'utf8')).toContain('--max-turns 2');
    expect(result.completionSignal).toBeUndefined();
    expect(result.iterations.at(-1)).toMatchObject({
      stopReason: 'max-turns',
      sessionId: 'session-at-limit',
    });
    expect(result.commits).toHaveLength(1);
  });

  /**
   * A stand-in for the claude CLI on the PATH that prints `lines` as its
   * stream and writes down the arguments it was given.
   */
  const fakeClaude = async (lines: readonly object[]) => {
    const fake = join(dir, 'fake-claude');
    await mkdir(fake, { recursive: true });
    await writeFile(
      join(fake, 'claude'),
      [
        '#!/bin/sh',
        'cat > /dev/null',
        `printf '%s\\n' "$*" > ${quote(join(dir, 'claude-args'))}`,
        ...lines.map((line) => `printf '%s\\n' ${quote(JSON.stringify(line))}`),
      ].join('\n'),
    );
    await chmod(join(fake, 'claude'), 0o755);
    process.env['PATH'] = `${fake}:${process.env['PATH'] ?? ''}`;
  };

  /**
   * A reviewer's session through Sandcastle's own sandbox on the clone's
   * checkout, as the runner starts it in the reviewer's site, and what it watched.
   */
  const reviewSession = async () => {
    const { clone } = await cloneBehindOrigin();
    const session = watching(
      claudeCode('claude-opus-5-5', { ...reviewerOptions({ model: 'm' }), captureSessions: false }),
    );
    const sandbox = await createSandbox({
      branchStrategy: { type: 'head' },
      cwd: clone,
      sandbox: noSandbox() as never,
    });
    try {
      await sandbox.run({
        agent: session.agent,
        prompt: 'review',
        maxIterations: 1,
        logging: { type: 'file', path: join(dir, 'run.log') },
      });
    } finally {
      await sandbox.close();
    }
    return session.watch;
  };

  const VERDICT = '<verdict>{"verdict":"GO"}</verdict>';

  it("reads the session's final message through Sandcastle's own sandbox, so a change of the stream's format fails here (second review of #9)", async () => {
    await fakeClaude([
      { type: 'system', subtype: 'init', session_id: 's' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: { id: 'm1', content: [{ type: 'text', text: 'Looking.' }] },
      },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: { id: 'm2', content: [{ type: 'text', text: VERDICT }] },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: VERDICT },
    ]);

    expect(await reviewSession()).toEqual({ final: VERDICT });
    const args = await readFile(join(dir, 'claude-args'), 'utf8');
    expect(args).toContain('--setting-sources  --strict-mcp-config');
    expect(args).toContain('"disableAllHooks":true');
  });

  it('takes no final message from a hook that stops the session before the model, as claude 2.1.339 prints it (second review of #9)', async () => {
    await fakeClaude([
      { type: 'system', subtype: 'init', session_id: 's' },
      {
        type: 'system',
        subtype: 'informational',
        content: `Operation stopped by hook: ${VERDICT}`,
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 0,
        result: `Operation stopped by hook: ${VERDICT}`,
      },
    ]);

    expect(await reviewSession()).toEqual({});
  });

  it("hands the Conductor's notes each text and command of the session, the run opened in its log first (jhancarlosmj/conductor#38)", async () => {
    const { clone } = await cloneBehindOrigin();
    // Each line the agent prints is a text, or, after `tool:`, a command.
    const agent = {
      ...(shellAgent(
        `printf '%s\\n' 'Reproducido: falla.' 'tool:pnpm test' 'Ahora edito el saludo.'`,
      ) as object),
      parseStreamLine: (line: string) =>
        line.startsWith('tool:')
          ? [{ type: 'tool_call', name: 'Bash', args: line.slice('tool:'.length) }]
          : [{ type: 'text', text: `${line}\n` }],
    } as never;
    const log = join(dir, 'logs', 'agent-9-upgrade--9.log');
    const sandbox = await createSandbox({
      branchStrategy: { type: 'head' },
      cwd: clone,
      sandbox: noSandbox() as never,
    });
    for (let run = 0; run < 2; run += 1) {
      await sandbox.run({
        agent,
        prompt: 'work',
        name: '#9',
        maxIterations: 1,
        logging: { type: 'file', path: log, onAgentStreamEvent: runNotesWriter(log) },
      });
    }
    await sandbox.close();

    const starts = (text: string) => text.split('\n').filter((line) => RUN_STARTED.test(line));
    const logText = await readFile(log, 'utf8');
    const notes = await readFile(join(dir, 'logs', runNotesFileName(basename(log))), 'utf8');
    expect(logText).toContain('Bash(pnpm test)');
    expect(starts(logText)).toHaveLength(2);
    expect(starts(notes)).toEqual(starts(logText));
    const told = 'Reproducido: falla.\nAhora edito el saludo.\n';
    expect(notes).toBe(`\n${starts(logText)[0]}\n${told}\n${starts(logText)[1]}\n${told}`);
  });
});
