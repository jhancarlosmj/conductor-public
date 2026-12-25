// The panel's one writer (ADR 0013): a `gh` that fails the post, however it fails, fails
// the post and not the worker.
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before } from 'node:test';
import { assert, test } from 'orca/testing';
import { execGhWithInput } from './comment.ts';

let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'conductor-comment-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const script = async (name: string, body: string): Promise<string> => {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
};

test('a gh that ends before it reads the body fails the post with its message (jhancarlosmj/conductor#39)', async () => {
  const gh = execGhWithInput(await script('gone', 'echo "not logged in" >&2; exit 4'));
  // More than a pipe holds, so the write finds the pipe closed.
  await assert.rejects(
    gh(['issue', 'comment'], 'x'.repeat(4 * 1024 * 1024)),
    /gh issue comment failed: not logged in/,
  );
});

test('a gh that does not answer is stopped and fails the post (jhancarlosmj/conductor#39)', async () => {
  const gh = execGhWithInput(await script('hung', 'exec sleep 30'), 200);
  await assert.rejects(
    gh(['issue', 'comment'], 'Hola.'),
    /gh issue comment failed: no answer in 0.2 s/,
  );
});

test('a gh that reads the body gives its output (jhancarlosmj/conductor#39)', async () => {
  const gh = execGhWithInput(await script('echo', 'cat'));
  assert.equal(await gh(['issue', 'comment'], 'Hola.'), 'Hola.');
});
