// One tick for one project: `conductor tick <name | project.json>`, a name
// being its file in ~/.conductor/projects/ (jhancarlosmj/conductor#69).
// launchd runs it every few minutes; it must not run inside another
// Seatbelt sandbox.
// With `--dry-run` it only says what a tick would do (dry-run.ts): nothing
// below the dry run's return runs, so no sweep, lock, run or write happens
// (jhancarlosmj/conductor#49).
// A broken configuration makes the tick, dry or not, say why in one line and
// exit with INVALID_CONFIG_EXIT, never with a stack trace (broken-config.ts).
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import type { AgentRunner } from './agent-runner.ts';
import { readConductorAuthors } from './app-record.ts';
import { AppCredentialError, appWrites, NO_APP_TOKEN_EXIT, type AppWrites } from './app-writes.ts';
import {
  INVALID_CONFIG_EXIT,
  loadProject,
  loadTickConfig,
  type Notifier,
} from './broken-config.ts';
import { HostClosedCloneReads, HostClosedClones } from './closed-clones.ts';
import { projectConfigPath, type ProjectConfig } from './config.ts';
import { refuseAsEntryPoint } from './entry-point.ts';
import { describeDryRun, dryRun, readOnlyJournal, readOnlyTriageJournal } from './dry-run.ts';
import {
  hostFolder,
  hostLocksDir,
  journalDir,
  locksDir,
  projectsDirOf,
  triageJournalDir,
} from './host-files.ts';
import { readHostCap, sweepThenLoadHostSlots } from './host-slots.ts';
import { FileJournal } from './journal.ts';
import { FileLocks, heldLocks } from './lock.ts';
import { GitRepository } from './repository.ts';
import { SandcastleRunner } from './sandcastle-runner.ts';
import { ServicedRunner } from './serviced-runner.ts';
import { guardedGitEnv, hostGitEnv } from './host-git.ts';
import { sharedWiki } from './shared-clone.ts';
import { sweepSandboxRuns } from './sandbox-runs.ts';
import { DockerServices } from './services.ts';
import { StrayKills } from './stray-processes.ts';
import { tick, TickError } from './tick.ts';
import { notTickedSummary, tickSummary } from './tick-summary.ts';
import { GitHubActionsUsage } from './trackers/github-actions-minutes.ts';
import { GitHubTracker } from './trackers/github.ts';
import { FileTriageJournal } from './triage-journal.ts';
import { GitWiki } from './wiki.ts';
import { trustedClone } from './trusted-clone.ts';

/** The host's slots for a dry run, read only: none without a cap in host.json (#51). */
const hostOf = (cap: number | null, home: string) =>
  cap === null ? {} : { host: { cap, held: heldLocks(hostLocksDir(hostFolder(home))) } };

const USAGE = `uso: conductor tick <nombre | ruta/<nombre>.json> [--dry-run]
       [--projects-dir <carpeta>]`;

/** Where a tick finds the host's files, and how it tells a person of a broken configuration. */
export interface TickOptions {
  /** The user's home outside the tests. */
  readonly home?: string;
  /** A notification of macOS outside the tests. */
  readonly notifier?: Notifier;
}

/** The line of a broken configuration, written out, and the exit code it ends with. */
const brokenConfig = async (line: string): Promise<number> => {
  await new Promise((done) => process.stderr.write(`${line}\n`, done));
  return INVALID_CONFIG_EXIT;
};

