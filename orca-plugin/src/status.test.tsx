// `conductor status` prints what the panel shows (ADR 0022, jhancarlosmj/conductor#71): the
// panel drawn by Orca's runtime on the demonstration project, through its worker, and the
// command run as a person runs it on the same demo, its configuration in ~/.conductor/projects/
// of a home of its own. What the panel draws is read back into the command's lines, so a change
// in what either says fails here.
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before } from 'node:test';
import {
  assert,
  hostError,
  mockHost,
  mount,
  mountWorker,
  test,
  type TestElement,
  type TestPanel,
  type TestWorker,
} from 'orca/testing';
import { loadConductor } from './conductor.ts';
import { createDemo, type Demo, type DemoOptions } from './demo.ts';
import * as panel from './panel.tsx';
import { OVERVIEW_TEXT, TRIAGE_TEXT } from './panel-text.ts';
import * as worker from './worker.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** The requests the panel sends when it opens, each answered by the worker. */
const FORWARDED = ['board.get', 'projects.list', 'code.get', 'ticket.get'] as const;

interface Shown {
  readonly home: string;
  readonly demo: Demo;
  readonly worker: TestWorker;
  readonly view: TestPanel;
}

let homes: string[] = [];

after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true });
  homes = [];
});

/** The demo in a home of its own, and the panel drawn on it through its worker. */
const show = async (options: DemoOptions = {}): Promise<Shown> => {
  const home = await mkdtemp(join(tmpdir(), 'conductor-status-'));
  homes.push(home);
  const demo = await createDemo(join(home, 'demo'), await loadConductor(root), options);
  await mkdir(join(home, '.conductor', 'projects'), { recursive: true });
  // conductor status runs with this home, whose .conductor/ must hold the App's key path.
  const config = JSON.parse(await readFile(demo.configPath, 'utf8'));
  config.githubApp.privateKeyPath = join(home, '.conductor', 'github-app.pem');
  await writeFile(join(home, '.conductor', 'projects', 'demo.json'), JSON.stringify(config));
  // Where the project's launchd job writes its ticks, which the command reads.
  await mkdir(join(home, 'Library', 'Logs', 'conductor'), { recursive: true });
  await copyFile(demo.tickLogPath, join(home, 'Library', 'Logs', 'conductor', 'demo.log'));
  const settings = {
    projectConfig: demo.configPath,
    conductorPath: root,
    tickLog: demo.tickLogPath,
    ghPath: demo.ghPath,
    hostDir: demo.dir,
  };
  const worker_ = await mountWorker(worker, { host: mockHost({ settings }) });
  let lives = 0;
  const requests = {
    ...Object.fromEntries(
      FORWARDED.map((name) => [name, (input: never) => worker_.request(name, input)]),
    ),
    // The first view, then nothing new, as a worker whose clone does not change.
    'live.next': (input: { after: string | null }) => {
      if (lives++) throw hostError('timeout');
      return worker_.request('live.next', input);
    },
  };
  const view = await mount(panel, { host: mockHost({ settings, requests }) });
  await view.settled();
  return { home, demo, worker: worker_, view };
};

/** What `conductor status demo` prints at `home`, with the demo's gh alone on the PATH. */
const status = ({ home, demo }: Shown) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'src', 'cli.ts'), 'status', 'demo'], {
      cwd: home,
      env: {
        HOME: home,
        PATH: [join(demo.dir, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`status exited with ${code}: ${stderr}`)),
    );
  });

const folded = (text: string) =>
  text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();

/** The elements of `view` drawn inside `parent`. */
const inside = (view: TestPanel, parent: TestElement, query: Parameters<TestPanel['findAll']>[0]) =>
  view.findAll(query).filter((each) => each.path.startsWith(`${parent.path}/`));

