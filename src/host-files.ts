// Where the Conductor keeps its files on the host, and how it names them, in one place
// (jhancarlosmj/conductor#3): the ticks write them and the Orca panel reads them, so a
// change here reaches both. Everything lives under the clone's `.sandcastle/`, which no
// sandbox mounts. Sandcastle writes each run's log in `.sandcastle/logs/`, named after
// the run's branch and the name the Conductor gives the run, and opens each run there
// with a line of its own.
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { lockFileName } from './lock.ts';

export { lockFileName };

/** The start of every review branch of `ticket`. */
export const reviewBranchPrefix = (ticket: number) => `conductor-review/${ticket}-`;

/** The throwaway branch a reviewer's copy sits on: the sha, never the agent's branch. */
export const reviewBranch = (ticket: number, sha: string) =>
  `${reviewBranchPrefix(ticket)}${sha.slice(0, 12)}`;

/** The throwaway branch a triage's copy sits on, at the base (jhancarlosmj/conductor#57). */
export const triageBranch = (issue: number, base: string) =>
  `conductor-triage/${issue}-${base.slice(0, 12)}`;

/** The throwaway branch the walk's stack sits on, at the agent's sha. */
export const walkStackBranch = (ticket: number, sha: string) =>
  `conductor-walk/${ticket}-${sha.slice(0, 12)}`;

/** The throwaway branch the walk's harness sits on, at the exact base. */
export const walkHarnessBranch = (ticket: number, base: string) =>
  `conductor-walk-harness/${ticket}-${base.slice(0, 12)}`;

/** The host's own folder in the home `home`: `~/.conductor` for a tick. */
export const hostFolder = (home: string) => join(home, '.conductor');
/**
 * Where the wizard leaves the key of the App of `repo`'s owner, which init
 * offers: ~/.conductor/github-app-<owner>.pem, one per owner, so the App of
 * one owner never takes the place of another's.
 */
export const appKeyPath = (home: string, repo: string) =>
  join(hostFolder(home), `github-app-${repo.split('/')[0]!.toLowerCase()}.pem`);
/**
 * The host's own file, `host.json` in the host's folder (hostFolder), with
 * what every project on the host shares, such as the host's cap of tickets at once.
 */
export const hostConfigFile = (hostDir: string) => join(hostDir, 'host.json');
/** Where each project's JSON lives, one file per project, outside any checkout (ADR 0021). */
export const projectsFolder = (hostDir: string) => join(hostDir, 'projects');
/** The locks of the host's slots, shared by every project's ticks on the host. */
export const hostLocksDir = (hostDir: string) => join(hostDir, 'locks');
/**
 * Where a tick keeps what it last told a person of a broken configuration,
 * one file per project's JSON (jhancarlosmj/conductor#79).
 */
export const brokenConfigsDir = (hostDir: string) => join(hostDir, 'broken-configs');
/**
 * Where the host keeps, one file per project, when its ticks started to write as its
 * GitHub App, and as which (app-record.ts, jhancarlosmj/conductor#63).
 */
export const appWritesDir = (hostDir: string) => join(hostDir, 'app-writes');

/** The Conductor's own folder in a project's clone. */
export const conductorDir = (clonePath: string) => join(clonePath, '.sandcastle');
export const journalDir = (clonePath: string) => join(conductorDir(clonePath), 'journal');
/** The triage journal, beside the tickets' (jhancarlosmj/conductor#57). */
export const triageJournalDir = (clonePath: string) => join(journalDir(clonePath), 'triage');
export const locksDir = (clonePath: string) => join(conductorDir(clonePath), 'locks');
/** Where the host declares each sandbox run while it goes on (ADR 0010), which no sandbox mounts. */
export const sandboxRunsDir = (clonePath: string) => join(conductorDir(clonePath), 'sandbox-runs');
/** Sandcastle's log folder for runs in the clone. */
export const logsDir = (clonePath: string) => join(conductorDir(clonePath), 'logs');
/** The file Sandcastle reads a clone's Claude token from. */
export const tokenFile = (clonePath: string) => join(conductorDir(clonePath), '.env');
/** The trusted clone, which only the Conductor reads and no sandbox mounts (ADR 0005). */
export const trustedCloneDir = (clonePath: string) => join(conductorDir(clonePath), 'trusted');
/** Where each ticket's agent has its own clone, kept until the ticket is closed (ADR 0006). */
export const runsDir = (clonePath: string) => join(conductorDir(clonePath), 'runs');
/** The folder of `ticket`'s own run, which holds its clone and nothing a sandbox may write. */
export const runDir = (clonePath: string, ticket: number) =>
  join(runsDir(clonePath), String(ticket));
/**
 * Where a tick records each clone of a closed ticket it keeps, since its work
 * is not on the base, and why, one file per ticket, for the doctor to name
 * (closed-clones.ts, jhancarlosmj/conductor#87).
 */
export const keptClonesDir = (clonePath: string) => join(conductorDir(clonePath), 'kept-clones');
/**
 * `ticket`'s agent's own clone (ADR 0006), where it stays between runs: no
 * sandbox may write there, so a process an agent left running cannot reach
 * it while the host works on it.
 */
