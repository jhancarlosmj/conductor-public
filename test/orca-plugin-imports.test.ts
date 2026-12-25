// The Orca panel reads the Conductor only through src/panel-reads.ts, and its demo and
// tests set up a clone through src/panel-fixtures.ts (ADR 0011). ESLint refuses any other
// `#conductor/` import in orca-plugin/; these cases pin that it does.
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const eslint = new ESLint({ cwd: root });

/** The rules that refuse `code`, linted as the file at `path`. */
const refusals = async (path: string, code: string): Promise<string[]> => {
  const [result] = await eslint.lintText(code, { filePath: `${root}${path}` });
  return (result?.messages ?? []).map((message) => message.ruleId ?? message.message);
};

const importOf = (module: string) =>
  `import type { X } from '#conductor/${module}';\nexport type Y = X;\n`;
const typeOf = (module: string) => `export type Y = typeof import('#conductor/${module}');\n`;

describe('the imports of the Conductor in orca-plugin/', () => {
  it('lets every file of the plugin import panel-reads.ts', async () => {
    expect(await refusals('orca-plugin/src/board.ts', importOf('panel-reads.ts'))).toEqual([]);
    expect(await refusals('orca-plugin/src/conductor.ts', typeOf('panel-reads.ts'))).toEqual([]);
  });

  it('refuses any other module of the core, as an import or as a type', async () => {
    for (const [code, rule] of [
      [importOf('journal.ts'), 'no-restricted-imports'],
      [importOf('review.ts'), 'no-restricted-imports'],
      [typeOf('journal.ts'), 'no-restricted-syntax'],
    ] as const) {
      for (const path of ['src/board.ts', 'src/demo.ts', 'src/worker.test.ts']) {
        expect(await refusals(`orca-plugin/${path}`, code)).toEqual([rule]);
      }
    }
  });

  it('lets only the demo and the tests import panel-fixtures.ts', async () => {
    for (const [code, rule] of [
      [importOf('panel-fixtures.ts'), 'no-restricted-imports'],
      [typeOf('panel-fixtures.ts'), 'no-restricted-syntax'],
    ] as const) {
      for (const path of [
        'src/demo.ts',
        'src/worker.test.ts',
        'src/panel.check.ts',
        'scripts/demo.ts',
      ]) {
        expect(await refusals(`orca-plugin/${path}`, code)).toEqual([]);
      }
      for (const path of ['src/worker.ts', 'src/live.ts']) {
        expect(await refusals(`orca-plugin/${path}`, code)).toEqual([rule]);
      }
    }
  });
});
