// The wizard that walks a person through creating the Conductor's GitHub App
// (#62, ADR 0019), run as a person runs it, with every answer on its
// standard input: a home of its own with a space in it, a key the browser
// "downloaded" that is no real key, and stand-ins for open, gh and curl first
// on PATH, so nothing opens a browser or reaches GitHub.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const WIZARD = fileURLToPath(new URL('../scripts/create-github-app.sh', import.meta.url));
/** The shape of the key GitHub downloads, with nothing of a key inside. */
const DOWNLOADED_KEY =
  '-----BEGIN RSA PRIVATE KEY-----\nnot a key\n-----END RSA PRIVATE KEY-----\n';

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A home with a space in its path, its Downloads holding the key, and the stand-ins' folder. */
const place = async () => {
  const root = await mkdtemp(join(tmpdir(), 'conductor-wizard-'));
  made.push(root);
  const home = join(root, 'my home');
  const bin = join(root, 'bin');
  const calls = join(root, 'calls');
  await mkdir(join(home, 'Downloads'), { recursive: true });
  await mkdir(bin);
  const downloaded = join(home, 'Downloads', 'conductor-demo.2026-12-24.private-key.pem');
  await writeFile(downloaded, DOWNLOADED_KEY, { mode: 0o644 });
  for (const command of ['open', 'gh', 'curl']) {
    await writeFile(
      join(bin, command),
      `#!/bin/sh\nprintf '%s %s\\n' ${command} "$*" >> '${calls}'\n`,
      { mode: 0o755 },
    );
  }
  const run = (answers: readonly string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn('/bin/bash', [WIZARD], {
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env },
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
      child.stdin.end(answers.map((answer) => `${answer}\n`).join(''));
    });
  const called = async () =>
    existsSync(calls) ? (await readFile(calls, 'utf8')).split('\n').filter(Boolean) : [];
  return { home, downloaded, run, called };
};

/** The answers of a whole run: the repository, an organization, the App's id and name, the newest download, and «y» to delete it. */
const ANSWERS = ['', 'owner/demo', 'y', '', '123', 'conductor-demo', '', '', 'y', '', '', ''];

describe('the GitHub App wizard (#62)', () => {
  it('lays the downloaded key in ~/.conductor/ with mode 0600, the folder 0700, and deletes the download', async () => {
    const at = await place();
    // A ~/.conductor/ made before, open to others, as an older tool may leave it.
    await mkdir(join(at.home, '.conductor'), { mode: 0o755 });
    await chmod(join(at.home, '.conductor'), 0o755);

    const result = await at.run(ANSWERS);

    expect(result.code).toBe(0);
    const key = join(at.home, '.conductor', 'github-app-owner.pem');
    expect(await readFile(key, 'utf8')).toBe(DOWNLOADED_KEY);
    expect((await stat(key)).mode & 0o777).toBe(0o600);
    expect((await stat(join(at.home, '.conductor'))).mode & 0o777).toBe(0o700);
    expect(existsSync(at.downloaded)).toBe(false);
    expect(result.stdout).not.toContain('not a key');
  });

  it("asks for ADR 0019's permissions and no workflows, opens only GitHub's pages, and calls no gh nor curl", async () => {
    const at = await place();

    const result = await at.run(ANSWERS);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Contents: Read and write');
    expect(result.stdout).toContain('Issues: Read and write');
    expect(result.stdout).toContain('Pull requests: Read and write');
    expect(result.stdout).toMatch(/Actions: Read-only\s+Checks: Read-only/);
    expect(result.stdout).toContain('Commit statuses: Read-only');
    expect(result.stdout).toContain('Metadata: Read-only');
    expect(result.stdout).toContain('Workflows: deja No access');
    expect(await at.called()).toEqual([
      'open https://github.com/organizations/owner/settings/apps/new',
      'open https://github.com/apps/conductor-demo/installations/new',
    ]);
  });

  it('ends with the init to run, its key path quoted so a home with a space survives the paste', async () => {
    const at = await place();

    const result = await at.run(ANSWERS);

    const key = join(at.home, '.conductor', 'github-app-owner.pem');
    expect(result.stdout).toContain(
      `conductor init 'owner/demo' --app-id 123 --private-key '${key}'`,
    );
  });

  it('never takes the key out of ~/.conductor/, whatever the environment names', async () => {
    const at = await place();
    const elsewhere = join(at.home, 'elsewhere.pem');

    const result = await at.run(ANSWERS, { CONDUCTOR_KEY_PATH: elsewhere });

    expect(result.code).toBe(0);
    expect(existsSync(elsewhere)).toBe(false);
    expect(existsSync(join(at.home, '.conductor', 'github-app-owner.pem'))).toBe(true);
  });

  it("leaves the key of another owner's App alone, one key per owner", async () => {
    const at = await place();
    const other = join(at.home, '.conductor', 'github-app-someone-else.pem');
    await mkdir(join(at.home, '.conductor'), { mode: 0o700 });
    await writeFile(other, "the other App's key\n", { mode: 0o600 });

    const result = await at.run([
      '',
      'Owner/demo',
      'y',
      '',
      '123',
      'conductor-demo',
      '',
      '',
      'y',
      '',
      '',
      '',
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('¿La reemplazo');
    expect(await readFile(other, 'utf8')).toBe("the other App's key\n");
    // GitHub's owners are case-insensitive: one key whatever the case typed.
    expect(await readFile(join(at.home, '.conductor', 'github-app-owner.pem'), 'utf8')).toBe(
      DOWNLOADED_KEY,
    );
  });

  it('keeps a key already there unless the person says to replace it', async () => {
    const at = await place();
    const key = join(at.home, '.conductor', 'github-app-owner.pem');
    await mkdir(join(at.home, '.conductor'), { mode: 0o700 });
    await writeFile(key, 'the key before\n', { mode: 0o600 });

    const result = await at.run(['', 'owner/demo', 'y', '', '123', 'conductor-demo', '', '', 'n']);

    expect(result.code).toBe(1);
    expect(await readFile(key, 'utf8')).toBe('the key before\n');
    expect(existsSync(at.downloaded)).toBe(true);
  });

  it('remembers nothing between runs: it writes no .env and sets no secret', async () => {
    const at = await place();

    const result = await at.run(ANSWERS);

    expect(result.code).toBe(0);
    expect(existsSync(join(at.home, '.env'))).toBe(false);
    expect(result.stdout).not.toContain('remembers');
    const wizard = await readFile(WIZARD, 'utf8');
    for (const name of ['write_env', 'set_secret', 'set_var', 'ask_secret', '_existing']) {
      expect(wizard).not.toContain(name);
    }
  });
});
