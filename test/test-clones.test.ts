// Every suite that opens tickets in CONDUCTOR_TEST_REPO removes their clones
// in an afterAll (jhancarlosmj/conductor#87). The suites close their tickets
// directly, never through a tick's closing, so no tick's cleanup removes what
// they leave in CONDUCTOR_TEST_CLONE: the test repository's clone once held
// 461 of them. No type or lint can see that a new suite forgot its afterAll,
// so this test reads every suite that calls createIssue, and runs the helper
// they call on a clone of its own.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { journalDir, runDir, trustedCloneDir, walksDir } from '../src/host-files.ts';
import { removeTestClones } from './github-repo.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Every .ts file under `dir`, relative to the root, but node_modules and dist. */
const sources = async (dir: string): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await readdir(join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sources(path)));
    else if (entry.name.endsWith('.ts')) found.push(path);
  }
  return found;
};

/** The text inside each `afterAll(…)` of `text`, its parentheses balanced. */
const afterAlls = (text: string): string[] => {
  const bodies: string[] = [];
  for (let at = text.indexOf('afterAll('); at !== -1; at = text.indexOf('afterAll(', at + 1)) {
    let depth = 0;
    for (let end = at + 'afterAll'.length; end < text.length; end++) {
      if (text[end] === '(') depth++;
      if (text[end] === ')' && --depth === 0) {
        bodies.push(text.slice(at, end + 1));
        break;
      }
    }
  }
  return bodies;
};

/** The suites that open tickets in the test repository: those that call createIssue. */
const ticketSuites = async (): Promise<string[]> => {
  const suites: string[] = [];
  for (const path of [...(await sources('src')), ...(await sources('test'))]) {
    if (!path.endsWith('.test.ts')) continue;
    if (/\bcreateIssue\(/u.test(await readFile(join(ROOT, path), 'utf8'))) suites.push(path);
  }
  return suites.sort();
};

describe('the suites that open tickets in CONDUCTOR_TEST_REPO (#87)', () => {
  it('are found, so this check is not met by finding none', async () => {
    expect(await ticketSuites()).toEqual(
      expect.arrayContaining([
        'src/trackers/github.github.test.ts',
        'test/parallel.seatbelt.test.ts',
        'test/tick.seatbelt.test.ts',
      ]),
    );
  });

  it('each remove their clones in an afterAll', async () => {
    const without: string[] = [];
    for (const path of await ticketSuites()) {
      const text = await readFile(join(ROOT, path), 'utf8');
      if (!afterAlls(text).some((body) => /\bremoveTestClones\(opened\b/u.test(body))) {
        without.push(path);
      }
    }
    expect(without).toEqual([]);
  });
});

describe('removeTestClones (#87)', () => {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  /** A clone like CONDUCTOR_TEST_CLONE with what `tickets` left: a run clone, walks, a journal. */
  const clone = async (tickets: readonly number[]) => {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-test-clones-'));
    made.push(dir);
    for (const ticket of tickets) {
      await mkdir(join(runDir(dir, ticket), 'clone', '.git'), { recursive: true });
      await mkdir(join(walksDir(dir), String(ticket), 'abc'), { recursive: true });
      await mkdir(journalDir(dir), { recursive: true });
      await writeFile(join(journalDir(dir), `${ticket}.json`), '[]\n');
    }
    return dir;
  };

  it("removes each ticket's clone and walks, and nothing of any other ticket nor any journal", async () => {
    const dir = await clone([7, 8, 9]);

    await removeTestClones([7, 9], dir);

    expect(existsSync(runDir(dir, 7))).toBe(false);
    expect(existsSync(runDir(dir, 9))).toBe(false);
    expect(existsSync(join(walksDir(dir), '7'))).toBe(false);
    expect(existsSync(runDir(dir, 8))).toBe(true);
    expect(existsSync(join(walksDir(dir), '8'))).toBe(true);
    expect(existsSync(join(journalDir(dir), '7.json'))).toBe(true);
    // There was no trusted clone, and none is made to forget a ref in.
    expect(existsSync(trustedCloneDir(dir))).toBe(false);
  });

  it('goes on past a ticket it cannot clean, and says so once all were tried', async () => {
    const dir = await clone([7, 8]);
    await rm(join(walksDir(dir), '7'), { recursive: true });
    await writeFile(join(walksDir(dir), '7'), 'not a folder');

    await expect(removeTestClones([7, 8], dir)).rejects.toThrow(/not a folder/u);
    expect(existsSync(runDir(dir, 8))).toBe(false);
  });

  it('does nothing without a clone to clean', async () => {
    await expect(removeTestClones([7], '')).resolves.toBeUndefined();
  });
});
