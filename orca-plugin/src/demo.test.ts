// The demonstration project writes the clone with the Conductor's own writers
// (jhancarlosmj/conductor#21). Each test loads a copy of this checkout's `src/` with one
// of its formats changed, and the demo follows it with no change of its own.
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, test } from 'orca/testing';
import { loadConductor, type Conductor } from './conductor.ts';
import { createDemo, loadFixtures, type Demo } from './demo.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** A copy of this checkout's `src/`, with `from` made `to` in its file `name`. */
const changedCheckout = async (name: string, from: string, to: string): Promise<string> => {
  const copy = await mkdtemp(join(tmpdir(), 'conductor-checkout-'));
  await cp(join(root, 'src'), join(copy, 'src'), { recursive: true });
  const path = join(copy, 'src', name);
  const source = await readFile(path, 'utf8');
  assert.ok(source.includes(from), `src/${name} no longer holds ${from}`);
  await writeFile(path, source.replace(from, to));
  return copy;
};

/** The `format` field of the JSON file at `path`, if it has one. */
const formatOf = async (path: string): Promise<number | undefined> =>
  (JSON.parse(await readFile(path, 'utf8')) as { format?: number }).format;

/** Run `use` on a demo written with the Conductor at `checkout`, then remove both. */
const withDemo = async (
  checkout: string,
  use: (demo: Demo, conductor: Conductor) => Promise<void>,
): Promise<void> => {
  const conductor = await loadConductor(checkout);
  const demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-demo-')), conductor);
  try {
    await use(demo, conductor);
  } finally {
    await rm(demo.dir, { recursive: true, force: true });
    await rm(checkout, { recursive: true, force: true });
  }
};

test('the journals follow the format the Conductor’s FileStore writes', async () => {
  const checkout = await changedCheckout(
    'journal.ts',
    'JSON.stringify({ ticket, events }, null, 2)',
    'JSON.stringify({ ticket, events, format: 2 }, null, 2)',
  );
  await withDemo(checkout, async (demo, conductor) => {
    for (const ticket of [14, 15, 16, 17]) {
      const path = join(conductor.journalDir(demo.clonePath), `${ticket}.json`);
      assert.equal(await formatOf(path), 2, `journal of #${ticket}`);
    }
    // The snapshot from before the event log (ADR 0001) is no format the core writes.
    const legacy = join(conductor.journalDir(demo.clonePath), '18.json');
    assert.equal(await formatOf(legacy), undefined);
  });
});

test('the run logs are named as the Conductor’s runLogFileName names them', async () => {
  const checkout = await changedCheckout(
    'host-files.ts',
    'export const runLogFileName = (branch: string, name: string) =>\n  `${branch',
    'export const runLogFileName = (branch: string, name: string) =>\n  `newer-${branch',
  );
  await withDemo(checkout, async (demo, conductor) => {
    const { runLogFileName } = conductor;
    const running = conductor.branchName({ branchPrefix: 'agent/' }, { number: 13, title: '' });
    assert.equal(basename(demo.runningLogPath), runLogFileName(running, '#13'));
    assert.equal(dirname(demo.reviewingLogPath), conductor.logsDir(demo.clonePath));
    const files = await readdir(conductor.logsDir(demo.clonePath));
    const logs = files.filter((file) => file.endsWith('.log'));
    assert.equal(logs.length, 4);
    for (const log of logs) assert.ok(log.startsWith('newer-'), log);
    // Beside them, the running agent's notes, named by the core (jhancarlosmj/conductor#38).
    assert.deepEqual(
      files.filter((file) => !file.endsWith('.log')),
      [conductor.runNotesFileName(basename(demo.runningLogPath))],
    );
  });
});

test('the running agent’s locks are taken as the Conductor’s acquireLock takes them', async () => {
  const checkout = await changedCheckout(
    'lock.ts',
    'await writeFile(aside, await processIdentity());',
    // A newline after the identity: a holder reads the same, the file does not.
    'await writeFile(aside, `${await processIdentity()}\\n`);',
  );
  await withDemo(checkout, async (demo, conductor) => {
    const { acquireLock, identityOf, lockFileName, slotLock, ticketLock } =
      await loadFixtures(conductor);
    const lock = (name: string) => join(conductor.locksDir(demo.clonePath), lockFileName(name));
    const self = await identityOf(process.pid);
    for (const name of [ticketLock(13), slotLock(0)]) {
      assert.equal(await readFile(lock(name), 'utf8'), `${self}\n`, name);
      // Its holder is there, so no tick could take it now.
      assert.equal(await acquireLock(lock(name)), null, name);
    }
    // The lock a dead tick left: still the demo's own, written by hand.
    assert.equal(await readFile(lock(ticketLock(14)), 'utf8'), '1@never');
  });
});