export const runCloneDir = (clonePath: string, ticket: number) =>
  join(runDir(clonePath, ticket), 'clone');
/**
 * Where `ticket`'s clone is moved while its agent's sandbox runs, the one
 * path that sandbox may write; moved back to runCloneDir as the run ends.
 */
export const runExposedDir = (clonePath: string, ticket: number) =>
  join(runDir(clonePath, ticket), 'exposed');
/**
 * Where each ticket's walks of its screens leave their results, one folder
 * per walk under the ticket's, kept until the ticket closes (ADR 0008).
 */
export const walksDir = (clonePath: string) => join(conductorDir(clonePath), 'walks');
/** Where the walk's stack and harness get their copies of the trusted clone. */
export const walkCopiesDir = (clonePath: string) => join(conductorDir(clonePath), 'walk-copies');
/** Where each review gets its own copy of the trusted clone (ADR 0005). */
export const reviewCopiesDir = (clonePath: string) => join(conductorDir(clonePath), 'reviews');
/** Where each triage gets its own copy of the trusted clone, which its model never reads. */
export const triageCopiesDir = (clonePath: string) => join(conductorDir(clonePath), 'triage');
/** Where each run gets its own copy of the project's toolchains (jhancarlosmj/conductor#82). */
export const toolchainsDir = (clonePath: string) => join(conductorDir(clonePath), 'toolchains');

/**
 * The name Sandcastle gives the log of a run on `branch` called `name`: the
 * branch with `/` and the characters a file name may not hold made dashes,
 * then the name, lowercased, each character outside `[a-z0-9_.-]` a dash.
 */
export const runLogFileName = (branch: string, name: string) =>
  `${branch.replaceAll(/[/\\:*?"<>|]/gu, '-')}-${name
    .toLowerCase()
    .replaceAll(/[^a-z0-9_.-]/gu, (char) => '-'.repeat(char.length))}.log`;

/**
 * The file the host writes beside the run log named `logName`, with what the agent told
 * in each run and none of its commands (jhancarlosmj/conductor#38). Its name does not end
 * in `.log`, so nothing that lists the logs by their names takes it for one.
 */
export const runNotesFileName = (logName: string) => `${logName.replace(/\.log$/u, '')}.notes`;

/** The notes beside the run log at `logPath`: the writer's and the panel's one path. */
export const runNotesPath = (logPath: string) =>
  join(dirname(logPath), runNotesFileName(basename(logPath)));

/** The label of the launchd job that `conductor init` writes for project `name`. */
export const launchdLabel = (name: string) => `com.${userInfo().username}.conductor.${name}`;
/**
 * Whether a launchd job whose ProgramArguments are `program` is an old one, which runs
 * src/main.ts of a checkout as init wrote it before ADR 0021: it no longer ticks
 * (jhancarlosmj/conductor#78).
 */
export const isOldJob = (program: readonly string[]): boolean =>
  program.some((arg) => arg === 'src/main.ts' || arg.endsWith('/src/main.ts'));
/** The folder of the user's own launchd jobs, where `conductor init` writes the plist. */
export const launchAgentsDir = () => join(homedir(), 'Library', 'LaunchAgents');
/**
 * The folder of the projects' JSON files a command reads: the one its
 * `--projects-dir` names, read from `cwd` when relative, else ~/.conductor/projects/.
 */
export const projectsDirOf = (flag: string | undefined, cwd: string): string =>
  flag === undefined ? projectsFolder(hostFolder(homedir())) : resolve(cwd, flag);
/** The folder of launchd's jobs: the one `--launch-agents` names, read from `cwd`, else the user's. */
export const launchAgentsDirOf = (flag: string | undefined, cwd: string): string =>
  flag === undefined ? launchAgentsDir() : resolve(cwd, flag);
/** The tick log of project `name`, where its launchd job writes each tick's output. */
export const tickLogPath = (name: string) =>
  join(homedir(), 'Library', 'Logs', 'conductor', `${name}.log`);

/** How each line of a tick's summary starts, on the tick log launchd writes. */
export const summaryPrefix = (project: string) => `${project}: `;
/**
 * The line a tick prints just before its summary, with when it ended. A tick that finds
 * nothing to do prints one summary line, so without it the summaries of many ticks run
 * together on the tick log.
 */
export const tickEndedLine = (at: Date) => `--- Tick ended: ${at.toISOString()} ---`;
/** That line, and when its tick ended. */
export const TICK_ENDED = /^--- Tick ended: (\S+) ---$/;

/** The name of the agent's run on a ticket. */
export const agentRunName = (ticket: number) => `#${ticket}`;
/** The name of a reviewer's run on a ticket. */
export const reviewerRunName = (ticket: number, reviewer: string) => `#${ticket} ${reviewer}`;
/** The name of the triage's run on an issue. */
export const triageRunName = (issue: number) => `#${issue} triage`;
/** The line Sandcastle opens each run of a log with, and its start time. */
export const RUN_STARTED = /^--- Run started: (\S+) ---$/m;
/**
 * How the line starts that the host adds to a run's log when it can write no more of that
 * run's notes: the notes then leave out the rest, so the panel shows the log.
 */
export const RUN_NOTES_STOPPED = 'Conductor: stopped writing the notes of this run: ';
