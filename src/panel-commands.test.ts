// `conductor status|answer|hand-back|triage` (ADR 0022, jhancarlosmj/conductor#71), run as a
// person runs them, on the panel's demonstration project: its configuration in
// ~/.conductor/projects/ of a home of its own, its clone, journals and tick log, and its
// stand-in `gh`, first on the PATH, which notes every call. Each write is checked against
// the `gh` command the panel's worker runs for the same request (orca-plugin/src/thread.test.ts,
// hand-back.test.ts and triage.test.ts check those).
import { spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDemo, DEMO_REPO, type Demo } from '../orca-plugin/src/demo.ts';
import { panelConductor as conductor } from './panel-conductor.ts';
import { loadConfig } from './panel-reads.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

interface Place {
  readonly demo: Demo;
  readonly home: string;
}

const places: string[] = [];

afterEach(async () => {
  for (const dir of places.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** The demo in a home of its own, as `conductor init` and launchd would leave it there. */
const place = async (): Promise<Place> => {
  const home = await mkdtemp(join(tmpdir(), 'conductor-commands-'));
  places.push(home);
  const demo = await createDemo(join(home, 'demo'), conductor, { home });
  const projects = join(home, '.conductor', 'projects');
  const logs = join(home, 'Library', 'Logs', 'conductor');
  await mkdir(projects, { recursive: true });
  await mkdir(logs, { recursive: true });
  await copyFile(demo.configPath, join(projects, 'demo.json'));
  await copyFile(demo.tickLogPath, join(logs, 'demo.log'));
  return { demo, home };
};

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** `conductor <args>`, with `input` on its standard input, as the person at `place` runs it. */
const conductorAt = (
  { demo, home }: Place,
  args: readonly string[],
  input = '',
  { bin, env = {} }: { bin?: string; env?: NodeJS.ProcessEnv } = {},
) =>
  new Promise<Run>((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), ...args], {
      cwd: home,
      // The demo's gh first, and no other gh on the PATH: nothing reaches GitHub.
      env: {
        ...env,
        HOME: home,
        PATH: [
          ...(bin === undefined ? [] : [bin]),
          join(demo.dir, 'bin'),
          dirname(process.execPath),
          '/usr/bin',
          '/bin',
        ].join(':'),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });

/** Each call the stand-in `gh` got, as its arguments. */
const ghCalls = async (demo: Demo): Promise<string[][]> =>
  (await readFile(demo.ghCallsPath, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/\t$/, '').split('\t'));

/** The calls that are no read: the writes. */
/** The REST read of an issue's comments, every page (jhancarlosmj/conductor#63): a GET. */
const COMMENTS_READ =
  /^api\trepos\/demo\/conductor-demo\/issues\/\d+\/comments\?per_page=100\t--paginate\t--slurp$/;

const writes = async (demo: Demo): Promise<string[][]> =>
  (await ghCalls(demo)).filter(
    (args) =>
      !['issue list', 'issue view', 'api graphql', 'label list'].includes(
        args.slice(0, 2).join(' '),
      ) && !COMMENTS_READ.test(args.join('\t')),
  );

const ghInput = (demo: Demo): Promise<string> => readFile(demo.ghInputPath, 'utf8').catch(() => '');

const comment = (n: number) => ['issue', 'comment', String(n), '-R', DEMO_REPO, '--body-file', '-'];
const removeNeedsDecision = (n: number) => [
  'issue',
  'edit',
  String(n),
  '-R',
  DEMO_REPO,
  '--remove-label',
  'needs-decision',
];
const putTriage = (n: number, label: string) => [
  'issue',
  'edit',
  String(n),
  '-R',
  DEMO_REPO,
  '--add-label',
  label,
  '--remove-label',
  'needs-triage',
];

// What status prints is compared with what the panel draws for the same demo in
// orca-plugin/src/status.test.tsx, which Orca's runtime runs.
describe('conductor status (#71)', () => {
  it('reads the board and the last tick, and writes nothing on GitHub', async () => {
    const at = await place();

    const result = await conductorAt(at, ['status', 'demo']);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^demo \(demo\/conductor-demo\)\n/);
    expect((await ghCalls(at.demo)).length).toBeGreaterThan(0);
    expect(await writes(at.demo)).toEqual([]);
  });
});

describe('conductor answer (#71)', () => {
  it('posts the text as the panel posts a comment, and writes nothing else', async () => {
    const at = await place();

    const result = await conductorAt(at, ['answer', 'demo', '15', 'Usa', 'la', 'base.']);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await writes(at.demo)).toEqual([comment(15)]);
    expect(await ghInput(at.demo)).toBe('Usa la base.');
  });

  it('without a text exits with 2 and asks GitHub nothing', async () => {
    const at = await place();

    const result = await conductorAt(at, ['answer', 'demo', '15']);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('uso: conductor answer');
    expect(await ghCalls(at.demo)).toEqual([]);
  });

  it('refuses a ticket off the board as the panel does, without writing', async () => {
    const at = await place();

    const result = await conductorAt(at, ['answer', 'demo', '20', 'Hola']);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('#20 no está en el tablero');
    expect(await writes(at.demo)).toEqual([]);
  });
});

describe('conductor hand-back (#71)', () => {
  it('with a comment posts it, then removes needs-decision, asking nothing', async () => {
    const at = await place();

    const result = await conductorAt(at, ['hand-back', 'demo', '15', 'Sigue', 'con', 'la', 'A.']);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await writes(at.demo)).toEqual([comment(15), removeNeedsDecision(15)]);
    expect(await ghInput(at.demo)).toBe('Sigue con la A.');
  });

  it('without a comment says what happens and writes nothing unless the answer is yes', async () => {
    for (const answer of ['no\n', '\n', '', 'quizá\n']) {
      const at = await place();

      const result = await conductorAt(at, ['hand-back', 'demo', '15'], answer);

      expect(result.code, JSON.stringify(answer)).toBe(1);
      expect(result.stdout).toContain('Sin una respuesta, el Conductor reanuda al agente');
      expect(result.stdout).toContain('¿Devolver #15 sin respuesta?');
      expect(await ghCalls(at.demo)).toEqual([]);
    }
  });

  it('without a comment removes needs-decision once the answer is yes', async () => {
    const at = await place();

    const result = await conductorAt(at, ['hand-back', 'demo', '15'], 'sí\n');

    expect(result.code).toBe(0);
    expect(await writes(at.demo)).toEqual([removeNeedsDecision(15)]);
  });

  it('with --yes skips that confirmation alone', async () => {
    const at = await place();

    const result = await conductorAt(at, ['hand-back', 'demo', '15', '--yes']);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('¿Devolver');
    expect(await writes(at.demo)).toEqual([removeNeedsDecision(15)]);
  });

  it('refuses a ticket in another state as the panel does, without writing', async () => {
    const at = await place();

    const result = await conductorAt(at, ['hand-back', 'demo', '14', '--yes']);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('#14 ya no se puede devolver desde needs-decision');
    expect(await writes(at.demo)).toEqual([]);
  });
});

