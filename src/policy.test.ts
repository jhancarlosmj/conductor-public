import { describe, expect, it } from 'vitest';
import { parsePolicy, PolicyError, protectedAmong, pathReviewersFor } from './policy.ts';

const valid = {
  protectedPaths: ['.github/**', 'docs/adr/*.md'],
  verdictReviewer: { prompt: '.claude/agents/release-reviewer.md', model: 'm', effort: 'high' },
};

describe('parsePolicy', () => {
  it('reads a valid policy', () => {
    expect(parsePolicy(JSON.stringify(valid))).toEqual({
      protectedPaths: valid.protectedPaths,
      verdictReviewer: {
        prompt: valid.verdictReviewer.prompt,
        settings: { model: 'm', effort: 'high' },
      },
      pathReviewers: [],
      hostChecks: [],
    });
  });

  it('reads the checks a person runs on the host before pushing a protected change', () => {
    const text = JSON.stringify({ ...valid, hostChecks: ['pnpm run check:panel'] });

    expect(parsePolicy(text).hostChecks).toEqual(['pnpm run check:panel']);
  });

  it.each([
    ['text that is not JSON', '{'],
    ['no protected paths', JSON.stringify({ ...valid, protectedPaths: undefined })],
    ['an empty glob', JSON.stringify({ ...valid, protectedPaths: [''] })],
    [
      'a glob git paths never match',
      JSON.stringify({ ...valid, protectedPaths: ['./.github/**'] }),
    ],
    ['no reviewer', JSON.stringify({ ...valid, verdictReviewer: undefined })],
    [
      'a prompt outside the repository',
      JSON.stringify({ ...valid, verdictReviewer: { prompt: '../x.md', model: 'm' } }),
    ],
    [
      'an unknown effort',
      JSON.stringify({ ...valid, verdictReviewer: { prompt: 'x.md', model: 'm', effort: 'huge' } }),
    ],
    [
      'a prompt git would name without its leading ./',
      JSON.stringify({ ...valid, verdictReviewer: { ...valid.verdictReviewer, prompt: './x.md' } }),
    ],
    [
      'a prompt with a . inside',
      JSON.stringify({
        ...valid,
        verdictReviewer: { ...valid.verdictReviewer, prompt: 'a/./x.md' },
      }),
    ],
    ['host checks that are not a list', JSON.stringify({ ...valid, hostChecks: 'pnpm run x' })],
    ['an empty host check', JSON.stringify({ ...valid, hostChecks: ['  '] })],
  ])('refuses %s', (_, text) => {
    expect(() => parsePolicy(text)).toThrow(PolicyError);
  });
});

describe('parsePolicy on the reviewer settings', () => {
  const reviewer = (settings: Record<string, unknown>) =>
    JSON.stringify({ ...valid, verdictReviewer: { prompt: 'x.md', ...settings } });

  it('reads a turn limit for the reviewer', () => {
    expect(parsePolicy(reviewer({ model: 'm', maxTurns: 12 })).verdictReviewer).toEqual({
      prompt: 'x.md',
      settings: { model: 'm', maxTurns: 12 },
    });
  });

  it.each([
    ['no model', {}, 'verdictReviewer.model must be a non-empty string'],
    ['an empty model', { model: ' ' }, 'verdictReviewer.model must be a non-empty string'],
    [
      'an unknown effort',
      { model: 'm', effort: 'huge' },
      'verdictReviewer.effort must be one of low, medium, high, xhigh, max',
    ],
    [
      'a turn limit that is not a positive integer',
      { model: 'm', maxTurns: 0 },
      'verdictReviewer.maxTurns must be a positive integer',
    ],
  ])('names the problem with %s', (_, settings, message) => {
    expect(() => parsePolicy(reviewer(settings))).toThrow(new PolicyError(message));
  });
});

