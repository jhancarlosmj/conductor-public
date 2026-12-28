// A test inside the real seatbelt() sandbox reaches the PostgreSQL its run
// was given, through the URL in its variables, with no Docker of its
// own. Needs Docker up on the host; run it by hand on macOS, outside any other
// Seatbelt sandbox.
import { readFile } from 'node:fs/promises';
import { createSandbox } from '@ai-hero/sandcastle';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { siteSandbox } from '../src/site-sandbox.ts';
import { DockerServices } from '../src/services.ts';
import { sweepDeadTestContainers, testProject } from './containers.ts';
import { GitFixture } from './git-fixture.ts';
import { PING_SCRIPT, POSTGRES } from './postgres-service.ts';

const services = new DockerServices({
  name: testProject('seatbelt'),
  services: [POSTGRES],
});

// What an earlier run of a suite with services left as it was cut short (#85).
beforeAll(async () => {
  await sweepDeadTestContainers();
});

afterAll(async () => {
  await services.sweep();
});

it("runs a test inside seatbelt() against the run's PostgreSQL, and has no Docker", async () => {
  const git = await GitFixture.create({ 'postgres-ping.mjs': await readFile(PING_SCRIPT, 'utf8') });
  const running = await services.start(1);
  const sandbox = await createSandbox({
    branch: 'agent/1-services',
    baseBranch: `origin/${git.base}`,
    cwd: git.clone,
    sandbox: siteSandbox(running.variables),
  });
  try {
    const test = await sandbox.exec('node postgres-ping.mjs');
    expect(test.stdout.trim()).toMatch(/^[SN]$/);
    expect(test.exitCode).toBe(0);

    const dockerInside = await sandbox.exec('docker ps');
    expect(dockerInside.exitCode).not.toBe(0);
  } finally {
    await sandbox.close();
    await running.stop();
  }
});

it('gives a sandbox no service URL its run was not given', async () => {
  const git = await GitFixture.create({ 'postgres-ping.mjs': await readFile(PING_SCRIPT, 'utf8') });
  const sandbox = await createSandbox({
    branch: 'agent/2-no-services',
    baseBranch: `origin/${git.base}`,
    cwd: git.clone,
    sandbox: siteSandbox({}),
  });
  try {
    expect((await sandbox.exec('node postgres-ping.mjs')).exitCode).not.toBe(0);
  } finally {
    await sandbox.close();
  }
});
