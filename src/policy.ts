// The project's policy: which paths no agent may merge on its own, which path
// reviewer covers which paths, leaving out those it excludes (#2), and
// which reviewer gives the verdict. It
// lives in the reviewed repository, but the Conductor reads it only from
// origin/<base>, never from a branch.
import { matchesGlob } from 'node:path/posix';
import { parseAgentSettings, type AgentSettings } from './agent-settings.ts';
import { isObject, isRepoPath } from './config.ts';
import { foldPath } from './path-fold.ts';

/** A reviewer the policy assigns to some paths, run before the release reviewer. */
export interface PathReviewer {
  /** How the reports, the journal and the comments name it. */
  readonly name: string;
  /** Globs of the paths it covers: a change that touches one runs it. */
  readonly paths: readonly string[];
  /** Globs of the paths it leaves to others, even where `paths` covers them; none when absent. */
  readonly exclude: readonly string[];
  /** The reviewer's prompt, a file in the repository read from origin/<base>. */
  readonly prompt: string;
  /** In the file they sit beside the prompt, as for the verdict's reviewer. */
  readonly settings: AgentSettings;
}

/** The name the comments and the reports give the verdict's reviewer. */
export const RELEASE_REVIEWER = 'release-reviewer';

export interface Policy {
  /** Globs of paths that only a person may merge, such as the policy itself. */
  readonly protectedPaths: readonly string[];
  readonly verdictReviewer: {
    /** The reviewer's prompt, a file in the repository read from origin/<base>. */
    readonly prompt: string;
    /** In the file they sit beside the prompt, as `verdictReviewer.model` and so on. */
    readonly settings: AgentSettings;
  };
  /** In the policy's order; none when the file names none. */
  readonly pathReviewers: readonly PathReviewer[];
  /**
   * Commands a person runs on the host on a change only a person merges,
   * before pushing it: the checks no sandbox can run, such as one that needs a
   * tool of the host (jhancarlosmj/conductor#75). The Conductor runs none of
   * them; the comment of `needs-decision` names them. None when absent.
   */
  readonly hostChecks: readonly string[];
}

export class PolicyError extends Error {
  override name = 'PolicyError';
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

/** A glob written as git names paths, so it can match what git lists. */
const isGlob = (value: unknown): value is string => nonEmpty(value) && isRepoPath(value);

/** Safe in a comment, a prompt and a sandbox's name. */
const REVIEWER_NAME = /^[A-Za-z0-9._-]+$/;

const parsePathReviewers = (raw: unknown): PathReviewer[] => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new PolicyError('pathReviewers must be a list of reviewers');
  const reviewers: PathReviewer[] = [];
  raw.forEach((reviewer: unknown, index) => {
    const where = `pathReviewers[${index}]`;
    if (!isObject(reviewer)) throw new PolicyError(`${where} must be an object`);
    const { name, paths, exclude = [], prompt } = reviewer;
    if (typeof name !== 'string' || !REVIEWER_NAME.test(name)) {
      throw new PolicyError(`${where}.name must be letters, digits, dots, dashes or underscores`);
    }
    if (name === RELEASE_REVIEWER) throw new PolicyError(`${where}.name is the release reviewer`);
    if (reviewers.some((other) => other.name === name)) {
      throw new PolicyError(`${where}.name repeats ${name}`);
    }
    if (!Array.isArray(paths) || !paths.length || !paths.every(isGlob)) {
      throw new PolicyError(`${where}.paths must be a non-empty list of globs`);
    }
    if (!Array.isArray(exclude) || !exclude.every(isGlob)) {
      throw new PolicyError(`${where}.exclude must be a list of globs`);
    }
    if (!nonEmpty(prompt) || !isRepoPath(prompt)) {
      throw new PolicyError(`${where}.prompt must be a path inside the repository`);
    }
    const settings = parseAgentSettings(reviewer);
    if (!settings.valid) throw new PolicyError(`${where}.${settings.problem}`);
    reviewers.push({ name, paths, exclude, prompt, settings: settings.settings });
  });
  return reviewers;
};

