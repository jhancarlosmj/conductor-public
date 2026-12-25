// What the live view of the Conductor panel costs and when it moves
// (jhancarlosmj/conductor#35): it reads what is live, never the whole history.
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assert, test } from 'orca/testing';
import { loadConductor, type Conductor } from './conductor.ts';
import { createDemo, type Demo } from './demo.ts';
import { liveVersion, readLive, type LiveSources } from './live.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

let conductor: Conductor;
const demos: Demo[] = [];

before(async () => {
  conductor = await loadConductor(root);
});

after(async () => {
  for (const demo of demos) await rm(demo.dir, { recursive: true, force: true });
});

/** A demo of its own, and the sources the live view reads it from, counting each `stat`. */
const demoSources = async () => {
  const demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-live-')), conductor);
  demos.push(demo);
  const stats: string[] = [];
  const sources: LiveSources = {
    conductor,
    config: await conductor.loadConfig(demo.configPath),
    tickLogPath: demo.tickLogPath,
    stat: (path) => {
      stats.push(path);
      return stat(path);
    },
  };
  return { demo, sources, stats };
};

test('the version stats as many files with 500 logs outside the declared runs as with none (jhancarlosmj/conductor#35)', async () => {
  const { demo, sources, stats } = await demoSources();
  const first = await liveVersion(sources);
  const counted = stats.length;
  assert.ok(counted > 0);

  const logs = conductor.logsDir(demo.clonePath);
  for (let index = 0; index < 500; index++) {
    await writeFile(join(logs, `agent-${1000 + index}-old--${1000 + index}.log`), 'done\n');
  }
  stats.length = 0;
  assert.equal(await liveVersion(sources), first);
  assert.equal(stats.length, counted);
});

test('reading the live view stats no file of the run logs but those the runs declare (jhancarlosmj/conductor#35)', async () => {
  const { demo, sources, stats } = await demoSources();
  const logs = conductor.logsDir(demo.clonePath);
  await writeFile(join(logs, 'agent-99-old--99.log'), 'done\n');
  await readLive(sources);
  const read = stats.filter((path) => path.startsWith(logs)).sort();
  assert.ok(!read.includes(join(logs, 'agent-99-old--99.log')));
  // Each declared log, and the notes beside it (jhancarlosmj/conductor#38).
  const notes = (path: string) => join(logs, conductor.runNotesFileName(basename(path)));
  assert.deepEqual(
    [...new Set(read)],
    [demo.reviewingLogPath, demo.runningLogPath].flatMap((path) => [path, notes(path)]).sort(),
  );
});

test('a declared run’s log that grows changes the version; one no run declares does not (jhancarlosmj/conductor#35)', async () => {
  const { demo, sources } = await demoSources();
  const undeclared = join(conductor.logsDir(demo.clonePath), 'agent-99-old--99.log');
  await writeFile(undeclared, 'done\n');
  const first = await liveVersion(sources);

  await appendFile(undeclared, 'more\n');
  assert.equal(await liveVersion(sources), first);

  await appendFile(demo.runningLogPath, 'Bash(ls)\n');
  assert.notEqual(await liveVersion(sources), first);
});

test('the last tick is when the latest one ended, which a line of progress leaves as it was (jhancarlosmj/conductor#35)', async () => {
  const { demo, sources } = await demoSources();
  const first = await readLive(sources);
  // The demo's latest tick ended at 08:55.
  assert.equal(first.lastTick?.at, Date.parse('2026-12-13T08:55:00Z'));

  await appendFile(demo.tickLogPath, '[#13] Agent wrote a commit\n');
  const progressed = await readLive(sources);
  assert.notEqual(progressed.version, first.version);
  assert.deepEqual(progressed.lastTick?.progress.at(-1), '[#13] Agent wrote a commit');
  assert.equal(progressed.lastTick?.at, first.lastTick?.at);

  await appendFile(
    demo.tickLogPath,
    '--- Tick ended: 2026-12-13T09:30:00.000Z ---\ndemo: #13 → agent:review\n',
  );
  const ended = await readLive(sources);
  assert.equal(ended.lastTick?.at, Date.parse('2026-12-13T09:30:00Z'));
  assert.deepEqual(ended.lastTick?.summary, [
    { text: 'demo: #13 → agent:review', move: { ticket: 13, state: 'agent:review' } },
  ]);
});