describe('conductor triage (#71)', () => {
  it('puts the label and removes needs-triage, asking nothing', async () => {
    const at = await place();

    const result = await conductorAt(at, ['triage', 'demo', '20', 'needs-info']);

    expect(result.stderr).toBe('');
    expect(result.stdout).not.toContain('¿');
    expect(result.code).toBe(0);
    expect(await writes(at.demo)).toEqual([putTriage(20, 'needs-info')]);
  });

  it('puts the project ready label for ready-for-agent, as the panel does', async () => {
    const at = await place();

    const result = await conductorAt(at, ['triage', 'demo', '21', 'ready-for-agent']);

    expect(result.code).toBe(0);
    const { readyLabel } = await loadConfig(at.demo.configPath, at.home);
    expect(await writes(at.demo)).toEqual([putTriage(21, readyLabel)]);
  });

  it('fails without writing for a label the repository lacks, so the issue still waits for triage', async () => {
    const at = await place();
    await writeFile(
      join(at.demo.dir, 'tracker', 'labels.json'),
      JSON.stringify([{ name: 'needs-triage' }, { name: 'ready-for-agent' }]),
    );

    const result = await conductorAt(at, ['triage', 'demo', '20', 'spec']);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'no tiene la etiqueta spec, así que no he escrito nada en GitHub',
    );
    expect(await writes(at.demo)).toEqual([]);
  });

  it('fails without writing for a label that is none of the four', async () => {
    for (const label of ['agent:queued', 'bug', 'conductor:paused', 'needs-triage']) {
      const at = await place();

      const result = await conductorAt(at, ['triage', 'demo', '20', label]);

      expect(result.code, label).toBe(1);
      expect(result.stderr).toContain('no es una etiqueta de triaje');
      expect(await writes(at.demo)).toEqual([]);
    }
  });
});

describe("the panel's writes as the person (jhancarlosmj/conductor#63)", () => {
  /**
   * A `gh` before the demo's that notes the credentials each call starts with, then runs
   * the demo's: the panel's writes are the person's, through their own `gh` login.
   */
  const credentialsGh = async (at: Place) => {
    const bin = join(at.home, 'credentials-bin');
    const log = join(at.home, 'credentials.log');
    await mkdir(bin);
    await writeFile(
      join(bin, 'gh'),
      `#!/bin/sh\nprintf '%s %s|%s|%s\\n' "$1" "$2" "\${GH_TOKEN-<unset>}" "\${GH_CONFIG_DIR-<unset>}" >> '${log}'\nexec '${join(at.demo.dir, 'bin', 'gh')}' "$@"\n`,
    );
    await chmod(join(bin, 'gh'), 0o755);
    return {
      bin,
      seen: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean),
    };
  };

  const PERSON_GH = '/person/.config/gh';

  it("answers, hands back and triages with the person's gh, never a token of the App", async () => {
    const runs: [readonly string[], string][] = [
      [['answer', 'demo', '15', 'Usa', 'la', 'base.'], 'issue comment'],
      [['hand-back', 'demo', '15', 'Sigue.'], 'issue edit'],
      [['triage', 'demo', '20', 'needs-info'], 'issue edit'],
    ];
    for (const [args, write] of runs) {
      const at = await place();
      const gh = await credentialsGh(at);

      const result = await conductorAt(at, args, '', {
        bin: gh.bin,
        env: { GH_CONFIG_DIR: PERSON_GH },
      });

      expect(result.stderr, args.join(' ')).toBe('');
      expect(result.code, args.join(' ')).toBe(0);
      const seen = await gh.seen();
      expect(seen, args.join(' ')).toContain(`${write}|<unset>|${PERSON_GH}`);
      expect(seen.every((line) => line.endsWith(`|<unset>|${PERSON_GH}`))).toBe(true);
    }
  });
});