/** Validate the policy file's text. */
export const parsePolicy = (text: string): Policy => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new PolicyError(`the policy is not JSON: ${(error as Error).message}`);
  }
  if (!isObject(raw)) throw new PolicyError('the policy must be a JSON object');

  const paths = raw['protectedPaths'];
  if (!Array.isArray(paths) || !paths.every(isGlob)) {
    throw new PolicyError('protectedPaths must be a list of globs');
  }

  const reviewer = raw['verdictReviewer'];
  if (!isObject(reviewer)) throw new PolicyError('verdictReviewer must be an object');
  const { prompt } = reviewer;
  if (!nonEmpty(prompt) || !isRepoPath(prompt)) {
    throw new PolicyError('verdictReviewer.prompt must be a path inside the repository');
  }
  const settings = parseAgentSettings(reviewer);
  if (!settings.valid) throw new PolicyError(`verdictReviewer.${settings.problem}`);

  const hostChecks = raw['hostChecks'] ?? [];
  if (!Array.isArray(hostChecks) || !hostChecks.every(nonEmpty)) {
    throw new PolicyError('hostChecks must be a list of commands');
  }

  return {
    protectedPaths: paths,
    verdictReviewer: { prompt, settings: settings.settings },
    pathReviewers: parsePathReviewers(raw['pathReviewers']),
    hostChecks,
  };
};

/**
 * What stands for the dot that starts a component of a path or a glob, while
 * the two are matched: U+E000, from the Private Use Area, which no glob gives
 * a meaning to. A path whose component starts with it matches as if it were
 * the dot, so a glob covers it in more cases, never in fewer.
 */
const DOT_STAND_IN = '';

/**
 * `path`, or a glob, with the dot that starts any of its components swapped
 * for DOT_STAND_IN. matchesGlob lets no `*` or `**`
 * match a name that starts with a dot, so `**` alone would leave `.gitignore`
 * and `.claude/` unprotected (jhancarlosmj/conductor#75); with the swap, a
 * glob covers such a name as any other, and a glob that spells the dot still
 * matches it.
 */
const undotted = (pathOrGlob: string): string =>
  pathOrGlob
    .split('/')
    .map((part) => (part.startsWith('.') ? `${DOT_STAND_IN}${part.slice(1)}` : part))
    .join('/');

const matchesAny = (path: string, globs: readonly string[]) =>
  globs.some((glob) => matchesGlob(undotted(path), undotted(glob)));

/**
 * The path reviewers whose `paths` cover some path among `changed` that their
 * `exclude` does not, in the policy's order.
 */
export const pathReviewersFor = (changed: readonly string[], policy: Policy): PathReviewer[] =>
  policy.pathReviewers.filter((reviewer) =>
    changed.some((path) => matchesAny(path, reviewer.paths) && !matchesAny(path, reviewer.exclude)),
  );

/**
 * The paths among `changed` that only a person may merge: those a protected
 * glob covers, and always the policy file and every reviewer's prompt, so that
 * no merge can loosen the policy or a reviewer for the next ticket, whatever
 * the globs say.
 */
export const protectedAmong = (
  changed: readonly string[],
  policy: Policy,
  policyPath: string,
): string[] => {
  const always = [
    policyPath,
    policy.verdictReviewer.prompt,
    ...policy.pathReviewers.map((reviewer) => reviewer.prompt),
  ];
  // Folded as the file system folds names, and further: on macOS's,
  // `.Claude/settings.json` and `.claude/ſettings.json` land in `.claude/`.
  const fold = foldPath;
  const alwaysFolded = always.map(fold);
  const globsFolded = policy.protectedPaths.map(fold);
  return changed.filter(
    (path) => alwaysFolded.includes(fold(path)) || matchesAny(fold(path), globsFolded),
  );
};
