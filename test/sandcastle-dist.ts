// The installed Sandcastle's own code, found by what it defines rather than by
// the name of the bundle chunk it landed in, which changes with each release.
// Used by the checks of what the Conductor needs of that version (ADR 0007).
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The installed Sandcastle's dist folder. */
export const sandcastleDist = dirname(fileURLToPath(import.meta.resolve('@ai-hero/sandcastle')));

/** Every .js file of the installed Sandcastle's dist, with its text. */
export const distFiles = async (): Promise<{ path: string; text: string }[]> => {
  const entries = await readdir(sandcastleDist, { recursive: true });
  const files = entries.filter((name) => name.endsWith('.js'));
  return Promise.all(
    files.map(async (name) => ({
      path: name,
      text: await readFile(join(sandcastleDist, name), 'utf8'),
    })),
  );
};

/** The one file of dist that defines `definition`; throws unless exactly one does. */
export const fileDefining = async (definition: string): Promise<{ path: string; text: string }> => {
  const found = (await distFiles()).filter(({ text }) => text.includes(definition));
  if (found.length !== 1) {
    throw new Error(
      `${found.length} files of Sandcastle's dist define ${definition}: ${found.map(({ path }) => path).join(', ')}`,
    );
  }
  return found[0]!;
};

/** The text of `definition` in `text`, up to the next top-level `var`. */
export const body = (text: string, definition: string): string => {
  const start = text.indexOf(definition);
  if (start === -1) throw new Error(`no ${definition} in the text`);
  const end = text.indexOf('\nvar ', start + definition.length);
  return text.slice(start, end === -1 ? undefined : end);
};

/** The module of dist that defines `definition`. */
export const moduleDefining = async <T>(definition: string): Promise<T> => {
  const { path } = await fileDefining(definition);
  return (await import(pathToFileURL(join(sandcastleDist, path)).href)) as T;
};

/** Run one of Sandcastle's own effects on the host, as its sandboxes do (`runOnHost`). */
export const runOnHost = async (effect: unknown): Promise<unknown> => {
  const { Effect_exports: Effect } = await moduleDefining<{
    Effect_exports: {
      provide(layer: unknown): (effect: unknown) => unknown;
      runPromise(effect: unknown): Promise<unknown>;
    };
  }>('var Effect_exports =');
  const { NodeFileSystem_exports: NodeFileSystem } = await moduleDefining<{
    NodeFileSystem_exports: { layer: unknown };
  }>('var NodeFileSystem_exports =');
  return Effect.runPromise(Effect.provide(NodeFileSystem.layer)(effect));
};

/** Sandcastle's removal of a worktree under `<repo>/.sandcastle/worktrees`, run to its end. */
export const removeWorktree = async (worktreePath: string): Promise<void> => {
  const { remove } = await moduleDefining<{ remove: (worktreePath: string) => unknown }>(
    'var remove = (worktreePath)',
  );
  await runOnHost(remove(worktreePath));
};
