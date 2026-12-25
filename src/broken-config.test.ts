// A broken configuration: the tick says so in one line and tells a person
// once, by a notification, per broken configuration (jhancarlosmj/conductor#79).
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testProjectJson } from '../test/project-config.ts';
import {
  brokenConfigLine,
  loadProject,
  loadTickConfig,
  MISSING_CONFIG_FIX,
  macNotifier,
  type Notifier,
  unloadableConfigFix,
} from './broken-config.ts';
import { brokenConfigsDir, hostFolder } from './host-files.ts';

// An osascript that ends at once, well.
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  }),
}));

let home: string;
let sent: { title: string; message: string }[];
/** A notifier that keeps what it is given, and fails while `refuse` is set. */
let refuse: boolean;
const notifier: Notifier = {
  notify: async (title, message) => {
    if (refuse) throw new Error('no notification centre');
    sent.push({ title, message });
  },
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'conductor-broken-config-'));
  sent = [];
  refuse = false;
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A tick of the project in `file`, with `json` written there first. */
const tickWith = async (json: string, file = 'demo.json') => {
  const path = join(home, file);
  await writeFile(path, json);
  return loadTickConfig(path, file.replace(/\.json$/, ''), { home, notifier });
};

describe('the fixes and the line', () => {
  it("are the doctor's, and one line even when the reason spans several", () => {
    expect(unloadableConfigFix('/p/demo.json', 'demo')).toBe(
      'corrige /p/demo.json y vuelve a ejecutar conductor doctor demo',
    );
    expect(MISSING_CONFIG_FIX).toBe('conductor init <owner/repo>');
    expect(brokenConfigLine('demo', 'two\nlines', 'corrige x')).toBe(
      'El proyecto demo no carga su configuración: two lines. Arreglo: corrige x',
    );
  });

  it('notify through osascript by its path, never through PATH, the text as arguments', async () => {
    await macNotifier.notify('Conductor: demo', 'it says "this"');

    expect(spawn).toHaveBeenCalledOnce();
    const [command, args] = vi.mocked(spawn).mock.calls[0]!;
    expect(command).toBe('/usr/bin/osascript');
    expect((args as string[]).slice(-2)).toEqual(['Conductor: demo', 'it says "this"']);
  });
});

describe('loadProject (#79)', () => {
  it('names the project by its name in the JSON, or by its file when the JSON gives none', async () => {
    const named = join(home, 'file-name.json');
    await writeFile(named, testProjectJson(home, { name: 'webapp', leftOut: ['githubApp'] }));
    const unnamed = join(home, 'other.json');
    await writeFile(unnamed, '{');

    const fromName = await loadProject(named, 'file-name', home);
    const fromFile = await loadProject(unnamed, 'other', home);

    expect(!fromName.ok && fromName.project).toBe('webapp');
    expect(!fromName.ok && fromName.line).toMatch(/^El proyecto webapp no carga/);
    expect(!fromFile.ok && fromFile.project).toBe('other');
  });

  it("names init's fix for a JSON that is missing", async () => {
    const loaded = await loadProject(join(home, 'missing.json'), 'missing', home);

    expect(!loaded.ok && loaded.line).toContain(`Arreglo: ${MISSING_CONFIG_FIX}`);
  });

  it('writes nothing', async () => {
    await writeFile(join(home, 'demo.json'), testProjectJson(home, { leftOut: ['githubApp'] }));

    await loadProject(join(home, 'demo.json'), 'demo', home);

    expect(await readdir(home)).toEqual(['demo.json']);
  });
});

describe('loadTickConfig (#79)', () => {
  it('gives the configuration back when it loads, and tells no one', async () => {
    const loaded = await tickWith(testProjectJson(home));

    expect(loaded.ok && loaded.config.name).toBe('demo');
    expect(sent).toEqual([]);
  });

  it('says the field and the fix in one line', async () => {
    const loaded = await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));

    expect(loaded.ok).toBe(false);
    expect(!loaded.ok && loaded.line).not.toContain('\n');
    expect(!loaded.ok && loaded.line).toContain('githubApp is missing');
    expect(!loaded.ok && loaded.line).toContain('conductor doctor demo');
  });

  it('tells once: not again while it stays the same, again when it changes', async () => {
    await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toBe('Conductor: demo');
    expect(sent[0]!.message).toContain('githubApp is missing');

    await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));
    expect(sent).toHaveLength(1);

    await tickWith(testProjectJson(home, { leftOut: ['notify'] }));
    expect(sent).toHaveLength(2);
    expect(sent[1]!.message).toContain('notify is missing');
  });

  it('tells again when the same one comes back after a tick that loaded', async () => {
    await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));
    await tickWith(testProjectJson(home));
    expect(await readdir(brokenConfigsDir(hostFolder(home)))).toEqual([]);
    await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));

    expect(sent).toHaveLength(2);
  });

  it("keeps each project's apart", async () => {
    for (const name of ['one', 'two']) {
      await tickWith(testProjectJson(home, { name, leftOut: ['githubApp'] }), `${name}.json`);
    }

    expect(sent.map((s) => s.title)).toEqual(['Conductor: one', 'Conductor: two']);
  });

  it('tells again on the next tick when the notification could not be sent', async () => {
    refuse = true;
    const first = await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));
    refuse = false;
    await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));
    await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));

    expect(first.ok).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('tells no one, on no tick, when what was told cannot be kept', async () => {
    await mkdir(hostFolder(home), { recursive: true });
    await writeFile(brokenConfigsDir(hostFolder(home)), 'a file where the folder goes');

    const first = await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));
    await tickWith(testProjectJson(home, { leftOut: ['githubApp'] }));

    expect(!first.ok && first.line).toContain('githubApp is missing');
    expect(sent).toEqual([]);
  });
});
