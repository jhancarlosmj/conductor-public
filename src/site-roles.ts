// The roles a run site is opened for (CONTEXT.md, ADR 0006), and the one
// table that says what changes from one role to the next: what its site gets,
// which clone it works in and at which sha, what of the host its sandbox
// mounts, which store it uses and what it declares of its sandbox run (ADR
// 0010). The run site, the trusted clone's copies and the reader of the
// declarations all ask this table, so a new role is one more entry here and
// a request type beside it; the one other place is the Orca panel's name for
// its sandbox run (RUN_TITLES in orca-plugin/src/panel.tsx), which the
// panel's type check asks for, since the panel takes only types from src/.
// This module imports only node:path, host-files.ts and types, as the Orca
// panel's worker loads it through sandbox-runs.ts.
import { join } from 'node:path';
import type { MountConfig } from '@ai-hero/sandcastle';
import type { ServiceVariables } from './agent-runner.ts';
import {
  conductorDir,
  reviewBranch,
  reviewCopiesDir,
  triageBranch,
  triageCopiesDir,
  walkCopiesDir,
  walkHarnessBranch,
  walkStackBranch,
} from './host-files.ts';
import type { SandboxStore } from './pnpm-store.ts';
import type { SandboxRunStart } from './sandbox-runs.ts';

/** What the agent's site is opened for: its ticket's own clone, on the ticket's branch. */
export interface AgentSiteRequest {
  readonly role: 'agent';
  readonly ticket: number;
  readonly branch: string;
  /** The log Sandcastle writes for the run, declared with it (ADR 0010). */
  readonly log: string;
  readonly variables?: ServiceVariables;
}

/** What a reviewer's site is opened for. */
export interface ReviewerSiteRequest {
  readonly role: 'reviewer';
  readonly ticket: number;
  /** The agent's commit, checked out on a throwaway branch. */
  readonly sha: string;
  /** The path reviewer or the release reviewer, declared with the run (ADR 0010). */
  readonly reviewer: string;
  /** The log Sandcastle writes for the run, declared with it. */
  readonly log: string;
  /** The walk's results folder, which the reviewer may read and no sandbox write (ADR 0008). */
  readonly screens?: string;
  readonly variables?: ServiceVariables;
}

/**
 * What a triage's site is opened for (jhancarlosmj/conductor#57): a model with
 * no tools reads one issue, so the copy at the base is only where its sandbox
 * runs, and it gets the token and nothing else.
 */
export interface TriageSiteRequest {
  readonly role: 'triage';
  readonly issue: number;
  /** The base, checked out on a throwaway branch. */
  readonly base: string;
  /** The log Sandcastle writes for the run, declared with it. */
  readonly log: string;
}

/** What a store-fill site is opened for: the fill of the project's store. */
export interface StoreFillSiteRequest {
  readonly role: 'store-fill';
  /** The base the store is filled from, checked out on a throwaway branch. */
  readonly base: string;
  readonly branch: string;
  /** The project's store itself, the one thing a fill writes. */
  readonly store: SandboxStore;
}

/**
 * What a hooks-check site is opened for: the run of the project's install of
 * its git hooks at the base, which can write no hook and gets no store, so it
 * fails when the project's hooks are not the base's (pnpm-store.ts).
 */
export interface HooksCheckSiteRequest {
  readonly role: 'hooks-check';
  /** The base the check runs at, checked out on a throwaway branch. */
  readonly base: string;
  readonly branch: string;
}

/** What the walk's stack's site is opened for (ADR 0008). */
export interface WalkStackSiteRequest {
  readonly role: 'walk-stack';
  readonly ticket: number;
  /** The agent's commit, checked out. */
  readonly sha: string;
  /** The base, whose store the stack installs from. */
  readonly base: string;
  /** The harness's checkout, read-only to the stack, for its start and stop commands. */
  readonly harness: string;
  /** The stack's log, a file the host makes outside both copies: the stack's to write (jhancarlosmj/conductor#34). */
  readonly stackLog: string;
  readonly variables?: ServiceVariables;
}

