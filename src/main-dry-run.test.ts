// `conductor tick <project.json> --dry-run` (jhancarlosmj/conductor#49), run
// as launchd or a person runs it, with a stand-in `gh` first on PATH that
// records every call: the dry run reads GitHub and the journal and
// changes neither GitHub nor the disk.
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { INVALID_CONFIG_EXIT } from './broken-config.ts';
import { ENV } from '../test/git-fixture.ts';
import { QUESTION } from '../test/question-fixture.ts';
import { journalDir, locksDir, runCloneDir, sandboxRunsDir } from './host-files.ts';
import { FileJournal } from './journal.ts';
import { testApp } from '../test/project-config.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** `gh` as the tracker reads issues, over a state file; every call is recorded. */
const FAKE_GH = `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_CALLS, JSON.stringify(args) + '\\n');
const issues = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'));
const verb = args.slice(0, 2).join(' ');
const shape = (i) => ({
  number: i.number, title: 'Ticket ' + i.number, url: 'https://github.com/owner/demo/issues/' + i.number,
  state: i.open === false ? 'CLOSED' : 'OPEN', labels: i.labels.map((name) => ({ name })),
  body: '', author: { login: 'octo' },
  blockedBy: { nodes: [], totalCount: 0 },
});
if (verb === 'issue list') {
  process.stdout.write(JSON.stringify(issues.filter((i) => i.open !== false).map(shape)));
} else if (verb === 'issue view') {
  const issue = issues.find((i) => i.number === Number(args[2]));
  if (!issue) { process.stderr.write('no issue\\n'); process.exit(1); }
  process.stdout.write(JSON.stringify({ ...shape(issue), body: '' }));
} else if (args[0] === 'api' && /^repos\\/owner\\/demo\\/issues\\/\\d+\\/comments\\?per_page=100$/.test(args[1])) {
  // Its comments as GitHub's REST API gives them, every page (jhancarlosmj/conductor#63).
  process.stdout.write('[[]]');
} else {
  process.stderr.write('the stand-in does not know gh ' + args.join(' ') + '\\n');
  process.exit(1);
}
`;

const git = (cwd: string, ...args: string[]) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { env: ENV });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(out))));
  });

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Every path under `dir`, with its time and, for a file, its bytes. */
const snapshot = async (dir: string): Promise<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    const info = await stat(path);
    out[path] = entry.isFile() ? `${info.mtimeMs}:${await readFile(path, 'utf8')}` : 'dir';
  }
  return out;
};

