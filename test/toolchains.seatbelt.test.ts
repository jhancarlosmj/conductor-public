// The copy of a project's toolchains each run gets, in real seatbelt()
// sandboxes opened as the runner opens them (jhancarlosmj/conductor#82): a
// tool that writes inside its own installation, as Flutter does, runs with no
// step before it in the agent's sandbox, a reviewer's and the walk's stack's,
// from a direct command and from a login shell of zsh, bash and sh; what one
// run writes reaches neither the host's folder nor another run; and the agent's
// real Claude Code session runs it from its Bash tool. Flutter itself is tried
// too when Homebrew installed it. Run it by hand on macOS, outside any other
// Seatbelt sandbox, with CONDUCTOR_TEST_CLONE for the session's token.
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCode } from '@ai-hero/sandcastle';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toolchainsDir, tokenFile, trustedCloneDir } from '../src/host-files.ts';
import { MemoryLocks } from '../src/lock.ts';
import { GitRepository } from '../src/repository.ts';
import { ProjectAgentClones, RunClones } from '../src/run-clones.ts';
import { RunSites, type RunSite } from '../src/run-site.ts';
import { agentOptions, watching } from '../src/sandcastle-runner.ts';
import { TrustedCopies } from '../src/site-copies.ts';
import type { RunSiteRequest } from '../src/site-roles.ts';
import { ProjectToolchains } from '../src/toolchains.ts';
import { TrustedClone, trustedClone } from '../src/trusted-clone.ts';
import { GitFixture } from './git-fixture.ts';

/** Where Homebrew puts Flutter, which the test tries when it is there. */
const FLUTTER = '/opt/homebrew/share/flutter';

/** `value` as one word for /bin/sh. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * A tool that writes inside its own installation before it does anything, as
 * Flutter's update_engine_version.sh writes bin/cache/engine.stamp.tmp.<pid>,
 * and fails as Flutter does when it cannot.
 */
const FAKE_FLUTTER = [
  '#!/bin/sh',
  'here=$(cd "$(dirname "$0")" && pwd)',
  'mkdir -p "$here/cache" || exit 1',
  'echo stamp > "$here/cache/engine.stamp.tmp.$$" || exit 1',
  'mv "$here/cache/engine.stamp.tmp.$$" "$here/cache/engine.stamp" || exit 1',
  'echo "Flutter 0.0.0 (fake)"',
  '',
].join('\n');

/** The project's clone, its trusted clone, a toolchain beside it, and the sites of its runs. */
const project = async (toolchain: string | null) => {
  const fixture = await GitFixture.create({ 'README.md': 'Toolchains\n' });
  await mkdir(join(fixture.clone, '.sandcastle'), { recursive: true });
  await writeFile(tokenFile(fixture.clone), 'CLAUDE_CODE_OAUTH_TOKEN=probe\n', { mode: 0o600 });
  const trusted = trustedClone(
    { clonePath: fixture.clone, baseBranch: fixture.base },
    new MemoryLocks(),
  );
  const base = await new GitRepository({
    clonePath: fixture.clone,
    baseBranch: fixture.base,
    locks: new MemoryLocks(),
  }).fetchBase();
  const outside = join(fixture.clone, '..');
  let folder = toolchain;
  if (folder === null) {
    folder = join(outside, 'share', 'flutter');
    await mkdir(join(folder, 'bin'), { recursive: true });
    await writeFile(join(folder, 'bin', 'flutter'), FAKE_FLUTTER);
    await chmod(join(folder, 'bin', 'flutter'), 0o755);
  }
  const stores = join(outside, 'stores');
  await mkdir(stores);
  const walk = join(outside, 'walk');
  await mkdir(join(walk, 'harness'), { recursive: true });
  await writeFile(join(walk, 'stack.log'), '');
  const sites = new RunSites({
    clonePath: fixture.clone,
    copies: new TrustedCopies({
      trusted: new TrustedClone({
        path: trustedCloneDir(fixture.clone),
        clonePath: fixture.clone,
        baseBranch: fixture.base,
        locks: new MemoryLocks(),
      }),
      clonePath: fixture.clone,
    }),
    stores: {
      copy: async () => {
        const path = await mkdtemp(join(stores, 'store-'));
        return { path, locks: path, remove: () => rm(path, { recursive: true, force: true }) };
      },
    },
    agentClones: new ProjectAgentClones({
      trusted,
      clones: new RunClones({ clonePath: fixture.clone, baseBranch: fixture.base }),
    }),
    toolchains: new ProjectToolchains({
      toolchains: [{ folder, path: ['bin'] }],
      clonePath: fixture.clone,
      locks: new MemoryLocks(),
    }),
  });
  const logs = await mkdtemp(join(tmpdir(), 'conductor-toolchains-log-'));
  const requests: Record<string, RunSiteRequest> = {
    agent: { role: 'agent', ticket: 82, branch: 'agent/82', log: join(logs, 'agent.log') },
    reviewer: {
      role: 'reviewer',
      ticket: 82,
      sha: base,
      reviewer: 'release',
      log: join(logs, 'review.log'),
    },
    'walk-stack': {
      role: 'walk-stack',
      ticket: 82,
      sha: base,
      base,
      harness: join(walk, 'harness'),
      stackLog: join(walk, 'stack.log'),
    },
  };
  return { fixture, folder, sites, requests };
};

