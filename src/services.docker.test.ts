// The services on the host's real Docker: each ticket's own PostgreSQL,
// published only on 127.0.0.1, and nothing left once its run ends. The sweep
// removes only what a dead tick left.
import { execFile } from 'node:child_process';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { containersOf, sweepDeadTestContainers, testProject } from '../test/containers.ts';
import { POSTGRES, ping } from '../test/postgres-service.ts';
import { identityOf } from './lock.ts';
import { DockerServices } from './services.ts';

const run = promisify(execFile);
const docker = async (...args: string[]) => (await run('docker', args)).stdout.trim();

const project = testProject('test');
const services = new DockerServices({ name: project, services: [POSTGRES] });
/** A pid no process has, as the tick that left a container and died. */
const DEAD = '2147483646@Thu Jan  1 00:00:00 1970';
/** The services of a tick that died, on the same project. */
const dead = new DockerServices({ name: project, services: [POSTGRES] }, { owner: DEAD });

const volumesOf = async (containers: string[]) =>
  (
    await docker(
      'inspect',
      '--format',
      '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}',
      ...containers,
    )
  )
    .split(/\s+/)
    .filter(Boolean);

const volumeExists = (name: string) =>
  docker('volume', 'inspect', name).then(
    () => true,
    () => false,
  );

/** Whether a TCP connection to host:port opens at all. */
const opens = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port, timeout: 3000 });
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });

const lanAddress = (): string => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address;
  if (!address) throw new Error('this host has no IPv4 address outside loopback to test from');
  return address;
};

const portOf = (url: string | undefined) => Number(new URL(url ?? '').port);

// What an earlier run of a suite with services left as it was cut short (#85).
beforeAll(async () => {
  await sweepDeadTestContainers();
});

afterAll(async () => {
  await docker('rm', '--force', '--volumes', ...(await containersOf(project))).catch(() => '');
});

