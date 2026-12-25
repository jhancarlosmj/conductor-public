// The App's pushes (ADR 0019, jhancarlosmj/conductor#63): an agent's branch, the
// fast-forward of the base and the wiki go over HTTP(S) with the App's token,
// to a git server that takes nothing else, and the token is written to no
// file of the clone that pushed. The server is git's own http-backend on the
// loopback address (test/git-http-server.ts), so this is a host test.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { gitHttpServer, tokenHeader, type GitHttpServer } from '../test/git-http-server.ts';
import { appPush } from './app-writes.ts';
import { hostGit, ownClone } from './host-git.ts';
import { MemoryLocks } from './lock.ts';
import { TrustedClone } from './trusted-clone.ts';
import { GitWiki } from './wiki.ts';

const TOKEN = 'ghs_appPushStandInToken0123456789';

let git: GitFixture;
let server: GitHttpServer;

beforeEach(async () => {
  git = await GitFixture.create({ 'README.md': 'demo\n' });
  server = await gitHttpServer({ 'owner/demo': git.origin }, TOKEN);
});

afterEach(async () => {
  await server.close();
});

/** The App's tokens as a tick holds them: the one of `repo`, or `token` for any repo. */
const tokens = (token = TOKEN) => ({ token: async () => token });

const trustedPath = () => join(git.clone, '.sandcastle', 'trusted');

const trustedOver = (token = TOKEN) =>
  new TrustedClone({
    path: trustedPath(),
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
    pushTo: appPush(tokens(token), 'owner/demo', server.url),
  });

/** Ticket 6's commit on `branch`, received by `trusted` from its own clone. */
const agentCommit = async (trusted: TrustedClone, branch: string) => {
  const own = await git.runClone(6);
  const sha = await own.commitOnBranch(branch, { 'a.txt': 'a\n' });
  await trusted.receive(6, sha, own.clone);
  return sha;
};

/** Every file under `dir`, with what it holds. */
const filesUnder = async (dir: string): Promise<{ path: string; text: string }[]> => {
  const found: { path: string; text: string }[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found.push({ path, text: await readFile(path, 'latin1') });
  }
  return found;
};

/** What `requests` asked to write: the receive-pack posts. */
const receives = () =>
  server.requests.filter(
    (request) => request.method === 'POST' && request.path.endsWith('/git-receive-pack'),
  );

describe("the App's pushes from the trusted clone (jhancarlosmj/conductor#63)", () => {
  it("pushes a branch and fast-forwards the base over HTTP with the App's token", async () => {
    const trusted = trustedOver();
    await trusted.fetchBase();
    const branch = await agentCommit(trusted, 'agent/6-a');

    await trusted.push('agent/6-a', branch);
    expect(await trusted.fastForwardBase(branch)).toBe(true);

    expect(await git.originTip('agent/6-a')).toBe(branch);
    expect(await git.originTip(git.base)).toBe(branch);
    expect(receives()).toHaveLength(2);
    // Every request carried the token, the first included: git never asked without it.
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((request) => request.authorization === tokenHeader(TOKEN))).toBe(
      true,
    );
  });

  it('deletes a branch the same way, under its lease', async () => {
    const trusted = trustedOver();
    await trusted.fetchBase();
    const sha = await agentCommit(trusted, 'agent/6-b');
    await trusted.push('agent/6-b', sha);

    await trusted.deleteRemoteBranch('agent/6-b');

    expect(await git.originTip('agent/6-b')).toBeNull();
    expect(receives()).toHaveLength(2);
  });

  it('leaves the token in no file of the trusted clone, its config included', async () => {
    const trusted = trustedOver();
    await trusted.fetchBase();
    const sha = await agentCommit(trusted, 'agent/6-c');
    await trusted.push('agent/6-c', sha);
    await trusted.fastForwardBase(sha);

    const config = await hostGit(ownClone(trustedPath()), ['config', '--list', '--show-origin']);
    expect(config).not.toContain(TOKEN);
    expect(config).not.toContain(tokenHeader(TOKEN));
    expect(config).not.toMatch(/extraheader/i);
    const holding = (await filesUnder(trustedPath())).filter(
      ({ text }) => text.includes(TOKEN) || text.includes(tokenHeader(TOKEN).slice(6)),
    );
    expect(holding.map(({ path }) => path)).toEqual([]);
  });

  it("fails, and asks for no other credential, when the server refuses the App's token", async () => {
    const trusted = trustedOver('ghs_refused');
    await trusted.fetchBase();
    const sha = await agentCommit(trusted, 'agent/6-d');

    await expect(trusted.push('agent/6-d', sha)).rejects.toThrow(/git push failed/);

    expect(await git.originTip('agent/6-d')).toBeNull();
    expect(receives()).toEqual([]);
  });
});

describe("the App's push of the wiki (jhancarlosmj/conductor#63)", () => {
  const newPage = (path: string, line: string) =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;

  it("pushes the wiki's commit over HTTP with the App's token, and leaves it in no file", async () => {
    const wikiGit = await GitFixture.create({ 'demo/index.md': '# Demo\n' }, 'main');
    const wikiServer = await gitHttpServer({ 'owner/wiki': wikiGit.origin }, TOKEN);
    try {
      const wiki = new GitWiki(
        { clonePath: wikiGit.clone, branch: 'main', paths: ['demo/**'], commitScope: 'demo' },
        ENV,
        appPush(tokens(), 'owner/wiki', wikiServer.url),
      );

      const sha = await wiki.apply(newPage('demo/x.md', 'X.'), 'docs(demo): record X (#5)');

      expect(await wikiGit.originTip('main')).toBe(sha);
      expect(wikiServer.requests.length).toBeGreaterThan(0);
      expect(
        wikiServer.requests.every((request) => request.authorization === tokenHeader(TOKEN)),
      ).toBe(true);
      const holding = (await filesUnder(join(wikiGit.clone, '.git'))).filter(({ text }) =>
        text.includes(TOKEN),
      );
      expect(holding.map(({ path }) => path)).toEqual([]);
    } finally {
      await wikiServer.close();
    }
  });
});
