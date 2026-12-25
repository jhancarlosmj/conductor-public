// The GitHub App and the notified person every test project shares (ADR
// 0019), so a fixture names only what its test is about: the App's key under
// the home's .conductor/, where the configuration asks for it.
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '../src/config.ts';

/** The App and the notified person of a test project whose home is `home`. */
export const testApp = (home: string = homedir()) =>
  ({
    githubApp: { appId: 1, privateKeyPath: join(home, '.conductor', 'github-app.pem') },
    notify: 'jhancarlosmj',
  }) as const;

/** A project's configuration with `fields`, and the test App unless they name another. */
export const testProject = (
  fields: Omit<ProjectConfig, 'githubApp' | 'notify'> &
    Partial<Pick<ProjectConfig, 'githubApp' | 'notify'>>,
): ProjectConfig => ({ ...testApp(), ...fields });

/**
 * The JSON of a project `name` that loads in `home`, as a tick reads it, but
 * for the fields `leftOut` names.
 */
export const testProjectJson = (
  home: string,
  { name = 'demo', leftOut = [] }: { name?: string; leftOut?: readonly string[] } = {},
): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(
        testProject({
          name,
          tracker: { kind: 'github', repo: `owner/${name}` },
          clonePath: join(home, 'clones', name),
          baseBranch: 'main',
          branchPrefix: 'agent/',
          readyLabel: 'ready-for-agent',
          trustedAuthors: ['jhancarlosmj'],
          policyPath: '.conductor/policy.json',
          pinnedIssue: 1,
          agent: { model: 'claude-test' },
          ...testApp(home),
        }),
      ).filter(([key]) => !leftOut.includes(key)),
    ),
  );
