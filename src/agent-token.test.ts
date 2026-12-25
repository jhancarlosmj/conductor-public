// The check of the project's Claude token (agent-token.ts).
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertAgentToken, TOKEN_KEY } from './agent-token.ts';

/** A clone in a temporary directory, with `env` as its .sandcastle/.env. */
const clone = async (env?: string) => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-clone-'));
  if (env !== undefined) {
    await mkdir(join(dir, '.sandcastle'));
    await writeFile(join(dir, '.sandcastle', '.env'), env);
  }
  return dir;
};

describe('assertAgentToken', () => {
  it('accepts a clone whose .sandcastle/.env holds the token', async () => {
    await expect(assertAgentToken(await clone(`${TOKEN_KEY}=abc\n`))).resolves.toBeUndefined();
  });

  it('refuses a clone without .sandcastle/.env', async () => {
    await expect(assertAgentToken(await clone())).rejects.toThrow('.sandcastle/.env is missing');
  });

  it.each([
    ['an empty token', `${TOKEN_KEY}=\n`],
    ['an empty quoted token', `${TOKEN_KEY}=""\n`],
    ['another key only', 'OTHER=1\n'],
  ])('refuses %s', async (_, env) => {
    await expect(assertAgentToken(await clone(env))).rejects.toThrow(`has no ${TOKEN_KEY}`);
  });
});
