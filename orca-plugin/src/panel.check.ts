// The Conductor panel's scenarios (jhancarlosmj/conductor#3). `orca plugin check` renders
// the panel once per scenario, and `orca plugin shot . --scenario <name>` has Orca draw
// one, without installing the plugin. Most stub the worker's answers with the fixtures;
// `e2e` stubs none but live.next: the real worker reads the demonstration project, made
// here in a temporary folder, through the Conductor's code of this checkout.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCheck, hostError } from 'orca/testing';
import { loadConductor } from './conductor.ts';
import { createDemo } from './demo.ts';
import { boardFixture, liveFixture } from './fixtures.ts';
import type { Answer, Live, ProjectListing } from './protocol.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const conductor = await loadConductor(root);
const demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-demo-')), conductor);

/** live.next with nothing new: the worker's wait ran out. */
const waiting = () => {
  throw hostError('timeout');
};

/** live.next that answers `live` once, then has nothing new. */
const once = (live: Live) => {
  let answered = false;
  return () => {
    if (answered) return waiting();
    answered = true;
    return { ok: true as const, value: live };
  };
};

/** What projects.list answers: the host's projects folder, with `files` in it. */
const listing = (...files: string[]): Answer<ProjectListing> => ({
  ok: true,
  value: {
    folder: '/conductor/projects',
    projects: files.map((file) => ({
      path: `/conductor/projects/${file}`,
      file,
      name: file.replace(/\.json$/, ''),
      problem: null,
      lastTick: null,
      launchd: null,
    })),
  },
});

/** No project chosen: the worker says what is missing. */
const unchosen = () => ({
  ok: false as const,
  problem:
    'Falta el proyecto: elígelo en la cabecera del panel, o pon la ruta de su projects/<proyecto>.json en los ajustes del complemento.',
});

export default defineCheck({
  // A still frame cannot wait for live.next's long wait, so only the live part is stubbed.
  e2e: {
    settings: {
      projectConfig: demo.configPath,
      conductorPath: root,
      tickLog: demo.tickLogPath,
      ghPath: demo.ghPath,
    },
    requests: { 'live.next': waiting },
  },
  board: {
    settings: { projectConfig: '/conductor/projects/demo.json' },
    requests: {
      'projects.list': () => listing('demo.json', 'webapp.json'),
      'board.get': () => ({ ok: true, value: boardFixture() }),
      'live.next': once(liveFixture('Agent started\nBash(pnpm run check)\n')),
    },
  },
  braked: {
    settings: { projectConfig: '/conductor/projects/demo.json' },
    requests: {
      'projects.list': () => listing('demo.json'),
      'board.get': () => ({ ok: true, value: boardFixture(true) }),
      'live.next': waiting,
    },
  },
  // Several projects and none chosen: the picker asks which (jhancarlosmj/conductor#48).
  unset: {
    requests: {
      'projects.list': () => listing('demo.json', 'webapp.json'),
      'board.get': unchosen,
      'live.next': waiting,
    },
  },
  // No project at all: the picker gives the command that makes one.
  empty: {
    requests: {
      'projects.list': () => listing(),
      'board.get': unchosen,
      'live.next': waiting,
    },
  },
});
