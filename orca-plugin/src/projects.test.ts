// The projects the panel can choose from (jhancarlosmj/conductor#48): the worker lists the
// `projects/*.json` of the host's folder, ~/.conductor outside the tests (#69), never a
// checkout's, leaves `example.json` out, and loads each
// one only to say whether it is valid, with no read of GitHub.
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before } from 'node:test';
import { assert, mockHost, mountWorker, test } from 'orca/testing';
import { loadConductor } from './conductor.ts';
import { createDemo, type Demo } from './demo.ts';
import type { Answer, ProjectListing } from './protocol.ts';
import * as main from './worker.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

let demo: Demo;
/** A checkout of the Conductor whose `src/` is this one's; its `projects/` is the old place. */
let checkout: string;
/** The host's folder, ~/.conductor outside the tests, whose `projects/` the test writes. */
let host: string;
let projects: string;

before(async () => {
  const conductor = await loadConductor(root);
  demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-panel-')), conductor);
  checkout = await mkdtemp(join(tmpdir(), 'conductor-checkout-'));
  await symlink(join(root, 'src'), join(checkout, 'src'));
  // A project left in the checkout, where projects lived before ADR 0021: never listed.
  await mkdir(join(checkout, 'projects'));
  await copyFile(demo.configPath, join(checkout, 'projects', 'old.json'));
  host = await mkdtemp(join(tmpdir(), 'conductor-host-'));
  projects = join(host, 'projects');
  await mkdir(projects);
  await copyFile(demo.configPath, join(projects, 'demo.json'));
  await copyFile(join(root, 'projects', 'example.json'), join(projects, 'example.json'));
  const demoConfig = JSON.parse(await readFile(demo.configPath, 'utf8')) as Record<string, unknown>;
  await writeFile(join(projects, 'other.json'), JSON.stringify({ ...demoConfig, name: 'other' }));
  await writeFile(join(projects, 'broken.json'), '{ "name": ');
  await writeFile(join(projects, 'notes.md'), 'not a project');
});

after(async () => {
  await rm(demo.dir, { recursive: true, force: true });
  await rm(checkout, { recursive: true, force: true });
  await rm(host, { recursive: true, force: true });
});

const listing = async (settings: Record<string, string>): Promise<Answer<ProjectListing>> => {
  const worker = await mountWorker(main, {
    host: mockHost({ settings: { ghPath: demo.ghPath, ...settings } }),
  });
  try {
    return (await worker.request('projects.list')) as Answer<ProjectListing>;
  } finally {
    await worker.deactivate();
  }
};

const value = <T>(answer: Answer<T>): T => {
  if (!answer.ok) assert.fail(answer.problem);
  return answer.value;
};

test('the worker lists the projects of the host folder, by file, without example.json (#69)', async () => {
  const { folder, projects: listed } = value(
    await listing({ conductorPath: checkout, hostDir: host }),
  );
  assert.equal(folder, projects);
  assert.deepEqual(
    listed.map((project) => [project.file, project.name]),
    [
      ['broken.json', null],
      ['demo.json', 'demo'],
      ['other.json', 'other'],
    ],
  );
  assert.equal(listed[1]?.path, join(projects, 'demo.json'));
  assert.equal(listed[1]?.problem, null);
});

test('a configuration that does not load gives its error', async () => {
  const { projects: listed } = value(await listing({ conductorPath: checkout, hostDir: host }));
  const broken = listed.find((project) => project.file === 'broken.json');
  assert.match(broken?.problem ?? '', /cannot read .*broken\.json/);
});

test('with no checkout in Settings, the code is the checkout the panel ships in (#69)', async () => {
  const chosen = join(projects, 'demo.json');
  const { folder, projects: listed } = value(
    await listing({ projectConfig: chosen, hostDir: host }),
  );
  assert.equal(folder, projects);
  assert.equal(listed.length, 3);
});