describe('DockerServices', () => {
  it('gives two tickets at once a PostgreSQL each, on different ports of 127.0.0.1', async () => {
    const [first, second] = await Promise.all([services.start(1), services.start(2)]);
    try {
      const urls = [first, second].map((s) => s.variables['TEST_POSTGRES_URL'] ?? '');
      expect(urls.map((url) => new URL(url).hostname)).toEqual(['127.0.0.1', '127.0.0.1']);
      expect(portOf(urls[0])).not.toBe(portOf(urls[1]));
      for (const url of urls) expect(['S', 'N']).toContain(await ping(url));

      const containers = await containersOf(project);
      expect(containers).toHaveLength(2);
      const bindings = await docker(
        'inspect',
        '--format',
        '{{json .HostConfig.PortBindings}}',
        ...containers,
      );
      for (const line of bindings.split('\n')) {
        expect(JSON.parse(line)['5432/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: '' }]);
      }
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }
  });

  it('cannot be reached from outside localhost', async () => {
    const running = await services.start(3);
    try {
      const port = portOf(running.variables['TEST_POSTGRES_URL']);
      expect(await opens('127.0.0.1', port)).toBe(true);
      expect(await opens(lanAddress(), port)).toBe(false);
    } finally {
      await running.stop();
    }
  });

  it('leaves no container and no volume once stopped', async () => {
    const running = await services.start(4);
    const containers = await containersOf(project);
    const volumes = await volumesOf(containers);
    expect(volumes.length).toBeGreaterThan(0);

    await running.stop();

    expect(await containersOf(project)).toEqual([]);
    for (const volume of volumes) expect(await volumeExists(volume)).toBe(false);
  });

  it("sweeps what a dead tick left of its own project's services, and nothing of another's", async () => {
    const other = new DockerServices(
      { name: `${project}-other`, services: [POSTGRES] },
      { owner: DEAD },
    );
    await dead.start(5);
    await other.start(5);
    try {
      const volumes = await volumesOf(await containersOf(project));

      await services.sweep();

      expect(await containersOf(project)).toEqual([]);
      for (const volume of volumes) expect(await volumeExists(volume)).toBe(false);
      expect(await containersOf(`${project}-other`)).toHaveLength(1);
    } finally {
      await other.sweep();
    }
  });

  it('sweeps nothing of a run still going, in this tick or in another live one', async () => {
    const live = new DockerServices(
      { name: project, services: [POSTGRES] },
      { owner: (await identityOf(process.ppid)) ?? '' },
    );
    // A tick that died, whose pid the parent process got since.
    const reused = new DockerServices(
      { name: project, services: [POSTGRES] },
      { owner: `${process.ppid}@Thu Jan  1 00:00:00 1970` },
    );
    const own = await services.start(9);
    const another = await live.start(10);
    await dead.start(11);
    await reused.start(12);
    try {
      await services.sweep();

      const left = await containersOf(project);
      expect(left).toHaveLength(2);
      for (const running of [own, another]) {
        expect(['S', 'N']).toContain(await ping(running.variables['TEST_POSTGRES_URL'] ?? ''));
      }
    } finally {
      await Promise.all([own.stop(), another.stop()]);
    }
  });

  it('gives two runs on one ticket containers of their own', async () => {
    const [first, second] = await Promise.all([services.start(7), services.start(7)]);
    try {
      expect(first.variables['TEST_POSTGRES_URL']).not.toBe(second.variables['TEST_POSTGRES_URL']);
      expect(await containersOf(project)).toHaveLength(2);
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }
  });

  it('gives up on a readiness command that hangs, and leaves nothing', async () => {
    const hanging = new DockerServices(
      { name: project, services: [{ ...POSTGRES, ready: ['sleep', '600'] }] },
      { readyTimeoutMs: 2000 },
    );
    const started = Date.now();
    await expect(hanging.start(8)).rejects.toThrow(/postgres was not ready in 2 s/);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(await containersOf(project)).toEqual([]);
  });

  it('fails and leaves nothing when a service never becomes ready', async () => {
    const never = new DockerServices(
      { name: project, services: [{ ...POSTGRES, ready: ['false'] }] },
      { readyTimeoutMs: 2000 },
    );
    await expect(never.start(6)).rejects.toThrow(/postgres was not ready in 2 s/);
    expect(await containersOf(project)).toEqual([]);
  });
});

describe('sweepDeadTestContainers', () => {
  /** A service ready as soon as it runs: these tests need its container alone. */
  const BARE = { ...POSTGRES, ready: ['true'] };
  /** The project of a test process that is gone, by the pid it had. */
  const goneTest = (pid: number) => `conductor-test-${pid}`;

  it('removes, with its volumes, a container an earlier test left with a dead owner', async () => {
    const earlier = goneTest(2147483646);
    await new DockerServices({ name: earlier, services: [BARE] }, { owner: DEAD }).start(1);
    const left = await containersOf(earlier);
    const volumes = await volumesOf(left);
    expect(volumes.length).toBeGreaterThan(0);

    expect(await sweepDeadTestContainers()).toEqual(expect.arrayContaining(left));

    expect(await containersOf(earlier)).toEqual([]);
    for (const volume of volumes) expect(await volumeExists(volume)).toBe(false);
  });

  it('sweeps at once with another suite that begins, and neither fails', async () => {
    const earlier = goneTest(2147483643);
    const left = new DockerServices({ name: earlier, services: [BARE] }, { owner: DEAD });
    await Promise.all([left.start(1), left.start(2)]);

    await Promise.all([1, 2, 3].map(() => sweepDeadTestContainers()));

    expect(await containersOf(earlier)).toEqual([]);
  });

  it('leaves the container of a test whose owner still runs', async () => {
    const running = goneTest(2147483645);
    await new DockerServices({ name: running, services: [BARE] }).start(1);
    try {
      await sweepDeadTestContainers();

      expect(await containersOf(running)).toHaveLength(1);
    } finally {
      await docker('rm', '--force', '--volumes', ...(await containersOf(running)));
    }
  });

  it("leaves a real project's container even with a dead owner: its tick sweeps it", async () => {
    const real = ['shop-2147483644', 'conductor-shop-2147483644'];
    for (const name of real) {
      await new DockerServices({ name, services: [BARE] }, { owner: DEAD }).start(1);
    }
    try {
      await sweepDeadTestContainers();

      for (const name of real) expect(await containersOf(name)).toHaveLength(1);
    } finally {
      for (const name of real) await new DockerServices({ name }).sweep();
    }
  });
});
