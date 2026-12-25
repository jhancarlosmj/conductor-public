// A run's sandbox folder for the tests: a path in the host's temporary folder,
// named as seatbelt() names one (ADR 0020).
import { join } from 'node:path';
import { hostTempDir, sandboxFolder, type SandboxFolder } from '../src/stray-processes.ts';

/** `path` as a sandbox folder; throws when it is none. */
export const folderAt = (path: string): SandboxFolder => {
  const folder = sandboxFolder(path);
  if (folder === null) throw new Error(`${path} is no sandbox folder of this host`);
  return folder;
};

/** The sandbox folder `name` in the host's temporary folder, made or not. */
export const testFolder = (name = 'sandcastle-seatbelt-abc123'): SandboxFolder =>
  folderAt(join(hostTempDir(), name));