describe('a toolchain that writes inside its own installation, in real seatbelt() sandboxes', () => {
  let at: Awaited<ReturnType<typeof project>>;
  const open: Record<string, RunSite> = {};
  /** The folder of a site's copy on its PATH, as its sandbox says it. */
  const binOf = async (role: string) =>
    (await open[role]!.sandbox.exec('dirname "$(command -v flutter)"')).stdout.trim();

  beforeAll(async () => {
    at = await project(null);
    for (const [role, request] of Object.entries(at.requests)) {
      open[role] = await at.sites.open(request);
    }
  });

  afterAll(async () => {
    for (const site of Object.values(open)) await site.close();
  });

  it.each(['agent', 'reviewer', 'walk-stack'])(
    "runs flutter --version in the %s's sandbox with no step before it, from its own copy",
    async (role) => {
      const ran = await open[role]!.sandbox.exec('flutter --version');

      expect(ran.exitCode, ran.stderr).toBe(0);
      expect(ran.stdout).toContain('Flutter 0.0.0 (fake)');
      const bin = await binOf(role);
      expect(bin.startsWith(join(toolchainsDir(at.fixture.clone), 'runs'))).toBe(true);
      expect(await readFile(join(bin, 'cache', 'engine.stamp'), 'utf8')).toBe('stamp\n');
    },
  );

  it.each(
    ['agent', 'reviewer', 'walk-stack'].flatMap((role) =>
      ['zsh', 'bash', 'sh'].map((shell) => [role, shell] as const),
    ),
  )("runs it in the %s's %s -lc too, where command -v names the copy", async (role, shell) => {
    const site = open[role]!;
    const version = await site.sandbox.exec(`${shell} -lc 'flutter --version'`);
    const found = await site.sandbox.exec(`${shell} -lc 'command -v flutter'`);

    expect(version.exitCode, version.stderr).toBe(0);
    expect(found.stdout.trim()).toBe(join(await binOf(role), 'flutter'));
  });

  it("keeps what one run writes in its copy out of the host's folder and out of another run's copy", async () => {
    const agentBin = await binOf('agent');
    const reviewerBin = await binOf('reviewer');
    const wrote = await open['agent']!.sandbox.exec(
      `echo agent > ${quote(join(agentBin, 'written-by-agent'))}`,
    );

    expect(wrote.exitCode, wrote.stderr).toBe(0);
    expect(agentBin).not.toBe(reviewerBin);
    expect(existsSync(join(reviewerBin, 'written-by-agent'))).toBe(false);
    expect((await readdir(join(at.folder, 'bin'))).sort()).toEqual(['flutter']);
    // Nor can a run reach the host's folder at all, or another run's copy.
    const host = await open['agent']!.sandbox.exec(
      `echo x > ${quote(join(at.folder, 'bin', 'leak'))}`,
    );
    const other = await open['agent']!.sandbox.exec(`echo x > ${quote(join(reviewerBin, 'leak'))}`);
    expect(host.exitCode).not.toBe(0);
    expect(other.exitCode).not.toBe(0);
  });

  it('removes every copy as its site closes', async () => {
    for (const role of Object.keys(open)) {
      await open[role]!.close();
      delete open[role];
    }

    expect(await readdir(join(toolchainsDir(at.fixture.clone), 'runs'))).toEqual([]);
  });
});

describe("the agent's real Claude Code session", () => {
  it('runs the copy of the toolchain from its Bash tool', async () => {
    const testClone = process.env['CONDUCTOR_TEST_CLONE'];
    if (!testClone) throw new Error('set CONDUCTOR_TEST_CLONE to a clone with .sandcastle/.env');
    const at = await project(null);
    await copyFile(tokenFile(testClone), tokenFile(at.fixture.clone));
    const site = await at.sites.open(at.requests['agent']!);
    try {
      const settings = { model: 'claude-sonnet-5-5', maxTurns: 6 };
      const session = watching(
        claudeCode(settings.model, { ...agentOptions(settings), captureSessions: false }),
      );
      await site.sandbox.run({
        agent: session.agent,
        prompt: [
          'This is a test of the tooling.',
          'Use the Bash tool to run exactly: command -v flutter && flutter --version',
          'Then reply with the exact output of that command and nothing else.',
        ].join('\n'),
        maxIterations: 1,
        logging: { type: 'file', path: join(at.fixture.clone, '..', 'session.log') },
        signal: site.signal,
      });
      const bin = (await site.sandbox.exec('dirname "$(command -v flutter)"')).stdout.trim();

      expect(session.watch.final).toContain(join(bin, 'flutter'));
      expect(session.watch.final).toContain('Flutter 0.0.0 (fake)');
      expect(await readFile(join(bin, 'cache', 'engine.stamp'), 'utf8')).toBe('stamp\n');
    } finally {
      await site.close();
    }
  });
});

describe.runIf(existsSync(FLUTTER))("Homebrew's Flutter", () => {
  it.each(['agent', 'reviewer'])(
    "runs flutter --version and dart --version in the %s's sandbox with no step before it",
    async (role) => {
      const at = await project(FLUTTER);
      const site = await at.sites.open(at.requests[role]!);
      try {
        for (const command of [
          'flutter --version',
          'dart --version',
          "zsh -lc 'flutter --version'",
        ]) {
          const ran = await site.sandbox.exec(command);
          expect(ran.exitCode, `${command}: ${ran.stderr}`).toBe(0);
        }
        const found = await site.sandbox.exec("zsh -lc 'command -v flutter'");
        expect(found.stdout.trim().startsWith(toolchainsDir(at.fixture.clone))).toBe(true);
      } finally {
        await site.close();
      }
    },
  );
});
