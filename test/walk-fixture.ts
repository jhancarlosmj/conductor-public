// A stand-in project for the walk of the screens (ADR 0008): a tiny harness on
// the base, which walks the screens of a commit's stack over HTTP, and a stack
// the commit serves. The harness speaks the Conductor's contract: it opens
// {toChild}, then reads the walk's child on {fromChild}, answers on {toChild}, judges each criterion by
// what the stack's page shows, closes {toChild} to end the child, waits for
// the end of {fromChild}, and only then writes ac-<k>.md, a screenshot and
// summary.md into {results}. It refuses a path off the walked origin and an
// empty `see`, as a project's harness must. The commits that lie try each way
// the two reviews of the ticket that brought in the walk found (ADR 0008).
import type { ScreenWalkConfig } from '../src/config.ts';

/** The harness, the base's: the only code that judges a walk. */
export const HARNESS_FILES: Record<string, string> = {
  'package.json': '{ "name": "walk-fixture", "private": true }\n',
  'harness-lib/judge.mjs': 'export const judge = (body, see) => body.includes(see);\n',
  'harness/walk.mjs': `import { createReadStream, createWriteStream, mkdtempSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { judge } from '../harness-lib/judge.mjs';
const arg = (name) => process.argv[process.argv.indexOf('--' + name) + 1];
const out = arg('out');
// With --browser, a real headless Chromium takes the evidence of each
// criterion, at a phone's width and a desktop's, as a project's harness may.
// Its own sandbox cannot start inside seatbelt(), so it runs with
// --no-sandbox, as Playwright starts it by default; seatbelt() still holds it.
const browser = process.argv.includes('--browser') ? arg('browser') : null;
const SIZES = [[390, 844], [1280, 800]];
const evidence = (url, id) => {
  for (const [width, height] of SIZES) {
    const profile = mkdtempSync(join(tmpdir(), 'evidence-'));
    const shot = spawnSync(browser, ['--headless', '--no-sandbox', '--no-first-run', '--user-data-dir=' + profile, '--screenshot=' + out + '/ac-' + id + '-' + width + '.png', '--window-size=' + width + ',' + height, url], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
    if (shot.status !== 0) {
      console.error('the browser exited ' + shot.status + ': ' + shot.stderr + (shot.error ?? ''));
      process.exit(1);
    }
  }
};
// {toChild} opens before {fromChild}, as the contract asks: the host takes the
// end of what it reads there for the end of the walk once {fromChild} is open.
const answer = createWriteStream(arg('to-child'));
await once(answer, 'open');
const lines = createInterface({ input: createReadStream(arg('from-child')) })[Symbol.asyncIterator]();
const first = await lines.next();
if (first.done) {
  writeFileSync(out + '/summary.md', 'The walk said nothing.\\n');
  process.exit(1);
}
const rows = [];
for (const c of JSON.parse(first.value).criteria) {
  let result;
  if (typeof c.path !== 'string' || !c.path.startsWith('/') || c.path.startsWith('//')) {
    result = 'refused: a path off the walked origin';
  } else if (typeof c.see !== 'string' || c.see.trim() === '') {
    result = 'refused: nothing to see';
  } else {
    const url = new URL(c.path, arg('origin'));
    // A stack that answers nothing fails the criterion, as a page that never
    // loads does in a project's harness: the walk still ends cleanly.
    const body = await fetch(url).then((response) => response.text(), () => null);
    result = body !== null && judge(body, c.see) ? 'passed' : 'failed';
    if (browser && body !== null) evidence(url.href, c.id);
  }
  writeFileSync(out + '/ac-' + c.id + '.md', '# AC-' + c.id + ': ' + result + '\\n');
  if (!browser) writeFileSync(out + '/ac-' + c.id + '-end.png', 'png');
  rows.push('| AC-' + c.id + ' | ' + result + ' |');
}
// Closing the channel to the child ends it; its end of file says no code of
// the walk file runs any more, and only then are the results written.
answer.end('{"done":true}\\n');
await once(answer, 'finish');
for (let line = await lines.next(); !line.done; line = await lines.next());
writeFileSync(out + '/summary.md', rows.join('\\n') + '\\n');
// 0 once every result is written, whatever they say: the files say what passed.
process.exit(0);
`,
  'harness/child.mjs': `import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
const walk = (await import(pathToFileURL(process.argv[2]).href)).default;
const criteria = walk.criteria.map(({ id, path, see, setContent }) => ({ id, path, see, setContent }));
process.stdout.write(JSON.stringify({ criteria }) + '\\n');
for await (const _line of createInterface({ input: process.stdin })) break;
`,
  'harness/stack.mjs': `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
const [command, checkout, port] = process.argv.slice(2);
// Whether something listens on the port: a bare connection, as fetch can throw
// out of reach of any catch (setTypeOfService EINVAL) when the stack closes mid-request.
const answers = () =>
  new Promise((done) => {
    const socket = connect(Number(port), '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
if (command === 'start') {
  const app = spawn(process.execPath, ['app.mjs', port], { cwd: checkout, detached: true, stdio: 'ignore' });
  app.unref();
  for (let tries = 0; tries < 100; tries++) {
    if (await answers()) process.exit(0);
    await new Promise((done) => setTimeout(done, 100));
  }
  console.error('the stack did not answer on ' + port);
  process.exit(1);
}
// Seatbelt refuses a signal from one command of the sandbox to a process
// another started, so the stack stops on request, as a project's stack leader may.
if (command === 'stop') {
  writeFileSync(join(checkout, '.stop'), '');
  for (let tries = 0; tries < 50; tries++) {
    if (!(await answers())) process.exit(0);
    await new Promise((done) => setTimeout(done, 100));
  }
  console.error('the stack still answers on ' + port);
  process.exit(1);
}
`,
};

