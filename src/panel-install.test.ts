// `conductor panel install` (ADR 0022, jhancarlosmj/conductor#74), as a person runs it:
// through src/cli.ts, with a stand-in `orca` on the PATH or none. No test reaches the
// host's Orca. src/package.test.ts runs it from the installed package, and
// src/project-init.test.ts checks that init, the doctor and its dry run call no `orca`.
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../test/init-place.ts';
import { standInOrca } from '../test/orca-stand-in.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN = join(ROOT, 'orca-plugin');

let bin = '';

beforeEach(async () => {
  bin = await mkdtemp(join(tmpdir(), 'conductor-panel-install-'));
});

afterEach(() => rm(bin, { recursive: true, force: true }));

const conductor = (args: readonly string[], env: NodeJS.ProcessEnv = {}) =>
  runCli(join(ROOT, 'src/cli.ts'), args, {
    cwd: '/',
    env: { PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), ...env },
  });

describe('conductor panel install (#74)', () => {
  it('without the Orca CLI, fails and says so, what to do, and that the panel runs without Orca', async () => {
    const result = await conductor(['panel', 'install']);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('No encuentro la CLI de Orca (orca) en el PATH');
    expect(result.stderr).toContain('conductor panel install');
    expect(result.stderr).toMatch(/Sin Orca, .*`conductor panel`/);
  });

  it('gives the Orca CLI the plugin’s folder, then says which folder to set in its settings', async () => {
    const orcaCalls = await standInOrca(bin);

    const result = await conductor(['panel', 'install']);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await orcaCalls()).toEqual([['plugin', 'install', PLUGIN]]);
    // What Orca says reaches the person.
    expect(result.stdout).toContain('orca stand-in');
    expect(result.stdout).toContain('«Checkout del Conductor»');
    expect(result.stdout).toContain(ROOT.replace(/\/$/, ''));
  });

  it('when Orca asks for approval, approves nothing itself and says how to go on', async () => {
    const orcaCalls = await standInOrca(bin);

    const result = await conductor(['panel', 'install'], { FAKE_ORCA_EXIT: '3' });

    expect(result.code).toBe(3);
    expect(await orcaCalls()).toEqual([['plugin', 'install', PLUGIN]]);
    expect(result.stderr).toContain('conductor panel install --approve <huella>');
    expect(result.stdout).not.toContain('«Checkout del Conductor»');
  });

  it('passes the fingerprint the person approves to Orca', async () => {
    const orcaCalls = await standInOrca(bin);

    const result = await conductor(['panel', 'install', '--approve', 'ap1-abc']);

    expect(result.code).toBe(0);
    expect(await orcaCalls()).toEqual([['plugin', 'install', PLUGIN, '--approve', 'ap1-abc']]);
  });

  it('when Orca fails, fails with its code and does not say the plugin is installed', async () => {
    await standInOrca(bin);

    const result = await conductor(['panel', 'install'], { FAKE_ORCA_EXIT: '1' });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Orca no instaló el complemento');
    expect(result.stdout).not.toContain('«Checkout del Conductor»');
  });

  // Orca 1.4.321: an install over the plugin already installed is no error. From the same
  // folder it replaces the copy, whatever its version, and keeps the approval.
  it('over the plugin already installed, says this version replaces the one there was', async () => {
    await standInOrca(bin);
    const says =
      'Installed local.conductor-flow 0.2.0 (was 0.1.0): it asks for nothing new, so it kept its approval.';

    const result = await conductor(['panel', 'install'], { FAKE_ORCA_SAYS: says });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(says);
    expect(result.stdout).toContain('Si ya tenías el complemento, esta versión lo sustituye');
  });

  // From another folder, as from a checkout's to the package's, it asks for approval again.
  it('over one installed from another folder, says the old one stays until the person approves', async () => {
    await standInOrca(bin);

    const result = await conductor(['panel', 'install'], { FAKE_ORCA_EXIT: '3' });

    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      'Si ya tenías el complemento, sigue como estaba hasta entonces',
    );
  });

  it('--help prints its usage, and an option or argument it does not know exits with 2; none calls Orca', async () => {
    const orcaCalls = await standInOrca(bin);

    const help = await conductor(['panel', 'install', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/^uso: conductor panel install /);
    for (const extra of ['--frobnicate', 'other']) {
      const refused = await conductor(['panel', 'install', extra]);
      expect(refused.code, extra).toBe(2);
      expect(refused.stderr).toContain('uso: conductor panel install ');
    }
    expect(await orcaCalls()).toEqual([]);
  });

  it('conductor panel names it in its usage', async () => {
    expect((await conductor(['panel', '--help'])).stdout).toContain('conductor panel install');
  });

  it('is the one module of the Conductor that names the orca command', async () => {
    const naming: string[] = [];
    for (const folder of ['src', 'bin', 'scripts', 'templates']) {
      for (const entry of await readdir(join(ROOT, folder), {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile() || entry.name.endsWith('.test.ts')) continue;
        const path = join(entry.parentPath, entry.name);
        // `orca-plugin`, the folder, is not the command.
        if (/\borca\b(?!-)/.test(await readFile(path, 'utf8'))) {
          naming.push(path.slice(ROOT.length));
        }
      }
    }

    expect(naming).toEqual(['src/panel-install.ts']);
  });
});