/** What the walk's harness's site is opened for (ADR 0008). */
export interface WalkHarnessSiteRequest {
  readonly role: 'walk-harness';
  readonly ticket: number;
  /** The exact base, which the harness is checked out at and installs from. */
  readonly base: string;
  /**
   * The walk file, as the trusted clone holds it at the agent's sha, and
   * its path in the repository: the one thing of the commit the harness holds.
   */
  readonly walkFile: { readonly path: string; readonly content: string };
  /** The results folder, which only this sandbox may write. */
  readonly results: string;
  /** The FIFOs to the walk's child, which only this sandbox may open. */
  readonly channel: readonly string[];
  /** The stack's log, read-only: the one file of the stack the harness reads (jhancarlosmj/conductor#34). */
  readonly stackLog: string;
}

/** What a site is opened for: its role, and what that role needs to be told. */
export type RunSiteRequest =
  | AgentSiteRequest
  | ReviewerSiteRequest
  | TriageSiteRequest
  | WalkStackSiteRequest
  | WalkHarnessSiteRequest
  | StoreFillSiteRequest
  | HooksCheckSiteRequest;

/** The roles a run site is prepared for, and no other. */
export type RunSiteRole = RunSiteRequest['role'];

/** Which sandbox run it is, as its declaration, the stray processes and the summary name it. */
export interface RunIdentity {
  /** The ticket the run is for; null for a store fill or a check of the git hooks, which are for none. */
  readonly ticket: number | null;
  readonly role: RunSiteRole;
  /** The path reviewer or the release reviewer; null for every other role. */
  readonly reviewer: string | null;
}

/** The request a site of `R` is opened with. */
export type RequestOf<R extends RunSiteRole> = Extract<RunSiteRequest, { readonly role: R }>;

/** The roles whose site is a copy of the trusted clone of its own, removed when the run ends. */
export type CopyRole = Exclude<RunSiteRole, 'agent'>;

/** The copy of the trusted clone a role's site works in. */
export interface RoleCopy<Q> {
  /** Where the role's copies live by default, which no sandbox sees. */
  readonly root: (clonePath: string) => string;
  /** The name a copy has in the tick's log. */
  readonly label: string;
  /** The sha the copy is checked out at, and the throwaway branch it sits on. */
  readonly checkout: (request: Q) => { readonly sha: string; readonly branch: string };
}

/** The store a role's sandbox gets. */
export type RoleStore<Q> =
  /** A copy of the run's own, made from `base`, or from the base of the site's clone without one. */
  | { readonly kind: 'copy'; readonly base?: (request: Q) => string }
  /** The project's store itself, which the request brings and the site never removes. */
  | { readonly kind: 'filled'; readonly of: (request: Q) => SandboxStore }
  | { readonly kind: 'none' };

/** Everything that changes with the role of a site opened with `Q`. */
export interface SiteRole<
  Q extends RunSiteRequest,
  C extends RoleCopy<Q> | null = RoleCopy<Q> | null,
> {
  readonly token: boolean;
  readonly ignoredFiles: boolean;
  readonly variables: boolean;
  /** Whether the sandbox gets a copy of the project's toolchains of its own (jhancarlosmj/conductor#82). */
  readonly toolchains: boolean;
  readonly store: RoleStore<Q>;
  /** The copy the site works in; null for the agent, which works in its ticket's own clone. */
  readonly copy: C;
  /** The paths of the host its sandbox gets beyond its clone and store: the one place that says them. */
  readonly mountsOf: (request: Q) => MountConfig[];
  /** What the site declares of its sandbox run but the sha, which its clone gives (ADR 0010). */
  readonly declared: (request: Q) => Pick<SandboxRunStart, 'ticket' | 'reviewer' | 'log'>;
  /** A file the host writes into the clone before anything else sees it. */
  readonly file?: (request: Q) => { readonly path: string; readonly content: string };
}

/** Where the store's fill and the check of the git hooks get their copies. */
const pnpmCopiesDir = (clonePath: string) => join(conductorDir(clonePath), 'pnpm', 'copies');

/** A path of the host the sandbox may only read. */
const readOnly = (path: string): MountConfig => ({
  hostPath: path,
  sandboxPath: path,
  readonly: true,
});

/** What a run for no ticket and with no log declares. */
const forNoTicket = () => ({ ticket: null, reviewer: null, log: null });

