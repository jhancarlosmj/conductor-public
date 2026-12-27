// The project's toolchains (CONTEXT.md «Toolchain», jhancarlosmj/conductor#82):
// folders of tools on the host, such as Flutter's, whose commands write inside
// their own installation, which seatbelt() lets a sandbox read but not write.
// The agent, each reviewer and the walk's stack get a copy of their own, made
// with clonefile(2) under the clone's .sandcastle/toolchains, writable and
// first on their PATH (site-sandbox.ts), and removed when the run ends: what a
// run writes in its copy reaches neither the host's folder nor another run. A
// copy whose tick died is removed by the next copy, as FolderCopies does.
//
// clonefile(2) clones only within one volume, so a folder on another volume
// than the clone, like one that is missing, is refused by the doctor and by
// each copy before its run starts.
import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, join, relative, isAbsolute } from 'node:path';
import type { ToolchainConfig } from './config.ts';
import { cloneFolder, FolderCopies, removeFolder } from './folder-copies.ts';
import { toolchainsDir } from './host-files.ts';
import type { Locks } from './lock.ts';

/** The lock held while a copy is made, so no tick removes a copy another one is making. */
export const TOOLCHAIN_LOCK = 'toolchains';

/** Why a toolchain cannot be copied for a run. */
export type ToolchainProblem =
  | { readonly kind: 'missing'; readonly folder: string }
  | { readonly kind: 'not-a-folder'; readonly folder: string }
  | { readonly kind: 'missing-path'; readonly folder: string; readonly path: string }
  | { readonly kind: 'other-volume'; readonly folder: string; readonly clonePath: string };

/** The device `path` lies on, or null when it cannot be read. */
const deviceOf = (path: string): Promise<number | null> =>
  stat(path).then(
    (found) => found.dev,
    () => null,
  );

/** Whether `path` is a folder, links followed. */
const isFolder = (path: string): Promise<boolean> =>
  stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  );

/** Whether `inner`, resolved, lies inside `root` or is it. */
const isInside = (inner: string, root: string): boolean => {
  const rel = relative(root, inner);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * What keeps each of `toolchains` from being copied for a run of the clone at
 * `clonePath`: a folder that is missing or no folder, a folder of its `path`
 * that is not one inside it, or a folder on another volume than the clone,
 * where clonefile(2) cannot clone it. A clone that is not there yet is the
 * doctor's other check, so the volume is then not compared.
 */
export const toolchainProblems = async (
  toolchains: readonly ToolchainConfig[],
  clonePath: string,
): Promise<ToolchainProblem[]> => {
  const problems: ToolchainProblem[] = [];
  const cloneDevice = await deviceOf(clonePath);
  for (const { folder, path } of toolchains) {
    const real = await realpath(folder).catch(() => null);
    if (real === null) {
      problems.push({ kind: 'missing', folder });
      continue;
    }
    if (!(await isFolder(real))) {
      problems.push({ kind: 'not-a-folder', folder });
      continue;
    }
    for (const dir of path) {
      const inner = await realpath(join(real, dir)).catch(() => null);
      if (inner === null || !isInside(inner, real) || !(await isFolder(inner))) {
        problems.push({ kind: 'missing-path', folder, path: dir });
      }
    }
    const device = await deviceOf(real);
    if (cloneDevice !== null && device !== cloneDevice) {
      problems.push({ kind: 'other-volume', folder, clonePath });
    }
  }
  return problems;
};

/** `problem` in the words of the tick's log and of the error that stops a run. */
export const describeToolchainProblem = (problem: ToolchainProblem): string => {
  switch (problem.kind) {
    case 'missing':
      return `the toolchain ${problem.folder} does not exist`;
    case 'not-a-folder':
      return `the toolchain ${problem.folder} is not a folder`;
    case 'missing-path':
      return `the toolchain ${problem.folder} has no folder ${problem.path} of its own`;
    case 'other-volume':
      return `the toolchain ${problem.folder} is on another volume than ${problem.clonePath}, so it cannot be cloned`;
  }
};

/** A run that cannot start, since a toolchain cannot be copied for it. */
export class ToolchainError extends Error {
  override name = 'ToolchainError';
  readonly problems: readonly ToolchainProblem[];

  constructor(problems: readonly ToolchainProblem[]) {
    super(`${problems.map(describeToolchainProblem).join('; ')}: run conductor doctor`);
    this.problems = problems;
  }
}

/** The toolchains as a sandbox gets them. */
export interface SandboxToolchains {
  /** The run's folder holding every copy, writable. */
  readonly folder: string;
  /** The folders of the copies that go first on the sandbox's PATH, in order. */
  readonly path: readonly string[];
}

/** A run's own copy of the project's toolchains. */
export interface ToolchainCopy extends SandboxToolchains {
  /** Removes the copy, once the run has ended. */
  remove(): Promise<void>;
}

/** What gives each run a copy of the toolchains of its own. */
export interface ToolchainCopies {
  /** Throws ToolchainError when a toolchain cannot be copied, before anything is made for the run. */
  check(): Promise<void>;
  /** A copy of every toolchain; checks them again first, as the host may have changed. */
  copy(): Promise<ToolchainCopy>;
}

export interface ProjectToolchainsOptions {
  readonly toolchains: readonly ToolchainConfig[];
  /** The project's clone: its volume is the one each folder must be on. */
  readonly clonePath: string;
  readonly locks: Locks;
  /** Where the copies live; by default the clone's .sandcastle/toolchains. */
  readonly root?: string;
  /** Removes a copy's folder; by default whatever an agent did to it. */
  readonly removeFolder?: (path: string) => Promise<void>;
  /** Clones a folder; by default with one clonefile(2). */
  readonly cloneFolder?: (from: string, to: string) => Promise<void>;
}

/** The project's toolchains, and the copies its runs get of them. */
export class ProjectToolchains implements ToolchainCopies {
  private readonly toolchains: readonly ToolchainConfig[];
  private readonly clonePath: string;
  private readonly locks: Locks;
  private readonly copies: FolderCopies;
  private readonly clone: (from: string, to: string) => Promise<void>;

  constructor({
    toolchains,
    clonePath,
    locks,
    root = toolchainsDir(clonePath),
    removeFolder: remove = removeFolder,
    cloneFolder: clone = cloneFolder,
  }: ProjectToolchainsOptions) {
    this.toolchains = toolchains;
    this.clonePath = clonePath;
    this.locks = locks;
    this.copies = new FolderCopies(root, 'toolchain copy', remove);
    this.clone = clone;
  }

  /** Throws ToolchainError when one of the toolchains cannot be copied. */
  async check(): Promise<void> {
    const problems = await toolchainProblems(this.toolchains, this.clonePath);
    if (problems.length) throw new ToolchainError(problems);
  }

  /**
   * A copy of every toolchain, each in a folder of its own named by its
   * place in the list, under the name the host's folder has, with the
   * folders of its `path` first on the PATH in the order the list gives
   * them. Throws ToolchainError, and copies nothing, when one cannot be copied.
   */
  async copy(): Promise<ToolchainCopy> {
    await this.check();
    return this.locks.hold(TOOLCHAIN_LOCK, () =>
      this.copies.copy(async (folder) => {
        const path: string[] = [];
        for (const [index, toolchain] of this.toolchains.entries()) {
          const from = await realpath(toolchain.folder);
          const holder = join(folder, String(index));
          await mkdir(holder);
          const to = join(holder, basename(from));
          await this.clone(from, to);
          path.push(...toolchain.path.map((dir) => join(to, dir)));
        }
        return { folder, path };
      }),
    );
  }
}