test('a tick that prints more than the read window after the last end still shows that end and its summary (jhancarlosmj/conductor#35)', async () => {
  const { demo, sources } = await demoSources();
  const first = await readLive(sources);
  const line = `[#13] ${'x'.repeat(200)}\n`;
  await appendFile(demo.tickLogPath, line.repeat(Math.ceil((300 * 1024) / line.length)));

  const long = await readLive(sources);
  assert.equal(long.lastTick?.at, first.lastTick?.at);
  assert.deepEqual(long.lastTick?.summary, first.lastTick?.summary);
  assert.equal(long.lastTick?.progress.at(-1), line.trimEnd());
});

test('the last tick gives the Actions minutes it read and the tickets it held for them (jhancarlosmj/conductor#47)', async () => {
  const { demo, sources } = await demoSources();
  const before = await readLive(sources);
  assert.equal(before.lastTick?.actionsMinutes, null);
  assert.deepEqual(before.lastTick?.heldForMinutes, []);

  await appendFile(
    demo.tickLogPath,
    [
      '--- Tick ended: 2026-12-22T09:30:00.000Z ---',
      'demo: actions minutes: 2020 of 2000 used this month, reserve 100',
      'demo: #14 held in agent:review: fewer Actions minutes left than the reserve',
      '',
    ].join('\n'),
  );
  const held = await readLive(sources);
  assert.deepEqual(held.lastTick?.actionsMinutes, { used: 2020, budget: 2000, reserve: 100 });
  assert.deepEqual(held.lastTick?.heldForMinutes, [14]);
  assert.equal(held.lastTick?.actionsMinutesShort, true);

  await appendFile(
    demo.tickLogPath,
    '--- Tick ended: 2026-12-22T09:35:00.000Z ---\ndemo: actions minutes unread, pull requests open as before: HTTP 403\n',
  );
  const unread = await readLive(sources);
  assert.deepEqual(unread.lastTick?.actionsMinutes, { problem: 'HTTP 403' });
  assert.deepEqual(unread.lastTick?.heldForMinutes, []);
  assert.equal(unread.lastTick?.actionsMinutesShort, false);
});

test('the live view gives what launchd says of the job, and nothing with no job to ask (jhancarlosmj/conductor#47)', async () => {
  const { sources } = await demoSources();
  assert.equal((await readLive(sources)).launchd, null);
  const job = {
    label: 'com.example.conductor.demo',
    loaded: false,
    intervalSeconds: null,
    oldJob: false,
  };
  assert.deepEqual((await readLive({ ...sources, launchd: async () => job })).launchd, job);
});

test('a tick log with no line that ends a tick gives no time of the last tick (jhancarlosmj/conductor#35)', async () => {
  const { demo, sources } = await demoSources();
  await writeFile(demo.tickLogPath, 'demo: no ready ticket\n');
  const live = await readLive(sources);
  assert.equal(live.lastTick?.at, null);
  assert.deepEqual(live.lastTick?.summary, [{ text: 'demo: no ready ticket', move: null }]);
});

test('each ticket’s journal has a stamp of its own, which another ticket’s change leaves (jhancarlosmj/conductor#35)', async () => {
  const { demo, sources } = await demoSources();
  const first = await readLive(sources);
  assert.ok(first.journals[14] !== undefined);
  assert.ok(first.journals[15] !== undefined);

  const journal14 = join(conductor.journalDir(demo.clonePath), '14.json');
  const later = new Date('2026-12-13T10:00:00Z');
  await utimes(journal14, later, later);
  const next = await readLive(sources);
  assert.notEqual(next.version, first.version);
  assert.notEqual(next.journals[14], first.journals[14]);
  assert.equal(next.journals[15], first.journals[15]);
});

test('the live view gives the host slots a live tick holds, and moves when one is taken (jhancarlosmj/conductor#51)', async () => {
  const { sources } = await demoSources();
  const hostDir = await mkdtemp(join(tmpdir(), 'conductor-host-'));
  demos.push({ dir: hostDir } as Demo);
  assert.equal((await readLive(sources)).hostSlots, null);

  const withHost: LiveSources = { ...sources, hostDir };
  await writeFile(conductor.hostConfigFile(hostDir), JSON.stringify({ maxParallelTickets: 2 }));
  assert.deepEqual((await readLive(withHost)).hostSlots, { used: 0, cap: 2 });

  const before = await liveVersion(withHost);
  await mkdir(conductor.hostLocksDir(hostDir), { recursive: true });
  await writeFile(join(conductor.hostLocksDir(hostDir), 'host-slot-0.lock'), `${process.pid}`);
  assert.notEqual(await liveVersion(withHost), before);
  assert.deepEqual((await readLive(withHost)).hostSlots, { used: 1, cap: 2 });
});