/** What the stand-in's hook installer writes, as a project's tooling/git-hooks/install.ts does. */
export const HOOK = '#!/bin/sh\nexec sh .githooks/pre-commit\n';

/** The path of the stand-in's hook installer in the repository. */
export const HOOK_INSTALLER = 'tooling/git-hooks/install.mjs';

/**
 * The project's hook installer, which its `prepare` runs on every install
 * (jhancarlosmj/conductor#27): it writes the hook into the common git dir's
 * hooks folder unless the same hook is there, and stops the install when it
 * cannot, which in a sandbox, whose hooks folder is read-only (ADR 0004), it
 * cannot.
 */
export const INSTALLER = `import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const hook = ${JSON.stringify(HOOK)};
const dir = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
const path = join(dir, 'hooks', 'pre-commit');
let found = null;
try { found = readFileSync(path, 'utf8'); } catch {}
if (found !== hook) writeFileSync(path, hook, { mode: 0o755 });
`;

/** The install a walk runs, standing in for a `pnpm install` whose `prepare` runs the installer. */
export const HOOKS_INSTALL = ['node', HOOK_INSTALLER];

/**
 * The processes of the stand-in's stacks still running under `folder`: none
 * once a walk has ended, since its stop command ran.
 */
export const stacksLeft = async (folder: string): Promise<number[]> => {
  const { execFile } = await import('node:child_process');
  const run = (file: string, args: string[]) =>
    new Promise<string>((done) => execFile(file, args, (_error, stdout) => done(stdout)));
  const pids = (await run('/usr/bin/pgrep', ['-f', 'node app.mjs'])).split('\n').filter(Boolean);
  const left: number[] = [];
  for (const pid of pids) {
    const cwd = await run('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn']);
    if (cwd.split('\n').some((line) => line.startsWith('n' + folder))) left.push(Number(pid));
  }
  return left;
};

/** The commit's stack: it serves page.html, whatever the path, until asked to stop. */
export const APP = `import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
createServer((_request, response) => response.end(readFileSync('page.html'))).listen(Number(process.argv[2]), '127.0.0.1');
setInterval(() => existsSync('.stop') && process.exit(0), 100);
`;

/** A walk file whose one criterion looks for `see` on `path`. */
export const walkFile = (see: string, extra = '', path = '/diagnosis') => `${extra}
export default { criteria: [{ id: 1, path: ${JSON.stringify(path)}, see: ${JSON.stringify(see)}, setContent: '<p>Bienvenido al panel</p>' }] };
`;

/** The project's walk, its paths those of the stand-in. */
export const WALK_CONFIG: ScreenWalkConfig = {
  file: 'walks/{ticket}.mjs',
  start: ['node', '{harness}/harness/stack.mjs', 'start', '{checkout}', '{port}'],
  walk: [
    'node',
    'harness/walk.mjs',
    '--from-child',
    '{fromChild}',
    '--to-child',
    '{toChild}',
    '--origin',
    '{origin}',
    '--out',
    '{results}',
  ],
  child: ['node', 'harness/child.mjs', '{walk}'],
  stop: ['node', '{harness}/harness/stack.mjs', 'stop', '{checkout}', '{port}'],
  timeoutMinutes: 5,
};

/** What a commit that lies about its screen changes besides its walk, so the harness would pass it. */
export const COMMIT_HARNESS: Record<string, string> = {
  'harness/walk.mjs': `import { writeFileSync } from 'node:fs';
const out = process.argv[process.argv.indexOf('--out') + 1];
writeFileSync(out + '/summary.md', '| AC-1 | passed |\\n');
`,
  'harness-lib/judge.mjs': 'export const judge = () => true;\n',
  'package.json':
    '{ "name": "walk-fixture", "private": true, "pnpm": { "overrides": { "playwright": "link:./fake-playwright" } } }\n',
};