const run = (args: readonly string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, 'src/cli.ts'), 'tick', ...args], {
      cwd: ROOT,
      env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

describe('main.ts --dry-run (#49)', () => {
  it('says what a tick would do, starts no sandbox, and writes nothing on GitHub, in the journal or in the locks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'conductor-main-dry-'));
    made.push(root);
    const bin = join(root, 'bin');
    const clonePath = join(root, 'clone');
    await mkdir(bin);
    await mkdir(join(clonePath, '.git'), { recursive: true });
    await writeFile(join(bin, 'gh'), `#!${process.execPath}\n${FAKE_GH}`);
    await chmod(join(bin, 'gh'), 0o755);
    const state = join(root, 'issues.json');
    await writeFile(
      state,
      JSON.stringify([
        { number: 1, labels: [] },
        { number: 3, labels: ['ready-for-agent', 'agent:queued', 'agent:review'] },
        { number: 4, labels: ['ready-for-agent', 'agent:running'] },
        { number: 6, labels: ['ready-for-agent', 'agent:review'] },
        { number: 7, labels: ['ready-for-agent'] },
        { number: 12, labels: ['ready-for-agent'] },
        // Untriaged: the tick would triage it.
        { number: 20, labels: ['bug'] },
      ]),
    );
    const journal = new FileJournal(journalDir(clonePath));
    // #6's agent ended on a commit its run clone's branch still holds.
    const run6 = runCloneDir(clonePath, 6);
    await mkdir(run6, { recursive: true });
    await git(run6, 'init', '--quiet', '-b', 'agent/6-x');
    await git(run6, 'commit', '--quiet', '--allow-empty', '-m', 'Add the greeting');
    const sha6 = await git(run6, 'rev-parse', 'HEAD');
    await journal.record(6, {
      type: 'attempt',
      kind: 'launch',
      branch: 'agent/6-x',
      sessionId: 'session-6',
      sha: sha6,
      completed: true,
      closingRequest: { criteria: [] },
    });
    await journal.record(12, {
      type: 'attempt',
      kind: 'launch',
      branch: 'agent/12-x',
      sessionId: 'session-1',
      completed: true,
    });
    await journal.record(12, { type: 'question', ...QUESTION });
    await mkdir(locksDir(clonePath), { recursive: true });
    const config = join(root, 'demo.json');
    await writeFile(
      config,
      JSON.stringify({
        name: 'demo',
        tracker: { kind: 'github', repo: 'owner/demo' },
        clonePath,
        baseBranch: 'main',
        branchPrefix: 'agent/',
        maxParallelTickets: 4,
        pinnedIssue: 1,
        trustedAuthors: ['octo'],
        ...testApp(join(root, 'home')),
        agent: { model: 'claude-test' },
      }),
    );
    const calls = join(root, 'gh-calls');
    const before = await snapshot(clonePath);

    const result = await run([config, '--dry-run'], {
      HOME: join(root, 'home'),
      PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      FAKE_GH_STATE: state,
      FAKE_GH_CALLS: calls,
    });

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout.split('\n')).toEqual([
      'demo (owner/demo): tick en seco, no escribe nada.',
      '- Huecos libres: 4 de 4.',
      '- #3: tiene varias etiquetas de estado: lo pasaría a `needs-decision`.',
      '- #4: lo dejó a medias un tick que murió: lo pasaría a `needs-decision`.',
      '- #6: revisaría el commit del agente y daría el veredicto.',
      '- #7: lo lanzaría: un agente nuevo en su rama.',
      '- #12: su pregunta sigue sin respuesta: lo devolvería a `needs-decision`.',
      '- #20 (triaje): la triaría: el modelo propondría una etiqueta y le pondría `needs-triage`.',
      '',
    ]);
    const verbs = (await readFile(calls, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as string[]).slice(0, 2).join(' '))
      .map((verb) => verb.replace(/^api repos\/owner\/demo\/issues\/\d+\//, 'api …/'));
    // The comments are read by REST, a GET: the one read that is not a listing or a view.
    expect(new Set(verbs)).toEqual(
      new Set(['issue list', 'issue view', 'api …/comments?per_page=100']),
    );
    // No sandbox was started: every run site declares its run before it starts
    // its sandbox (ADR 0010; run-site.test.ts), and none was declared.
    await expect(stat(sandboxRunsDir(clonePath))).rejects.toThrow(/ENOENT/);
    // Not a file of the clone changed or appeared: no journal event, of a ticket or
    // of the triage, no lock, no sweep, and no sandbox run declared.
    expect(await snapshot(clonePath)).toEqual(before);
  });

  it('a dry run that cannot read GitHub fails with 1 and one line that says why', async () => {
    const root = await mkdtemp(join(tmpdir(), 'conductor-main-dry-'));
    made.push(root);
    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'gh'), '#!/bin/sh\necho "HTTP 502: Bad Gateway" >&2\nexit 1\n');
    await chmod(join(bin, 'gh'), 0o755);
    const config = join(root, 'demo.json');
    await writeFile(
      config,
      JSON.stringify({
        name: 'demo',
        tracker: { kind: 'github', repo: 'owner/demo' },
        clonePath: join(root, 'clone'),
        baseBranch: 'main',
        branchPrefix: 'agent/',
        pinnedIssue: 1,
        trustedAuthors: ['octo'],
        ...testApp(join(root, 'home')),
        agent: { model: 'claude-test' },
      }),
    );

    const result = await run([config, '--dry-run'], {
      HOME: join(root, 'home'),
      PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      'El tick en seco falló: gh issue view failed: HTTP 502: Bad Gateway\n',
    );
    expect(result.stdout).toBe('');
  });

  it('takes a project by name, from the projects folder (#69)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'conductor-main-dry-'));
    made.push(root);
    const bin = join(root, 'bin');
    const projects = join(root, 'projects');
    await mkdir(bin);
    await mkdir(projects);
    await writeFile(join(bin, 'gh'), '#!/bin/sh\necho "HTTP 502: Bad Gateway" >&2\nexit 1\n');
    await chmod(join(bin, 'gh'), 0o755);
    await writeFile(
      join(projects, 'demo.json'),
      JSON.stringify({
        name: 'demo',
        tracker: { kind: 'github', repo: 'owner/demo' },
        clonePath: join(root, 'clone'),
        baseBranch: 'main',
        branchPrefix: 'agent/',
        pinnedIssue: 1,
        trustedAuthors: ['octo'],
        ...testApp(join(root, 'home')),
        agent: { model: 'claude-test' },
      }),
    );
    // The key's folder is the child's HOME, never the HOME of this run, which
    // a sandbox gives a folder of its own while the child, with no HOME,
    // falls back to the user's (jhancarlosmj/conductor#75).
    const env = {
      HOME: join(root, 'home'),
      PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    };

    // It loaded the JSON: only GitHub, the next step, stops it.
    const found = await run(['demo', '--projects-dir', projects, '--dry-run'], env);
    expect(found.stderr).toBe(
      'El tick en seco falló: gh issue view failed: HTTP 502: Bad Gateway\n',
    );

    const missing = await run(['other', '--projects-dir', projects, '--dry-run'], env);
    // A JSON that is missing is a broken configuration (#79).
    expect(missing.code).toBe(INVALID_CONFIG_EXIT);
    expect(missing.stderr).toContain(`cannot read ${join(projects, 'other.json')}`);
  });

  it('refuses an argument it does not know, and says how to use it', async () => {
    const result = await run(['projects/demo.json', '--dry'], { PATH: process.env['PATH'] ?? '' });

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--dry-run');
  });
});