describe('protectedAmong', () => {
  const policy = parsePolicy(JSON.stringify(valid));

  it('keeps the paths a glob covers, at any depth for **', () => {
    expect(
      protectedAmong(
        ['.github/workflows/ci.yml', 'docs/adr/0001-x.md', 'docs/adr/sub/x.md', 'src/a.ts'],
        policy,
        '.conductor/policy.json',
      ),
    ).toEqual(['.github/workflows/ci.yml', 'docs/adr/0001-x.md']);
  });

  it('keeps a path whose name, or a folder of it, starts with a dot, as any other (jhancarlosmj/conductor#75)', () => {
    const dotted = ['.gitignore', '.claude/settings.json', 'src/.env', 'a/.b/c.ts', '.nvmrc'];

    expect(
      protectedAmong(
        [...dotted, 'src/a.ts'],
        { ...policy, protectedPaths: ['**'] },
        '.conductor/policy.json',
      ),
    ).toEqual([...dotted, 'src/a.ts']);
    expect(
      protectedAmong(
        ['src/.env', 'src/a/.b.ts', 'docs/adr/.draft.md', 'docs/.x/y.md', 'web/a.ts'],
        { ...policy, protectedPaths: ['src/**', 'docs/adr/*.md'] },
        '.conductor/policy.json',
      ),
    ).toEqual(['src/.env', 'src/a/.b.ts', 'docs/adr/.draft.md']);
  });

  it('keeps a protected path whatever the case of its letters, as a file system that ignores case would', () => {
    const loose = { ...policy, protectedPaths: ['.claude/**'] };
    expect(
      protectedAmong(
        [
          '.Claude/settings.json',
          '.CONDUCTOR/Policy.json',
          '.claude/AGENTS/release-reviewer.md',
          'src/a.ts',
        ],
        loose,
        '.conductor/policy.json',
      ),
    ).toEqual([
      '.Claude/settings.json',
      '.CONDUCTOR/Policy.json',
      '.claude/AGENTS/release-reviewer.md',
    ]);
  });

  it.each([
    ['the long s', '.claude/\u017Fettings.json'],
    ['a zero-width space', '.clau\u200Bde/settings.json'],
    ['a full-width letter', '.\uFF43laude/settings.json'],
    ['the Kelvin sign', '.github/wor\u212Aflows/ci.yml'],
    ['the long s, in a folder', '.github/workflow\u017F/ci.yml'],
    ['the long s, in the policy file', '.conductor/policy.j\u017Fon'],
    ['a soft hyphen, in the prompt', '.claude/agents/release-re\u00ADviewer.md'],
  ])(
    'keeps a protected path spelt with %s, which the file system may open as the plain one (second adversarial review of #8)',
    (_, path) => {
      const loose = {
        ...policy,
        protectedPaths: ['.claude/settings.json', '.github/workflows/**'],
      };
      expect(protectedAmong([path, 'src/a.ts'], loose, '.conductor/policy.json')).toEqual([path]);
    },
  );

  it("always keeps the policy file and the reviewer's prompt", () => {
    const loose = { ...policy, protectedPaths: [] };
    expect(
      protectedAmong(
        ['.conductor/policy.json', '.claude/agents/release-reviewer.md', 'src/a.ts'],
        loose,
        '.conductor/policy.json',
      ),
    ).toEqual(['.conductor/policy.json', '.claude/agents/release-reviewer.md']);
  });
});

describe('parsePolicy on the path reviewers', () => {
  const database = {
    name: 'database',
    paths: ['src/db/**', 'migrations/*.sql'],
    prompt: '.claude/agents/database-reviewer.md',
    model: 'm',
    maxTurns: 20,
  };
  const withReviewers = (reviewers: unknown) =>
    JSON.stringify({ ...valid, pathReviewers: reviewers });

  it('reads each reviewer with its name, globs, prompt and settings, in order', () => {
    const ui = { name: 'ui', paths: ['web/**'], prompt: 'ui.md', model: 'n' };
    expect(parsePolicy(withReviewers([database, ui])).pathReviewers).toEqual([
      {
        name: 'database',
        paths: database.paths,
        exclude: [],
        prompt: database.prompt,
        settings: { model: 'm', maxTurns: 20 },
      },
      { name: 'ui', paths: ['web/**'], exclude: [], prompt: 'ui.md', settings: { model: 'n' } },
    ]);
  });

  it('reads the globs a reviewer excludes, and none when it names none', () => {
    const tests = { ...database, exclude: ['**/*.spec.ts'] };
    expect(parsePolicy(withReviewers([tests])).pathReviewers[0]?.exclude).toEqual(['**/*.spec.ts']);
    expect(parsePolicy(withReviewers([database])).pathReviewers[0]?.exclude).toEqual([]);
  });

  it('reads a policy without path reviewers as one with none', () => {
    expect(parsePolicy(JSON.stringify(valid)).pathReviewers).toEqual([]);
  });

  it.each([
    ['a list that is not one', { database }, 'pathReviewers must be a list of reviewers'],
    ['a reviewer that is not an object', ['database'], 'pathReviewers[0] must be an object'],
    [
      'a reviewer without a name',
      [{ ...database, name: undefined }],
      'pathReviewers[0].name must be letters, digits, dots, dashes or underscores',
    ],
    [
      'a name with spaces',
      [{ ...database, name: 'data base' }],
      'pathReviewers[0].name must be letters, digits, dots, dashes or underscores',
    ],
    [
      'two reviewers with the same name',
      [database, { ...database, paths: ['x/**'] }],
      'pathReviewers[1].name repeats database',
    ],
    [
      'a reviewer named as the release reviewer',
      [{ ...database, name: 'release-reviewer' }],
      'pathReviewers[0].name is the release reviewer',
    ],
    [
      'no globs',
      [{ ...database, paths: [] }],
      'pathReviewers[0].paths must be a non-empty list of globs',
    ],
    [
      'an empty glob',
      [{ ...database, paths: [''] }],
      'pathReviewers[0].paths must be a non-empty list of globs',
    ],
    [
      'a glob git paths never match',
      [{ ...database, paths: ['./src/db/**'] }],
      'pathReviewers[0].paths must be a non-empty list of globs',
    ],
    [
      'an exclusion that is not a list',
      [{ ...database, exclude: '**/*.spec.ts' }],
      'pathReviewers[0].exclude must be a list of globs',
    ],
    [
      'an empty exclusion',
      [{ ...database, exclude: [''] }],
      'pathReviewers[0].exclude must be a list of globs',
    ],
    [
      'an exclusion git paths never match',
      [{ ...database, exclude: ['./src/db/**'] }],
      'pathReviewers[0].exclude must be a list of globs',
    ],
    [
      'an exclusion that is not text',
      [{ ...database, exclude: [3] }],
      'pathReviewers[0].exclude must be a list of globs',
    ],
    [
      'a prompt outside the repository',
      [{ ...database, prompt: '../x.md' }],
      'pathReviewers[0].prompt must be a path inside the repository',
    ],
    [
      'a prompt git would name without its leading ./',
      [{ ...database, prompt: './.claude/agents/database-reviewer.md' }],
      'pathReviewers[0].prompt must be a path inside the repository',
    ],
    [
      'no model',
      [{ ...database, model: undefined }],
      'pathReviewers[0].model must be a non-empty string',
    ],
  ])('names the problem with %s', (_, reviewers, message) => {
    expect(() => parsePolicy(withReviewers(reviewers))).toThrow(new PolicyError(message));
  });
});

