// When a project's Conductor started writing as its GitHub App, kept once on the
// host (ADR 0019, jhancarlosmj/conductor#63): the change after which the mark
// alone no longer makes a comment the Conductor's, on every issue of the project.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appRecordPath, readAppRecord, readConductorAuthors, recordApp } from './app-record.ts';

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const hostDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-app-record-'));
  made.push(dir);
  return dir;
};

const FIRST = new Date('2026-12-25T10:00:00Z');
const LATER = new Date('2026-12-26T10:00:00Z');

describe('the App record of a project (jhancarlosmj/conductor#63)', () => {
  it('keeps the time of the first tick as the App, whatever the ticks after it', async () => {
    const dir = await hostDir();

    await recordApp(dir, 'demo', 'conductor-demo[bot]', FIRST);
    const again = await recordApp(dir, 'demo', 'conductor-demo[bot]', LATER);

    expect(again).toEqual({ since: FIRST.toISOString(), apps: ['conductor-demo[bot]'] });
    expect(JSON.parse(await readFile(appRecordPath(dir, 'demo'), 'utf8'))).toEqual(again);
  });

  it('adds an App that replaced the first, and keeps the first time', async () => {
    const dir = await hostDir();

    await recordApp(dir, 'demo', 'conductor-demo[bot]', FIRST);
    const again = await recordApp(dir, 'demo', 'conductor-other[bot]', LATER);

    expect(again).toEqual({
      since: FIRST.toISOString(),
      apps: ['conductor-demo[bot]', 'conductor-other[bot]'],
    });
  });

  it('keeps one record a project, apart from every other', async () => {
    const dir = await hostDir();

    await recordApp(dir, 'demo', 'conductor-demo[bot]', FIRST);

    expect(await readAppRecord(dir, 'other')).toBeNull();
  });

  it('gives the Conductor as its ticks know it: the Apps, the trusted authors and the change', async () => {
    const dir = await hostDir();
    const config = { name: 'demo', trustedAuthors: ['jhancarlosmj'] };

    expect(await readConductorAuthors(dir, config)).toEqual({
      apps: [],
      people: ['jhancarlosmj'],
      since: null,
    });
    await recordApp(dir, 'demo', 'conductor-demo[bot]', FIRST);
    expect(await readConductorAuthors(dir, config)).toEqual({
      apps: ['conductor-demo[bot]'],
      people: ['jhancarlosmj'],
      since: FIRST.toISOString(),
    });
  });
});
