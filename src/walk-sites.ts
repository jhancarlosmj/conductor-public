// The run sites of the walk of the screens (ADR 0008). The stack and the
// harness each run in a run site of their own (run-site.ts): a copy of the
// trusted clone, on its own checkout, the stack at the agent's sha, the
// harness at the exact base, never at a ref. Each has a store copy of its
// own, from the base (ADR 0003), and no Claude token. The harness alone may
// write the results folder and open the two FIFOs; the stack may read the
// harness, to run its start and stop commands, and write nothing of it. The
// stack writes its log in a file the host makes outside both copies, which
// the harness may only read: the one thing of the stack it reads (jhancarlosmj/conductor#34). The
// walk file's own process runs under a profile of the Conductor's, with no
// write anywhere and no network, since Seatbelt cannot start a sandbox inside
// another: the host starts it.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { shellCommand } from './pnpm-store.ts';
import type { RunSite } from './run-site.ts';
import { SANDBOX_VARIABLE } from './sandbox-variables.ts';
import type { WalkHarnessSiteRequest, WalkStackSiteRequest } from './site-roles.ts';
import type {
  HarnessSiteOptions,
  LaunchChild,
  StackSiteOptions,
  WalkSite,
  WalkSites,
} from './screen-walk.ts';

/** What opens the walk's two sites. */
export interface WalkRunSites {
  open(request: WalkStackSiteRequest | WalkHarnessSiteRequest): Promise<RunSite>;
}

/** A site as the walk takes it: its checkout, its commands, and its close. */
const walkSite = (site: RunSite): WalkSite => ({
  path: site.path,
  // `; exit $?` keeps the shell from becoming the command, so a command
  // killed by a signal ends with 128 and the signal, never 0.
  exec: (words) => site.sandbox.exec(`${shellCommand(words)}; exit $?`, { signal: site.signal }),
  abort: (reason) => site.abort(reason),
  close: () => site.close(),
});

/** The stack's and the harness's sites, each a run site of its own. */
export class RunSiteWalkSites implements WalkSites {
  private readonly sites: WalkRunSites;

  constructor(sites: WalkRunSites) {
    this.sites = sites;
  }

  /**
   * The harness at the exact `base`, with the walk file written where the
   * project names it: the one thing of the agent's commit it holds. It may
   * write the results folder and the FIFOs.
   */
  async harness({
    ticket,
    base,
    file,
    walk,
    results,
    channel,
    stackLog,
  }: HarnessSiteOptions): Promise<WalkSite> {
    return walkSite(
      await this.sites.open({
        role: 'walk-harness',
        ticket,
        base,
        walkFile: { path: file, content: walk },
        results,
        channel,
        stackLog,
      }),
    );
  }

  /**
   * The stack at the agent's `sha`, with the ignored files, the harness
   * read-only and its log to write.
   */
  async stack({
    sha,
    base,
    ticket,
    harness,
    stackLog,
    variables,
  }: StackSiteOptions): Promise<WalkSite> {
    return walkSite(
      await this.sites.open({
        role: 'walk-stack',
        ticket,
        sha,
        base,
        harness,
        stackLog,
        variables,
      }),
    );
  }
}

/** The system folders the walk's child reads, besides Node's own install. */
const CHILD_SYSTEM_READ = ['/usr', '/bin', '/System', '/Library/Apple', '/private/var/db/dyld'];

/**
 * The sysctl names the walk's child may read: those Sandcastle's own profile
 * allows (its sandboxes/seatbelt.js), which Node needs, and nothing else.
 */