/** Each role, and what its site gets and does (jhancarlosmj/conductor#11, #17). */
export const SITE_ROLES: {
  readonly [R in RunSiteRole]: SiteRole<
    RequestOf<R>,
    R extends CopyRole ? RoleCopy<RequestOf<R>> : null
  >;
} = {
  agent: {
    token: true,
    ignoredFiles: true,
    variables: true,
    toolchains: true,
    store: { kind: 'copy' },
    copy: null,
    mountsOf: () => [],
    declared: ({ ticket, log }) => ({ ticket, reviewer: null, log }),
  },
  reviewer: {
    token: true,
    ignoredFiles: true,
    variables: true,
    toolchains: true,
    store: { kind: 'copy' },
    copy: {
      root: reviewCopiesDir,
      label: 'review copy',
      checkout: ({ ticket, sha }) => ({ sha, branch: reviewBranch(ticket, sha) }),
    },
    mountsOf: ({ screens }) => (screens ? [readOnly(screens)] : []),
    declared: ({ ticket, reviewer, log }) => ({ ticket, reviewer, log }),
  },
  triage: {
    token: true,
    ignoredFiles: false,
    variables: false,
    toolchains: false,
    store: { kind: 'none' },
    copy: {
      root: triageCopiesDir,
      label: 'triage copy',
      checkout: ({ issue, base }) => ({ sha: base, branch: triageBranch(issue, base) }),
    },
    mountsOf: () => [],
    declared: ({ issue, log }) => ({ ticket: issue, reviewer: null, log }),
  },
  'walk-stack': {
    token: false,
    ignoredFiles: true,
    variables: true,
    toolchains: true,
    store: { kind: 'copy', base: ({ base }) => base },
    copy: {
      root: walkCopiesDir,
      label: 'walk copy',
      checkout: ({ ticket, sha }) => ({ sha, branch: walkStackBranch(ticket, sha) }),
    },
    mountsOf: ({ harness, stackLog }) => [
      readOnly(harness),
      { hostPath: stackLog, sandboxPath: stackLog },
    ],
    declared: ({ ticket }) => ({ ticket, reviewer: null, log: null }),
  },
  'walk-harness': {
    token: false,
    ignoredFiles: false,
    variables: false,
    toolchains: false,
    store: { kind: 'copy', base: ({ base }) => base },
    copy: {
      root: walkCopiesDir,
      label: 'walk copy',
      checkout: ({ ticket, base }) => ({ sha: base, branch: walkHarnessBranch(ticket, base) }),
    },
    mountsOf: ({ results, channel, stackLog }) => [
      ...[results, ...channel].map((path) => ({ hostPath: path, sandboxPath: path })),
      readOnly(stackLog),
    ],
    declared: ({ ticket }) => ({ ticket, reviewer: null, log: null }),
    file: ({ walkFile }) => walkFile,
  },
  'store-fill': {
    token: false,
    ignoredFiles: false,
    variables: false,
    toolchains: false,
    store: { kind: 'filled', of: ({ store }) => store },
    copy: {
      root: pnpmCopiesDir,
      label: 'store fill copy',
      checkout: ({ base, branch }) => ({ sha: base, branch }),
    },
    mountsOf: () => [],
    declared: forNoTicket,
  },
  'hooks-check': {
    token: false,
    ignoredFiles: false,
    variables: false,
    toolchains: false,
    store: { kind: 'none' },
    copy: {
      root: pnpmCopiesDir,
      label: 'hooks check copy',
      checkout: ({ base, branch }) => ({ sha: base, branch }),
    },
    mountsOf: () => [],
    declared: forNoTicket,
  },
};

/**
 * The entry of `request`'s role, typed for that request. The table gives each
 * role the entry of its own request, which a lookup by a role TypeScript only
 * knows as a union cannot tell; this is the one place that says so.
 */
export const siteRoleOf = <Q extends RunSiteRequest>(request: Q): SiteRole<Q> =>
  SITE_ROLES[request.role] as unknown as SiteRole<Q>;

/** The copy of the trusted clone `request`'s site works in, typed for that request, as siteRoleOf. */
export const roleCopyOf = <Q extends RequestOf<CopyRole>>(request: Q): RoleCopy<Q> =>
  SITE_ROLES[request.role].copy as unknown as RoleCopy<Q>;

/** Whether `request` is for the agent's site, the one role with no copy of the trusted clone. */
export const isAgentRequest = (request: RunSiteRequest): request is AgentSiteRequest =>
  SITE_ROLES[request.role].copy === null;

/** Whether `role` names a role a run site is opened for. */
export const isRunSiteRole = (role: string): role is RunSiteRole => Object.hasOwn(SITE_ROLES, role);
