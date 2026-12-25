// What the panel reads of the Conductor's launchd job (jhancarlosmj/conductor#47): only
// `launchctl print`, which loads and unloads nothing.
import { join } from 'node:path';
import { before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assert, test } from 'orca/testing';
import { loadConductor, type Conductor } from './conductor.ts';
import { cachedLaunchd, readLaunchdJob } from './launchd.ts';

let conductor: Conductor;

before(async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  conductor = await loadConductor(root);
});

const PRINTED = `gui/501/com.example.conductor.demo = {
	active count = 0
	path = /Users/me/Library/LaunchAgents/com.example.conductor.demo.plist
	state = not running

	program = /usr/local/bin/node
	arguments = {
		/usr/local/bin/node
		/Users/me/conductor/src/cli.ts
		tick
		demo
	}

	working directory = /Users/me/conductor
	runs = 12
	last exit code = 0

	run interval = 300 seconds
	job state = exited
}
`;

test('a loaded job gives its run interval, read with launchctl print alone', async () => {
  const asked: string[][] = [];
  const job = await readLaunchdJob('com.example.conductor.demo', 501, conductor, async (args) => {
    asked.push(args);
    return { code: 0, stdout: PRINTED, stderr: '' };
  });
  assert.deepEqual(asked, [['print', 'gui/501/com.example.conductor.demo']]);
  assert.deepEqual(job, {
    label: 'com.example.conductor.demo',
    loaded: true,
    intervalSeconds: 300,
    oldJob: false,
  });
});

test('a loaded job that launchctl prints no interval for takes the StartInterval of its plist', async () => {
  const printed = PRINTED.replace('\trun interval = 300 seconds\n', '');
  const plists: string[] = [];
  const job = await readLaunchdJob(
    'com.example.conductor.demo',
    501,
    conductor,
    async () => ({ code: 0, stdout: printed, stderr: '' }),
    async (path) => {
      plists.push(path);
      return 120;
    },
  );
  assert.deepEqual(plists, ['/Users/me/Library/LaunchAgents/com.example.conductor.demo.plist']);
  assert.deepEqual(job, {
    label: 'com.example.conductor.demo',
    loaded: true,
    intervalSeconds: 120,
    oldJob: false,
  });
});

test('a loaded job that runs src/main.ts of a checkout is an old one, named whole or from its folder (jhancarlosmj/conductor#78)', async () => {
  for (const entry of ['src/main.ts', '/Users/me/conductor/src/main.ts']) {
    const printed = PRINTED.replace(
      '\t\t/Users/me/conductor/src/cli.ts\n\t\ttick\n\t\tdemo\n',
      `\t\t${entry}\n\t\tprojects/demo.json\n`,
    );
    assert.ok(printed.includes(`\t\t${entry}\n`));
    const job = await readLaunchdJob('com.example.conductor.demo', 501, conductor, async () => ({
      code: 0,
      stdout: printed,
      stderr: '',
    }));
    assert.deepEqual(job, {
      label: 'com.example.conductor.demo',
      loaded: true,
      intervalSeconds: 300,
      oldJob: true,
    });
  }
});

test('src/main.ts outside the arguments of the job does not make it an old one (jhancarlosmj/conductor#78)', async () => {
  const printed = PRINTED.replace(
    '\tstate = not running\n',
    '\tstate = not running\n\tenvironment = {\n\t\tsrc/main.ts\n\t}\n',
  );
  const job = await readLaunchdJob('com.example.conductor.demo', 501, conductor, async () => ({
    code: 0,
    stdout: printed,
    stderr: '',
  }));
  assert.equal(job?.oldJob, false);
});

test('a job launchd does not have is not loaded', async () => {
  const job = await readLaunchdJob('com.example.conductor.demo', 501, conductor, async () => ({
    code: 113,
    stdout: 'Bad request.\n',
    stderr: 'Could not find service "com.example.conductor.demo" in domain for user gui: 501\n',
  }));
  assert.deepEqual(job, {
    label: 'com.example.conductor.demo',
    loaded: false,
    intervalSeconds: null,
    oldJob: false,
  });
});

test('a job launchd does not have is an old one when its plist runs src/main.ts (jhancarlosmj/conductor#78)', async () => {
  const label = 'com.example.conductor.demo';
  const plists: string[] = [];
  const read = (program: string[]) =>
    readLaunchdJob(
      label,
      501,
      conductor,
      async () => ({ code: 113, stdout: '', stderr: 'Could not find service' }),
      async () => null,
      async (path) => {
        plists.push(path);
        return program;
      },
    );
  assert.equal((await read(['/usr/bin/node', 'src/main.ts', 'projects/demo.json']))?.oldJob, true);
  assert.equal((await read(['/usr/local/bin/conductor', 'tick', 'demo.json']))?.oldJob, false);
  assert.equal((await read([]))?.oldJob, false);
  assert.equal(plists[0], join(conductor.launchAgentsDir(), `${label}.plist`));
});

test('a launchctl that fails otherwise says nothing of the job, and a label with a slash is never asked', async () => {
  const asked: string[][] = [];
  const run = async (args: string[]) => {
    asked.push(args);
    return { code: 1, stdout: '', stderr: 'launchctl: unknown failure' };
  };
  assert.equal(await readLaunchdJob('com.example.conductor.demo', 501, conductor, run), null);
  assert.equal(await readLaunchdJob('../system/com.apple.x', 501, conductor, run), null);
  assert.deepEqual(asked, [['print', 'gui/501/com.example.conductor.demo']]);
});

test('the job is read again only once its reading is old', async () => {
  let now = 0;
  let reads = 0;
  const read = cachedLaunchd(
    30_000,
    async () => {
      reads++;
      return { label: 'x', loaded: true, intervalSeconds: 300, oldJob: false };
    },
    () => now,
  );
  await read();
  await read();
  now = 29_000;
  await read();
  assert.equal(reads, 1);
  now = 31_000;
  await read();
  assert.equal(reads, 2);
});
