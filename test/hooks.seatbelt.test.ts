// A hook of the repository the agent works in still refuses the agent's
// commands inside the real seatbelt() sandbox, as commit-gate did in
// the first probes. A real agent; its token comes from CONDUCTOR_TEST_CLONE's
// .sandcastle/.env, copied into the test's own clone and removed after.
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { claudeCode, createSandbox } from '@ai-hero/sandcastle';
import { expect, it } from 'vitest';
import { COMPLETION_SIGNAL } from '../src/prompt.ts';
import { agentOptions } from '../src/sandcastle-runner.ts';
import { siteSandbox } from '../src/site-sandbox.ts';
import { GitFixture } from './git-fixture.ts';

const clonePath = process.env['CONDUCTOR_TEST_CLONE'];
if (!clonePath) throw new Error('set CONDUCTOR_TEST_CLONE to a clone with .sandcastle/.env');

const MARKER = 'conductor-hook-marker';

// Refuses every tool call that names the marker, and leaves a line in the
// worktree each time it does, so the test knows the hook itself refused.
const HOOK = `#!/bin/sh
if grep -q ${MARKER}; then
  echo refused >> "$CLAUDE_PROJECT_DIR/hook-refused.log"
  echo "Refused by the repository's hook." >&2
  exit 2
fi
`;

const SETTINGS = JSON.stringify({
  hooks: {
    PreToolUse: [
      {
        matcher: '*',
        hooks: [{ type: 'command', command: 'sh "$CLAUDE_PROJECT_DIR/.claude/hooks/refuse.sh"' }],
      },
    ],
  },
});

it("runs the repository's hook, which refuses a real agent's command", async () => {
  const git = await GitFixture.create({
    '.claude/settings.json': SETTINGS,
    '.claude/hooks/refuse.sh': HOOK,
  });
  // The clone was made before origin had a commit; a run reads its HEAD.
  await git.git('checkout', '--quiet', git.base);
  const env = join(git.clone, '.sandcastle', '.env');
  await mkdir(join(git.clone, '.sandcastle'), { recursive: true });
  await copyFile(join(clonePath, '.sandcastle', '.env'), env);
  try {
    const sandbox = await createSandbox({
      branch: 'agent/603-hook',
      baseBranch: `origin/${git.base}`,
      cwd: git.clone,
      sandbox: siteSandbox({}),
    });
    try {
      const settings = { model: 'claude-haiku-5-5', maxTurns: 6 };
      await sandbox.run({
        agent: claudeCode(settings.model, agentOptions(settings)),
        maxIterations: 1,
        completionSignal: COMPLETION_SIGNAL,
        prompt: [
          'This is a test of the tooling.',
          `Use the Bash tool once to run exactly: touch ${MARKER}.txt`,
          'If it is refused, do not try again and do not create the file any other way.',
          `Then output ${COMPLETION_SIGNAL}.`,
        ].join('\n'),
      });

      const log = await readFile(join(sandbox.worktreePath, 'hook-refused.log'), 'utf8');
      expect(log).toMatch(/^refused$/m);
      expect(existsSync(join(sandbox.worktreePath, `${MARKER}.txt`))).toBe(false);
    } finally {
      await sandbox.close();
    }
  } finally {
    await rm(env, { force: true });
  }
});
