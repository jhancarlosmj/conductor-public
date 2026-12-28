// Every suite that starts real services first removes what a run of one cut
// short left on Docker (jhancarlosmj/conductor#85), and names its project
// so that sweep finds it.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

/** Every suite run on the host's real Docker or in a real seatbelt() sandbox. */
const realSuites = async (): Promise<string[]> => {
  const files = await Promise.all(
    ['src', 'test'].map(async (folder) =>
      (await readdir(join(root, folder), { recursive: true }))
        .filter((file) => /\.(docker|seatbelt)\.test\.ts$/.test(file))
        .map((file) => join(folder, file)),
    ),
  );
  return files.flat().sort();
};

/** The suites that start a project's services on the host's Docker. */
const suitesWithServices = async (): Promise<string[]> => {
  const suites: string[] = [];
  for (const file of await realSuites()) {
    if ((await readFile(join(root, file), 'utf8')).includes('new DockerServices(')) {
      suites.push(file);
    }
  }
  return suites;
};

describe('the suites that start real services', () => {
  it('are the three this check knows', async () => {
    expect(await suitesWithServices()).toEqual([
      'src/services.docker.test.ts',
      'test/parallel.seatbelt.test.ts',
      'test/services.seatbelt.test.ts',
    ]);
  });

  it('each sweep the dead test containers before they begin, and name their project for it', async () => {
    for (const file of await suitesWithServices()) {
      const source = await readFile(join(root, file), 'utf8');
      expect(source, file).toMatch(
        /beforeAll\(async \(\) => \{\n\s*await sweepDeadTestContainers\(\);\n\}\);/,
      );
      expect(source, file).toMatch(/testProject\('(test|parallel|seatbelt)'\)/);
      expect(source, file).not.toMatch(/conductor-(test|parallel|seatbelt)-\$\{process\.pid\}/);
    }
  });
});
