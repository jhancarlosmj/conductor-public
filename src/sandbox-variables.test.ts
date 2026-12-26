// The names of the sandbox's variables live in a module of their own, which
// config.ts reads without loading Sandcastle (jhancarlosmj/conductor#83).
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BROWSERS_VARIABLE,
  isReservedVariable,
  LOCKS_VARIABLE,
  SANDBOX_OWN_VARIABLES,
  SANDBOX_VARIABLE,
  STORE_VARIABLE,
} from './sandbox-variables.ts';

const SRC = dirname(fileURLToPath(import.meta.url));

/** The modules `file` loads as it runs: every import and export but those of types alone. */
const loadedBy = async (file: string): Promise<string[]> => {
  const code = await readFile(file, 'utf8');
  const sources: string[] = [];
  for (const match of code.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+'([^']+)'/gmsu)) {
    sources.push(match[1] as string);
  }
  for (const match of code.matchAll(/^import\s+'([^']+)'/gmu)) sources.push(match[1] as string);
  return sources;
};

/** Every module `entry` loads, its own files followed through. */
const graphOf = async (entry: string): Promise<Set<string>> => {
  const seen = new Set<string>();
  const walk = async (file: string) => {
    for (const source of await loadedBy(file)) {
      if (!source.startsWith('.')) {
        seen.add(source);
        continue;
      }
      const path = join(dirname(file), source);
      if (seen.has(path)) continue;
      seen.add(path);
      await walk(path);
    }
  };
  await walk(entry);
  return seen;
};

describe('the sandbox variables', () => {
  it('import nothing', async () => {
    expect(await loadedBy(join(SRC, 'sandbox-variables.ts'))).toEqual([]);
  });

  it("are read by config.ts, which loads nothing of Sandcastle's", async () => {
    const graph = await graphOf(join(SRC, 'config.ts'));

    expect(graph).toContain(join(SRC, 'sandbox-variables.ts'));
    expect([...graph].filter((module) => module.startsWith('@ai-hero/sandcastle'))).toEqual([]);
  });

  it('reserve every variable the sandbox sets of its own', () => {
    expect(SANDBOX_OWN_VARIABLES).toEqual([
      BROWSERS_VARIABLE,
      SANDBOX_VARIABLE,
      STORE_VARIABLE,
      LOCKS_VARIABLE,
    ]);
    expect(SANDBOX_OWN_VARIABLES.filter((name) => !isReservedVariable(name))).toEqual([]);
  });

  it('reserve what the agent, Node, git and the loader read, and leave a service its own', () => {
    for (const name of ['HOME', 'PATH', 'NODE_OPTIONS', 'CLAUDE_X', 'GIT_DIR', 'DYLD_X']) {
      expect(isReservedVariable(name)).toBe(true);
    }
    expect(isReservedVariable('TEST_POSTGRES_URL')).toBe(false);
  });
});