describe('pathReviewersFor', () => {
  const policy = parsePolicy(
    JSON.stringify({
      ...valid,
      pathReviewers: [
        { name: 'database', paths: ['src/db/**'], prompt: 'db.md', model: 'm' },
        { name: 'ui', paths: ['web/**', '*.css'], prompt: 'ui.md', model: 'm' },
      ],
    }),
  );
  const names = (changed: string[]) => pathReviewersFor(changed, policy).map((r) => r.name);

  it('gives each reviewer whose globs cover a changed path once, in the order of the policy', () => {
    expect(names(['web/a.ts', 'src/db/x/y.ts', 'web/b.ts'])).toEqual(['database', 'ui']);
    expect(names(['site.css'])).toEqual(['ui']);
  });

  it('gives none for a change no reviewer covers', () => {
    expect(names(['src/a.ts', 'README.md'])).toEqual([]);
  });

  it('covers a path whose name starts with a dot, as any other', () => {
    expect(names(['src/db/.schema.json'])).toEqual(['database']);
    expect(names(['web/.eslintrc'])).toEqual(['ui']);
  });
});

describe('pathReviewersFor with exclusions', () => {
  // A table such as a project's review gate keeps: a .spec.ts goes to test-strategy alone.
  const policy = parsePolicy(
    JSON.stringify({
      ...valid,
      pathReviewers: [
        {
          name: 'angular',
          paths: ['src/app/**'],
          exclude: ['**/*.spec.ts'],
          prompt: 'angular.md',
          model: 'm',
        },
        { name: 'test-strategy', paths: ['**/*.spec.ts'], prompt: 'tests.md', model: 'm' },
      ],
    }),
  );
  const names = (changed: string[]) => pathReviewersFor(changed, policy).map((r) => r.name);

  it('does not run a reviewer for a path its paths and its exclusions both cover', () => {
    expect(names(['src/app/a/a.component.spec.ts'])).toEqual(['test-strategy']);
  });

  it('runs it for any other path its paths cover in the same change', () => {
    expect(names(['src/app/a/a.component.spec.ts', 'src/app/a/a.component.ts'])).toEqual([
      'angular',
      'test-strategy',
    ]);
  });

  it('excludes a path whose name, or a folder of it, starts with a dot, as any other (#75)', () => {
    const docs = parsePolicy(
      JSON.stringify({
        ...valid,
        pathReviewers: [
          { name: 'code', paths: ['**'], exclude: ['**/*.md'], prompt: 'code.md', model: 'm' },
        ],
      }),
    );
    const of = (changed: string[]) => pathReviewersFor(changed, docs).map((r) => r.name);

    expect(of(['.github/pull_request_template.md'])).toEqual([]);
    expect(of(['docs/.drafts/plan.md'])).toEqual([]);
    expect(of(['.github/workflows/ci.yml'])).toEqual(['code']);
  });
});

describe('protectedAmong with path reviewers', () => {
  it("always keeps every path reviewer's prompt", () => {
    const policy = parsePolicy(
      JSON.stringify({
        ...valid,
        protectedPaths: [],
        pathReviewers: [
          { name: 'database', paths: ['src/db/**'], prompt: 'agents/db.md', model: 'm' },
        ],
      }),
    );
    expect(
      protectedAmong(['agents/db.md', 'src/db/a.ts'], policy, '.conductor/policy.json'),
    ).toEqual(['agents/db.md']);
  });
});