/** One tick of the project `args` names, or a dry run; its exit code. */
export const main = async (
  args: readonly string[],
  { home = homedir(), notifier }: TickOptions = {},
): Promise<number> => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        'dry-run': { type: 'boolean' },
        'projects-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (parsed.values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const [target, ...extra] = parsed.positionals;
  if (!target || extra.length) {
    console.error(USAGE);
    return 2;
  }
  const path = projectConfigPath(
    target,
    projectsDirOf(parsed.values['projects-dir'], process.cwd()),
    process.cwd(),
  );

  // Sandcastle runs git on the host too, with this process's environment, and
  // finds it first in bin/, whose git walks the git dir before every command
  // (ADR 0005).
  Object.assign(process.env, hostGitEnv(), guardedGitEnv());

  if (parsed.values['dry-run']) {
    // Said as the tick says it, but a dry run tells no one and writes nothing (#79).
    const loaded = await loadProject(path, target, home);
    if (!loaded.ok) return brokenConfig(loaded.line);
    const { config } = loaded;
    let said: string;
    try {
      // Its comments told apart as the tick tells them, from what the host keeps (app-record.ts).
      const tracker = new GitHubTracker(config.tracker.repo, {
        authors: await readConductorAuthors(hostFolder(home), config),
      });
      const report = await dryRun({
        config,
        // Its reads alone: a dry run has no way to write on GitHub.
        tracker: {
          listLabelled: (label) => tracker.listLabelled(label),
          get: (n) => tracker.get(n),
        },
        journal: readOnlyJournal(journalDir(config.clonePath)),
        // What the triage reads, as the tick's triage reads it; no model, no write (#58).
        triage: {
          tracker: { listOpenIssues: () => tracker.listOpenIssues() },
          journal: readOnlyTriageJournal(triageJournalDir(config.clonePath)),
        },
        held: heldLocks(locksDir(config.clonePath)),
        ...hostOf(await readHostCap(hostFolder(home)), home),
        // The clones of closed tickets, judged on the base the trusted clone holds,
        // with no fetch, no lock and nothing moved (jhancarlosmj/conductor#87).
        closedClones: new HostClosedCloneReads({
          ...config,
          trusted: trustedClone(config, new FileLocks(locksDir(config.clonePath))),
        }),
        // Read as the review reads it; the locks are only named, never taken here.
        branchTip: (ticket, branch) =>
          new GitRepository({
            ...config,
            locks: new FileLocks(locksDir(config.clonePath)),
          }).branchTip(ticket, branch),
        ...(config.actionsMinutes
          ? { actionsUsage: new GitHubActionsUsage(config.tracker.repo.split('/')[0] ?? '') }
          : {}),
      });
      said = `${describeDryRun(config, report).join('\n')}\n`;
    } catch (error) {
      // One line that says why, for the doctor to show (project-doctor.ts).
      const why = error instanceof Error ? error.message : String(error);
      await new Promise((done) => process.stderr.write(`El tick en seco falló: ${why}\n`, done));
      return 1;
    }
    await new Promise((done) => process.stdout.write(said, done));
    return 0;
  }

  // A broken configuration ends the tick with one line, its fix, and a
  // notification the first time (jhancarlosmj/conductor#79).
  const loaded = await loadTickConfig(path, target, { home, ...(notifier ? { notifier } : {}) });
  if (!loaded.ok) return brokenConfig(loaded.line);
  const { config } = loaded;
  // Every write on GitHub goes as the App, or the tick does not run: no sweep,
  // no lock and no write, and the person's own login stands in for none (ADR 0019).
  let app: AppWrites;
  try {
    app = await appWrites(config, { hostDir: hostFolder(home) });
  } catch (error) {
    if (!(error instanceof AppCredentialError)) throw error;
    console.log(
      notTickedSummary({ project: config.name, at: new Date(), why: error.message }).join('\n'),
    );
    return NO_APP_TOKEN_EXIT;
  }
  try {
    return await appTick(config, app, home);
  } finally {
    await app.tokens.revoke();
  }
};

/** One tick of the project `config` names, every write on GitHub made as its App; its exit code. */
const appTick = async (config: ProjectConfig, app: AppWrites, home: string): Promise<number> => {
  // Outside every run's clone, so no agent can touch it.
  // Shared with any other tick of the project: each ticket worked holds its own
  // lock and a slot, so ticks may overlap.
  const locks = new FileLocks(locksDir(config.clonePath));
  // A tick that died left the declarations of its sandbox runs; the sweep
  // spares those of a process still running, this tick's or another's (ADR 0010).
  // Every project on the host shares its Docker: with a cap in ~/.conductor/host.json,
  // each ticket at work holds one of the host's slots too (jhancarlosmj/conductor#51).
  // Read after the sweep, so a host.json the tick cannot read stops only what follows.
  // The sweep kills the stray processes of a dead tick's runs, and each run site
  // those of its own run as it closes; the summary says how many (ADR 0020).
  const kills = new StrayKills();
  const hostSlots = await sweepThenLoadHostSlots(
    () => sweepSandboxRuns(config.clonePath, { kills }),
    hostFolder(home),
  );

  const sandbox = new SandcastleRunner(config, { locks, kills });
  let runner: AgentRunner = sandbox;
  // A tick that died mid-run left its services; the sweep spares a run still going.
  if (config.services?.length) {
    runner = await ServicedRunner.swept(sandbox, new DockerServices(config));
  }
  // A step that failed fails the tick, once every step has ended; what the
  // others did is still written below.
  let failure: TickError | null = null;
  const tracker = new GitHubTracker(config.tracker.repo, {
    gh: app.trackerGh,
    readyLabel: config.readyLabel,
    authors: app.authors,
  });
  const result = await tick({
    config,
    tracker,
    runner,
    repository: new GitRepository({ ...config, locks, pushTo: app.pushTo }),
    journal: new FileJournal(journalDir(config.clonePath)),
    // The triage needs no services: its model has no tools (jhancarlosmj/conductor#57).
    triage: {
      tracker,
      runner: sandbox,
      journal: new FileTriageJournal(triageJournalDir(config.clonePath)),
    },
    // As the tick starts, the clones of the tickets a person closed (jhancarlosmj/conductor#87).
    closedClones: new HostClosedClones({ ...config, trusted: trustedClone(config, locks) }),
    locks,
    ...(hostSlots ? { hostSlots } : {}),
    ...(config.wiki
      ? { wiki: sharedWiki(new GitWiki(config.wiki, process.env, app.wikiPushTo), locks) }
      : {}),
    // The repository's owner is billed for its Actions minutes (jhancarlosmj/conductor#47).
    ...(config.actionsMinutes
      ? { actionsUsage: new GitHubActionsUsage(config.tracker.repo.split('/')[0] ?? '') }
      : {}),
  }).catch((error: unknown) => {
    if (!(error instanceof TickError)) throw error;
    failure = error;
    return error.report;
  });
  // Printed at once, so that a tick that overlaps this one does not cut into it.
  console.log(
    tickSummary({
      project: config.name,
      pinnedIssue: config.pinnedIssue,
      report: result,
      failed: failure !== null,
      at: new Date(),
      strays: kills.all(),
    }).join('\n'),
  );
  if (failure) throw failure;
  return 0;
};

refuseAsEntryPoint(import.meta.url, 'conductor tick <proyecto>');
