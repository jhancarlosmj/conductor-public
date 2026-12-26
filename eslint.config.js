import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * The Orca panel reads the Conductor only through src/panel-reads.ts, and only its demo
 * and tests reach src/panel-fixtures.ts (ADR 0011). Both rules below refuse any other
 * `#conductor/` module, as an import and as `typeof import(…)`.
 */
const coreImportsBut = (allowed) => {
  const message = `The panel reads the Conductor only through ${allowed.join(' or ')} (ADR 0011).`;
  const others = allowed.map((module) => `:not([source.value="#conductor/${module}"])`);
  return {
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          {
            regex: `^#conductor/(?!(${allowed.map((module) => module.replaceAll('.', '\\.')).join('|')})$)`,
            message,
          },
        ],
      },
    ],
    'no-restricted-syntax': [
      'error',
      {
        selector: `TSImportType[source.value=/^#conductor\\//]${others.join('')}`,
        message,
      },
    ],
  };
};

/** The demo and the tests, which set up a clone as a tick would leave it. */
const fixtureUsers = [
  'orca-plugin/src/demo.ts',
  'orca-plugin/src/panel.check.ts',
  'orca-plugin/src/**/*.test.{ts,tsx}',
  'orca-plugin/scripts/**',
];

export default tseslint.config(
  // .orca/ holds the typings Orca writes into the panel's folder; dist/ is tsc's build;
  // .package/ is what pnpm packs from.
  { ignores: ['**/node_modules/**', '**/coverage/**', '**/.orca/**', 'dist/**', '.package/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ['orca-plugin/**/*.{ts,tsx}'], rules: coreImportsBut(['panel-reads.ts']) },
  {
    files: fixtureUsers,
    rules: coreImportsBut(['panel-reads.ts', 'panel-fixtures.ts']),
  },
);