const CHILD_SYSCTL_READ = [
  '(allow sysctl-read',
  '  (sysctl-name "hw.activecpu")',
  '  (sysctl-name "hw.busfrequency_compat")',
  '  (sysctl-name "hw.byteorder")',
  '  (sysctl-name "hw.cacheconfig")',
  '  (sysctl-name "hw.cachelinesize_compat")',
  '  (sysctl-name "hw.cpufamily")',
  '  (sysctl-name "hw.cpufrequency_compat")',
  '  (sysctl-name "hw.cputype")',
  '  (sysctl-name "hw.l1dcachesize_compat")',
  '  (sysctl-name "hw.l1icachesize_compat")',
  '  (sysctl-name "hw.l2cachesize_compat")',
  '  (sysctl-name "hw.l3cachesize_compat")',
  '  (sysctl-name "hw.logicalcpu_max")',
  '  (sysctl-name "hw.machine")',
  '  (sysctl-name "hw.model")',
  '  (sysctl-name "hw.memsize")',
  '  (sysctl-name "hw.ncpu")',
  '  (sysctl-name "hw.nperflevels")',
  '  (sysctl-name-prefix "hw.optional.arm.")',
  '  (sysctl-name-prefix "hw.optional.armv8_")',
  '  (sysctl-name "hw.packages")',
  '  (sysctl-name "hw.pagesize_compat")',
  '  (sysctl-name "hw.pagesize")',
  '  (sysctl-name "hw.physicalcpu")',
  '  (sysctl-name "hw.physicalcpu_max")',
  '  (sysctl-name "hw.logicalcpu")',
  '  (sysctl-name "hw.cpufrequency")',
  '  (sysctl-name "hw.tbfrequency_compat")',
  '  (sysctl-name "hw.vectorunit")',
  '  (sysctl-name "machdep.cpu.brand_string")',
  '  (sysctl-name "kern.argmax")',
  '  (sysctl-name "kern.hostname")',
  '  (sysctl-name "kern.maxfilesperproc")',
  '  (sysctl-name "kern.maxproc")',
  '  (sysctl-name "kern.osproductversion")',
  '  (sysctl-name "kern.osrelease")',
  '  (sysctl-name "kern.ostype")',
  '  (sysctl-name "kern.osvariant_status")',
  '  (sysctl-name "kern.osversion")',
  '  (sysctl-name "kern.secure_kernel")',
  '  (sysctl-name "kern.sysv.semmns")',
  '  (sysctl-name "kern.usrstack64")',
  '  (sysctl-name "kern.version")',
  '  (sysctl-name "sysctl.proc_cputype")',
  '  (sysctl-name "vm.loadavg")',
  '  (sysctl-name-prefix "hw.perflevel")',
  '  (sysctl-name-prefix "kern.proc.pgrp.")',
  '  (sysctl-name-prefix "kern.proc.pid.")',
  '  (sysctl-name-prefix "net.routetable."))',
];

/**
 * The profile the walk file's own process runs under: no write anywhere, no
 * network, no Mach service and so no notification, no fork, so no process
 * that could outlive it (an exec alone, which sandbox-exec needs to start
 * Node), and reads only of the
 * system, Node's install and the `READ_<n>` paths, the harness's checkout,
 * which holds the walk file, but for the `HIDE_<n>` paths: the checkout's
 * `.git` and `.sandcastle`. The harness's copy is a whole clone of the
 * trusted clone, with the objects of every ticket it received, not a
 * worktree whose `.git` is a file (adversarial review of
 * jhancarlosmj/conductor#11). Path lookups show metadata, as in Sandcastle's
 * own; a later rule wins, so the hidden paths show none.
 */
export const walkChildProfile = (readable: number, hidden = 0): string =>
  [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow signal (target same-sandbox))',
    ...CHILD_SYSCTL_READ,
    '(allow file-read-metadata)',
    '(allow file-read* (literal "/"))',
    '(allow file-read* file-write-data (literal "/dev/null"))',
    '(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))',
    `(allow file-read* file-map-executable\n${Array.from(
      { length: readable },
      (_, at) => `  (subpath (param "READ_${at}"))`,
    ).join('\n')})`,
    ...(hidden
      ? [
          `(deny file-read*\n${Array.from(
            { length: hidden },
            (_, at) => `  (subpath (param "HIDE_${at}"))`,
          ).join('\n')})`,
        ]
      : []),
    '',
  ].join('\n');

/** What of each checkout the walk file's process may not read: its git dir and the Conductor's folder. */
const HIDDEN_NAMES = ['.git', '.sandcastle'];

/** `path` with every link followed, as Seatbelt matches it, or as given when missing. */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * Start the walk file's process under walkChildProfile with sandbox-exec,
 * from the host, in a process group of its own. Its PATH holds Node's folder
 * and the system's, its home is empty, and it gets CONDUCTOR_SANDBOX. It
 * may start no process of its own, so killing it leaves nothing behind.
 */
export const seatbeltChild: LaunchChild = (argv, { cwd, readable }) => {
  const nodeBin = dirname(real(process.execPath));
  const paths = [...CHILD_SYSTEM_READ, dirname(nodeBin), ...readable].map(real);
  const hidden = readable.flatMap((path) => HIDDEN_NAMES.map((name) => join(real(path), name)));
  const sandboxed = [
    '/usr/bin/sandbox-exec',
    '-p',
    walkChildProfile(paths.length, hidden.length),
    ...paths.map((path, at) => `-DREAD_${at}=${path}`),
    ...hidden.map((path, at) => `-DHIDE_${at}=${path}`),
    '--',
    ...argv,
  ];
  return spawn(sandboxed[0] as string, sandboxed.slice(1), {
    cwd,
    env: {
      PATH: [nodeBin, '/usr/bin', '/bin'].join(':'),
      HOME: '/var/empty',
      TMPDIR: '/var/empty',
      LANG: 'en_US.UTF-8',
      [SANDBOX_VARIABLE]: '1',
    },
    detached: true,
    // Its errors go nowhere: a pipe no one read would stop it once full.
    stdio: ['pipe', 'pipe', 'ignore'],
  });
};