test('with no host folder in Settings, the projects are those of ~/.conductor/projects (#69)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'conductor-home-'));
  const previousHome = process.env['HOME'];
  try {
    await mkdir(join(home, '.conductor', 'projects'), { recursive: true });
    await copyFile(demo.configPath, join(home, '.conductor', 'projects', 'mine.json'));
    process.env['HOME'] = home;
    const { folder, projects: listed } = value(await listing({ conductorPath: checkout }));
    assert.equal(folder, join(home, '.conductor', 'projects'));
    assert.deepEqual(
      listed.map((project) => project.file),
      ['mine.json'],
    );
  } finally {
    if (previousHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = previousHome;
    await copyFile(demo.configPath, join(projects, 'demo.json'));
    const demoConfig = JSON.parse(await readFile(demo.configPath, 'utf8'));
    await writeFile(join(projects, 'other.json'), JSON.stringify({ ...demoConfig, name: 'other' }));
    await rm(home, { recursive: true, force: true });
  }
});

test('a host folder with no projects folder lists none', async () => {
  const bare = await mkdtemp(join(tmpdir(), 'conductor-host-'));
  try {
    assert.deepEqual(value(await listing({ conductorPath: checkout, hostDir: bare })).projects, []);
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
});

test('listing the projects asks GitHub nothing', async () => {
  const before = await readFile(demo.ghCallsPath, 'utf8').catch(() => '');
  value(await listing({ conductorPath: checkout, hostDir: host }));
  assert.equal(await readFile(demo.ghCallsPath, 'utf8').catch(() => ''), before);
});

test('a link in projects/ counts only when what it points to is in projects/ too', async () => {
  const linked = await mkdtemp(join(tmpdir(), 'conductor-host-'));
  const outside = await mkdtemp(join(tmpdir(), 'conductor-outside-'));
  try {
    const folder = join(linked, 'projects');
    await mkdir(folder);
    await copyFile(demo.configPath, join(folder, 'demo.json'));
    await copyFile(demo.configPath, join(outside, 'elsewhere.json'));
    await symlink(join(folder, 'demo.json'), join(folder, 'alias.json'));
    await symlink(join(outside, 'elsewhere.json'), join(folder, 'escape.json'));
    const listed = value(await listing({ conductorPath: checkout, hostDir: linked })).projects;
    assert.deepEqual(
      listed.map((project) => project.file),
      ['alias.json', 'demo.json'],
    );
  } finally {
    await rm(linked, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('each project says when its last tick ended and what launchd says of the job init names for it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'conductor-home-'));
  const previousHome = process.env['HOME'];
  try {
    const logs = join(home, 'Library', 'Logs', 'conductor');
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, 'other.log'),
      '--- Tick ended: 2026-12-22T10:00:00.000Z ---\nother: nothing ready\n',
    );
    const agents = join(home, 'Library', 'LaunchAgents');
    await mkdir(agents, { recursive: true });
    const label = `com.${userInfo().username}.conductor.other`;
    await writeFile(
      join(agents, `${label}.plist`),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>ProgramArguments</key>
<array><string>/usr/bin/node</string><string>src/main.ts</string><string>projects/other.json</string></array>
</dict></plist>
`,
    );
    // The App's key of each project under this home's .conductor/, as the configuration asks.
    for (const file of ['demo.json', 'other.json']) {
      const config = JSON.parse(await readFile(join(projects, file), 'utf8'));
      config.githubApp.privateKeyPath = join(home, '.conductor', 'github-app.pem');
      await writeFile(join(projects, file), JSON.stringify(config));
    }
    process.env['HOME'] = home;
    const { projects: listed } = value(
      await listing({
        conductorPath: checkout,
        hostDir: host,
        projectConfig: join(projects, 'demo.json'),
        tickLog: demo.tickLogPath,
      }),
    );
    const of = (file: string) => listed.find((project) => project.file === file);
    // The chosen project's tick log is the one Settings name.
    assert.equal(typeof of('demo.json')?.lastTick?.at, 'number');
    assert.equal(of('demo.json')?.launchd, null);
    // other.json shares the demo's clone, where a live tick holds a ticket's lock.
    assert.deepEqual(of('other.json')?.lastTick, {
      at: Date.parse('2026-12-22T10:00:00.000Z'),
      running: true,
    });
    // launchd has no such job: the plist is there, an old one, and the job is not loaded.
    assert.deepEqual(of('other.json')?.launchd, {
      label,
      loaded: false,
      intervalSeconds: null,
      oldJob: true,
    });
    assert.deepEqual([of('broken.json')?.lastTick, of('broken.json')?.launchd], [null, null]);
  } finally {
    if (previousHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