/** The head of the board as the panel draws it: the brake, then the last tick. */
const overviewLines = (view: TestPanel): string[] => {
  const lines: string[] = [];
  const braked = view.find({ type: 'Callout', label: OVERVIEW_TEXT.brakeOn });
  if (braked) {
    const [said] = inside(view, braked, { type: 'Text' });
    lines.push(`${OVERVIEW_TEXT.brakeOn}: ${folded(said?.text ?? '')}`);
  } else {
    const free = view.find({ type: 'Text', text: new RegExp(`^${OVERVIEW_TEXT.noBrake}`) });
    lines.push(folded(free?.text ?? 'no brake line'));
  }
  const ended = view.find({ type: 'Text', text: new RegExp(`^${OVERVIEW_TEXT.lastTickEnded}`) });
  if (ended) {
    const [time] = inside(view, ended, { type: 'RelativeTime' });
    lines.push(
      `${OVERVIEW_TEXT.lastTickEnded}: ${new Date(Number(time?.props['at'])).toISOString()}`,
    );
  } else if (view.find({ type: 'Text', text: OVERVIEW_TEXT.noTickEnded })) {
    lines.push(OVERVIEW_TEXT.noTickEnded);
  } else if (view.find({ type: 'Text', text: OVERVIEW_TEXT.noTickLog })) {
    lines.push(OVERVIEW_TEXT.noTickLog);
  }
  if (view.find({ type: 'Badge', text: OVERVIEW_TEXT.tickRunning })) {
    lines.push(OVERVIEW_TEXT.tickRunning);
  }
  const summary = view.find({ type: 'CodeView', label: 'Lo que movió el último tick' });
  if (summary) {
    lines.push(
      ...String(summary.props['code'])
        .split('\n')
        .map((line) => `  ${line}`),
    );
  }
  return lines;
};

/** Each column as the panel draws it, every one opened: its title, then its tickets. */
const columnLines = async (view: TestPanel): Promise<string[]> => {
  for (const column of view.findAll({ type: 'Collapsible' })) {
    if (view.valueOf(column) === false)
      await view.toggle({ type: 'Collapsible', label: column.label });
  }
  const lines: string[] = [];
  for (const column of view.findAll({ type: 'Collapsible' })) {
    lines.push(column.label ?? '');
    const items = inside(view, column, { type: 'ListItem' });
    for (const item of items) {
      const badges = inside(view, item, { type: 'Badge' }).map((badge) => badge.text);
      lines.push(`  ${[item.label, ...badges].join(' · ')}`);
    }
    const [table] = inside(view, column, { type: 'Table' });
    if (table) {
      const rows = table.props['rows'] as { cells: { number: number; title: string } }[];
      for (const { cells } of rows) lines.push(`  #${cells.number} ${cells.title}`);
    }
    const empty = inside(view, column, { type: 'Text', text: 'Ningún ticket.' });
    if (!items.length && !table && empty.length) lines.push('  Ningún ticket.');
  }
  return lines;
};

/** The triage tab as the panel draws it: its title, then each issue with its proposal. */
const triageLines = async (view: TestPanel): Promise<string[]> => {
  const tab = view.find({ type: 'Tab', label: /^Triaje \(/ });
  const lines = [tab?.label ?? 'no triage tab'];
  await view.select({ type: 'Tabs' }, 'triage');
  for (const card of view.findAll({ type: 'Card' })) {
    const parts = [String(card.props['title'])];
    const [proposes] = inside(view, card, { type: 'Badge', text: /^propone / });
    const [reason] = inside(view, card, { type: 'Markdown' });
    if (proposes && reason) {
      parts.push(`${proposes.text}: ${folded(String(reason.props['content']))}`);
    } else if (inside(view, card, { type: 'Text', text: TRIAGE_TEXT.noProposal }).length) {
      parts.push(TRIAGE_TEXT.noProposal);
    }
    const [unread] = inside(view, card, { type: 'Callout', label: TRIAGE_TEXT.proposalUnread });
    if (unread) parts.push(`${TRIAGE_TEXT.proposalUnread}: ${folded(unread.text)}`);
    lines.push(`  ${parts.join(' · ')}`);
  }
  return lines;
};

let shown: Shown;

before(async () => {
  shown = await show();
});

after(async () => {
  await shown.view.unmount();
  await shown.worker.deactivate();
});

test('conductor status prints the brake, the last tick, the columns and the triage the panel draws (jhancarlosmj/conductor#71)', async () => {
  const printed = (await status(shown)).split('\n');
  const { view } = shown;
  const drawn = [
    ...overviewLines(view),
    '',
    ...(await columnLines(view)),
    '',
    ...(await triageLines(view)),
  ];

  assert.equal(printed[0], 'demo (demo/conductor-demo)');
  assert.deepEqual(printed.slice(1, -1), drawn);
  assert.equal(printed.at(-1), '');
  assert.deepEqual(view.errors, []);
});

test('with the global brake on, conductor status says it as the panel does (jhancarlosmj/conductor#71)', async () => {
  const paused = await show({ paused: true });
  try {
    const printed = (await status(paused)).split('\n');

    assert.deepEqual(printed.slice(1, 2), overviewLines(paused.view).slice(0, 1));
    assert.match(printed[1] ?? '', new RegExp(`^${OVERVIEW_TEXT.brakeOn}: #1 `));
  } finally {
    await paused.view.unmount();
    await paused.worker.deactivate();
  }
});
