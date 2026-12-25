// Loading the Conductor's code (src/conductor.ts): from a checkout, its src/panel-reads.ts,
// and from the installed package, where tsc built src/ to JavaScript and no .ts is left
// (ADR 0021), its src/panel-reads.js (ADR 0022: `conductor panel` runs the worker there).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test } from 'orca/testing';
import { codeChanged, loadConductor } from './conductor.ts';

test('a built package loads its src/panel-reads.js, and names the files it imports', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conductor-built-'));
  try {
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src', 'panel-reads.js'),
      "export * from './journal.js';\nexport { MARK } from './mark.js';\n",
    );
    await writeFile(join(root, 'src', 'journal.js'), "export const JOURNAL = 'journal';\n");
    await writeFile(join(root, 'src', 'mark.js'), "export const MARK = '<!-- conductor -->';\n");
    await writeFile(join(root, 'src', 'tick.js'), "export const TICK = 'tick';\n");

    const conductor = await loadConductor(root);
    const reads = conductor as unknown as Record<string, unknown>;

    assert.equal(reads['JOURNAL'], 'journal');
    assert.equal(reads['MARK'], '<!-- conductor -->');
    assert.deepEqual(conductor.codeFiles, ['journal.js', 'mark.js', 'panel-reads.js']);
    assert.equal(await codeChanged(conductor), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
