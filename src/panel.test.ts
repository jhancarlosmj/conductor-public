// `conductor panel` (ADR 0022, jhancarlosmj/conductor#73): it starts the web panel's server,
// built beside the page in dist/web-panel/, with the Conductor's own code for the worker to
// read, prints the address with the token and opens it, and stops on Ctrl-C. Here the server
// is a stand-in module in a page folder of the test's own; the real one has its own tests in
// orca-plugin/web/server.test.ts, and src/package.test.ts runs it from the installed package.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { conductorRoot } from './install.ts';
import { run, webPanelDirs, type PanelRun } from './panel.ts';

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A stand-in server.js that notes how it was started and closed, in a page folder of its own. */
const standIn = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-panel-cli-'));
  dirs.push(dir);
  const pageDir = join(dir, 'web-panel');
  await mkdir(pageDir);
  // It notes in a file of its own, since the command imports it by its file address.
  const notes = JSON.stringify(join(dir, 'notes.jsonl'));
  await writeFile(
    join(pageDir, 'server.js'),
    `import { appendFileSync } from 'node:fs';
const note = (entry) => appendFileSync(${notes}, JSON.stringify(entry) + '\\n');
export async function startPanelServer(options) {
  note({ started: { pageDir: options.pageDir, projectsDir: options.projectsDir, settings: options.settings('/p/demo.json') } });
  return { url: 'http://127.0.0.1:4321/?token=T', close: async () => note({ closed: true }) };
}
`,
  );
  return dir;
};

interface Seen {
  readonly out: string[];
  readonly err: string[];
  readonly opened: string[];
}

const runWith = async (args: readonly string[], codeRoot: string, stop = Promise.resolve()) => {
  const seen: Seen = { out: [], err: [], opened: [] };
  const options: PanelRun = {
    codeRoot,
    projectsDir: '/home/.conductor/projects',
    stopped: () => stop,
    open: async (url) => {
      seen.opened.push(url);
    },
    out: (line) => seen.out.push(line),
    err: (line) => seen.err.push(line),
  };
  return { code: await run(args, options), ...seen };
};

/** How the stand-in server was started, and how many times closed. */
const serverOf = async (codeRoot: string) => {
  const lines = (await readFile(join(codeRoot, 'notes.jsonl'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { started?: unknown; closed?: true });
  return {
    started: lines.flatMap((line) => (line.started ? [line.started] : [])),
    closed: lines.filter((line) => line.closed).length,
  };
};

describe('conductor panel (#73)', () => {
  it('finds the built page in dist/web-panel/: the package’s dist/, or the checkout’s', () => {
    expect(webPanelDirs('/pkg/dist')).toEqual(['/pkg/dist/web-panel', '/pkg/dist/dist/web-panel']);
    expect(webPanelDirs(conductorRoot)).toContain(join(conductorRoot, 'dist', 'web-panel'));
  });

  it('starts the server with the page and the Conductor’s own code, prints the address, opens it, and closes on Ctrl-C', async () => {
    const codeRoot = await standIn();

    const result = await runWith([], codeRoot);

    expect(result.code).toBe(0);
    const server = await serverOf(codeRoot);
    expect(server.started).toEqual([
      {
        pageDir: join(codeRoot, 'web-panel'),
        projectsDir: '/home/.conductor/projects',
        settings: { conductorPath: codeRoot },
      },
    ]);
    expect(result.opened).toEqual(['http://127.0.0.1:4321/?token=T']);
    expect(result.out.join('\n')).toContain('http://127.0.0.1:4321/?token=T');
    expect(server.closed).toBe(1);
  });

  it('with --no-open, only prints the address', async () => {
    const codeRoot = await standIn();

    const result = await runWith(['--no-open'], codeRoot);

    expect(result.code).toBe(0);
    expect(result.opened).toEqual([]);
    expect(result.out.join('\n')).toContain('http://127.0.0.1:4321/?token=T');
  });

  it('keeps serving until it is stopped', async () => {
    const codeRoot = await standIn();
    let stop: () => void = () => {};
    const stopped = new Promise<void>((resolve) => (stop = resolve));

    const running = runWith(['--no-open'], codeRoot, stopped);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const server = await serverOf(codeRoot);
    expect(server.started).toHaveLength(1);
    expect(server.closed).toBe(0);
    stop();

    expect((await running).code).toBe(0);
    expect((await serverOf(codeRoot)).closed).toBe(1);
  });

  it('without the built page, says how to build it and exits with 1', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'conductor-panel-cli-'));
    dirs.push(empty);

    const result = await runWith([], empty);

    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('pnpm run build:web');
  });

  it('with --help prints its usage, and with anything else exits with 2', async () => {
    const codeRoot = await standIn();

    const help = await runWith(['--help'], codeRoot);
    expect(help.code).toBe(0);
    expect(help.out.join('\n')).toMatch(/^uso: conductor panel /);

    for (const args of [['--frobnicate'], ['demo']]) {
      const wrong = await runWith(args, codeRoot);
      expect(wrong.code, args.join(' ')).toBe(2);
      expect(wrong.err.join('\n')).toContain('uso: conductor panel ');
    }
    expect((await serverOf(codeRoot)).started).toEqual([]);
  });
});
