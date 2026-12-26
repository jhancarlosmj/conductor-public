// The verdict and the merge. On a ticket in agent:review the Conductor
// runs, one after another, each path reviewer whose paths the change touches
//, then release-reviewer, each in a fresh sandbox on the agent's exact
// sha, with the reviewers' prompts and the policy read from origin/<base>. A
// change to a protected path is reviewed like any other, and only after the
// GO waits for a person, with the verdict on top (ADR 0018).
// A commit no longer on top of origin/<base> is a base advance: no
// reviewer runs, and the agent's session is resumed to rebase onto the new
// base and run its checks again; the next review is on the rebased sha. A
// rebase that left the sha off that same base is a failure. A sha the base
// already holds, with no merge in the journal, has nothing of the agent's to
// merge and waits for a person. Defects
// from the path reviewers, together, are one failure; with none, their reports
// reach release-reviewer in its prompt. With GO and no commit crediting a
// tool, the base is checked again; it pushes the sha to its branch, opens the
// pull request and journals checks-pending, which starts the wait for its
// checks, leaving the ticket in agent:review (#2). A tick that stopped after
// the GO and before that event does the rest of it without reviewing again,
// with every check before the push made again on the base as it is then.
// A later tick that finds the checks pending runs no reviewer: it reads the
// pull request's checks on that sha alone. Every wait counts from the
// checks-pending event. While a check runs, the ticket waits, and once
// CHECKS_TIMEOUT_MINUTES have passed it goes to a person with no failure
// counted. A failed check is a failure; one cancelled, stale or waiting for
// approval has nothing for the agent to fix and waits for a person, as do
// checks the tracker cannot read. With every check passed, or none at all
// once NO_CHECKS_GRACE_MINUTES have passed, the base is checked once more and
// the Conductor merges by pushing the same sha to origin/<base> as a
// fast-forward, which git refuses if the base moved on meanwhile: that too is
// a base advance (ADR 0002). A sha already in the base by then was pushed by
// a tick that died, and only the merge is left to record. The tracker then
// confirms the pull request shows as merged. A STOP, an output
// outside the schema, a credited commit or a failed check resumes the agent's
// session with the reasons; the third failure in a row waits for a person.
// So does a closing report outside its schema, checked
// before the reviewer runs, and acceptance criteria that changed since the
// attempt: the closing pairs proofs and criteria by position. A person who
// moves the ticket while the reviewer runs stops the push, and so does
// a brake, with the ticket left in agent:review; the brake stops the
// push to the base too, with the checks left pending. So does a tick that read
// fewer Actions minutes left than the reserve, which holds the push and the
// pull request, says so once and leaves the GO for a later tick
// (jhancarlosmj/conductor#47). A merge goes on to the closing.
import { ACTIONS_HOLD_OPENING, actionsHoldComment, isRead } from './actions-minutes.ts';
import { attempt, resumable, type ResumeReasons } from './attempt.ts';
import { attributionIn } from './attribution.ts';
import { BrakeError } from './brake.ts';
import { close } from './close.ts';
import { checkReport } from './closing-report.ts';
import type { TickDeps } from './deps.ts';
import { reviewStepOf } from './review-step.ts';
import {
  JournalInvariantError,
  type ApprovedPullRequest,
  type ChecksPendingEntry,
  type TicketRecord,
} from './journal.ts';
import { unmentioned } from './mentions.ts';
import {
  bullets,
  codeBlock,
  describeError,
  hideHome,
  runFailure,
  shortSha,
  TicketMoves,
  type TickResult,
} from './moves.ts';
import { ignoredAmong } from './ignored-files.ts';
import { checkPathReport, pathReportSchema, type PathReport } from './path-review.ts';
import {
  parsePolicy,
  protectedAmong,
  pathReviewersFor,
  RELEASE_REVIEWER,
  type PathReviewer,
  type Policy,
} from './policy.ts';
import {
  buildPathReviewPrompt,
  buildReviewPrompt,
  REVIEW_TAG,
  reviewLimits,
  VERDICT_TAG,
} from './prompt.ts';
import { hooksInstallCommand } from './pnpm-store.ts';
import type { Repository } from './repository.ts';
import {
  walkFailed,
  type ScreenWalkResult,
  type StackOutput,
  type WalkInstallFailure,
} from './screen-walk.ts';
import {
  compareWalkBlock,
  walkFileOf,
  WALK_BLOCK_COPY,
  type ProjectConfig,
  type ScreenWalkConfig,
  type WalkBlockMismatch,
} from './config.ts';
import { foldPath } from './path-fold.ts';
import { MAX_FAILURES, type Ticket } from './ticket.ts';
import type { Standing } from './repository.ts';
import {
  ClosedTicketError,
  type CheckState,
  type PullRequest,
  type PullRequestCheck,
} from './tracker.ts';
import { checkVerdict, verdictSchema, type Verdict } from './verdict.ts';

/** How long the pull request checks may run, from the checks-pending event (#2). */
export const CHECKS_TIMEOUT_MINUTES = 60;

/**
 * How long a pull request with no checks waits, from the checks-pending
 * event, before it counts as green: the host creates its checks a little
 * after the push, and a project that runs checks must not merge in that gap.
 */
export const NO_CHECKS_GRACE_MINUTES = 5;

/**
 * How many failed checks a failure describes in full, and how much of each
 * log: the rest are only counted, so the comment stays far below the
 * tracker's limit (65,536 characters on GitHub) whatever fails.
 */
export const MAX_CHECKS_DESCRIBED = 5;
export const MAX_CHECK_LOG_CHARS = 4_000;

/** A failed attempt: what the ticket's comment says and what the agent is told. */
interface Failure extends ResumeReasons {
  /** Spanish, for the ticket's comment. */
  readonly comment: string;
}

/** Why a ticket whose criteria changed since its attempt waits for a person. */
const CRITERIA_CHANGED =
  'Los criterios de aceptación del ticket cambiaron desde que el agente lo empezó. El cierre empareja cada prueba con un criterio por su posición, así que no sigo: relánzalo o devuélvele los criterios que tenía.';

const where = (sha: string | null) => (sha ? `\`${shortSha(sha)}\`` : 'ninguna parte');

const quoteVerdict = (verdict: Verdict): string =>
  `Veredicto de \`release-reviewer\` sobre \`${verdict.commit}\`: **${verdict.verdict}**\n${bullets(verdict.reasons)}`;

/**
 * Why a commit that holds a path of the project's ignored files waits for a
 * person (jhancarlosmj/conductor#4): it names the paths, never their content.
 */
const holdsIgnored = (sha: string, ignored: readonly string[], paths: readonly string[]) =>
  `El cambio en ${where(sha)} añade o cambia ficheros que git ignora y que el Conductor copia en el clon de cada ejecución (${ignored.map((path) => `\`${path}\``).join(', ')}): no entran en ningún commit, así que no lo reviso ni hago push. Una persona decide:\n${bullets(paths.map((path) => `\`${path}\``))}`;

/**
 * The Conductor's own folder in each run's checkout, whatever its case: the
 * host reads each sandbox's environment from its `.env` (ADR 0008), so no
 * commit may bring anything there, not even a link in its place.
 */
const CONDUCTOR_FOLDER = '.sandcastle';

/** Whether `path` is under the Conductor's folder, however the commit spells its name (path-fold.ts). */
const inConductorFolder = (path: string): boolean =>
  foldPath(path).split('/')[0] === CONDUCTOR_FOLDER;

const holdsConductorFolder = (sha: string, paths: readonly string[]) =>
  `El cambio en ${where(sha)} toca \`.sandcastle/\`, la carpeta propia del Conductor en cada copia, de la que el host lee el entorno de cada sandbox: no lo reviso, no recorro sus pantallas ni hago push. Una persona decide:\n${bullets(paths.map((path) => `\`${path}\``))}`;

/**
 * Every path that any commit on `sha` that `base` lacks touches, and the
 * change as a whole, read from the trusted clone: a push sends each of those
 * commits, though a later one took the path out again.
 */
const pathsIn = async (
  deps: TickDeps,
  base: string,
  sha: string,
  changed: readonly string[],
): Promise<string[]> => {
  const touched = await deps.repository.touchedFiles(base, sha);
  return [...new Set([...changed, ...touched])];
};

/** What of `paths` waits for a person before any copy or push: the Conductor's folder, then the ignored files. */
const heldPaths = (config: TickDeps['config'], paths: readonly string[]) => ({
  conductorPaths: paths.filter(inConductorFolder).sort(),
  ignored: config.ignoredFiles ? ignoredAmong(paths, config.ignoredFiles) : [],
});

/**
 * Why a ticket whose harness could not install waits for a person
 * (jhancarlosmj/conductor#27): the install's command, exit code and output,
 * and the safe command that writes the project's git hooks into its clone,
 * since a `prepare` that writes them fails in every sandbox until a person
 * runs it (ADR 0004). The host's home is `~` in all of it, which a shell
 * expands in the command since no word of it that holds the home is quoted.
 */
const installFailed = (
  { clonePath, gitHooksInstall }: Pick<ProjectConfig, 'clonePath' | 'gitHooksInstall'>,
  repository: Pick<Repository, 'exportCommand'>,
  sha: string,
  { base, output, install }: { base: string; output?: string; install: WalkInstallFailure },
): string => {
  const hooksWarning = install.hooksMismatch
    ? `La comprobación de los hooks de git (\`hooks-check\`) avisa: los hooks del clon del proyecto no son los de la base \`${shortSha(base)}\`, así que toda instalación que los escribe falla en el sandbox.`
    : null;
  const fix = gitHooksInstall
    ? `Si el \`prepare\` del proyecto escribe hooks de git, el clon del proyecto necesita los de la base, y ningún sandbox puede escribirlos (ADR 0004). Esta orden los escribe en el host sin ejecutar nada del clon:\n\n${codeBlock(hideHome(hooksInstallCommand(gitHooksInstall, { clonePath, exportBase: repository.exportCommand(base) })))}`
    : 'El proyecto no declara `gitHooksInstall`. Si su `prepare` instala hooks de git, hace falta: añádelo a la configuración del proyecto (ver `gitHooksInstall` en `docs/configuration.md` del Conductor) y con él este comentario trae la orden segura que los escribe en el clon. Si no, la salida de arriba dice qué le falta al entorno.';
  return [
    `El recorrido de pantallas de \`${shortSha(sha)}\` no pudo instalar, así que no lanzo los revisores: lo trato como un fallo del entorno, no como un veredicto sobre el cambio, y no cuenta como fallo del agente.`,
    `La instalación del arnés, en la base \`${shortSha(base)}\` (\`${hideHome(install.command)}\`) salió con ${install.exitCode}${output ? `. El final de su salida:\n\n${codeBlock(hideHome(output))}` : ', sin salida.'}`,
    ...(hooksWarning ? [hooksWarning] : []),
    fix,
    'Cuando esté arreglado, vuelve a ponerle `agent:review` y recorro y reviso el mismo commit.',
  ].join('\n\n');
};

/**
 * Why a change to a protected path waits for a person, and how that person
 * reviews it: the Conductor pushes nothing of it, since the checks on origin
 * run what a pushed branch brings, so the comment gives the commands that
 * read it on the host and push it from the trusted clone
 * (jhancarlosmj/conductor#31). The host's home is `~` in them.
 */
const touchesProtected = (
  repository: Pick<Repository, 'diffCommand' | 'pushCommand'>,
  baseBranch: string,
  { base, sha, branch }: { base: string; sha: string; branch: string },
  paths: readonly string[],
  { hostChecks }: Pick<Policy, 'hostChecks'>,
) =>
  [
    `El cambio en ${where(sha)} toca rutas protegidas, que solo fusiona una persona:\n${bullets(paths.map((path) => `\`${path}\``))}`,
    `No subo la rama a origin ni abro la PR: los checks de GitHub ejecutan lo que trae la rama, así que súbela solo después de leer el cambio. Esta orden lo muestra en el host:\n\n${codeBlock(hideHome(repository.diffCommand(base, sha)))}`,
    ...(hostChecks.length
      ? [
          `Pasa en el host antes de subirla, sobre \`${sha}\`, lo que ningún sandbox ejecuta:\n\n${codeBlock(hostChecks.join('\n'))}`,
        ]
      : []),
    `Y esta sube la rama \`${branch}\` desde el clon de confianza, para revisarla en una PR contra \`${baseBranch}\`:\n\n${codeBlock(hideHome(repository.pushCommand(branch, sha)))}`,
  ].join('\n\n');

/** Each commit on `sha` that `base` lacks and that credits a tool, with what credits it. */
const creditedIn = async (deps: TickDeps, base: string, sha: string): Promise<string[]> =>
  (await deps.repository.commits(base, sha)).flatMap((commit) => {
    const marker = attributionIn(commit);
    return marker ? [`${commit.sha}: ${marker}`] : [];
  });

/**
 * What the agent reads after a STOP on a commit whose walk failed: the walk
 * ran with the base's harness, never the commit's (ADR 0008), so a walk that
 * relies on what the change adds to the harness fails (ADR 0018). Nothing
 * when the walk did not run or proved every criterion.
 */
const baseHarnessNote = (screens?: ScreenWalkResult): string =>
  screens && walkFailed(screens)
    ? ` The screen walk ran with the harness at the base ${screens.base}, not with the one your commit brings: a walk that relies on a change to the harness fails, so prove such a change with the harness's own tests.`
    : '';

/** The verdict's quote that opens a comment once there is a verdict, or nothing before. */
const opening = (verdict?: Verdict) => (verdict ? `${quoteVerdict(verdict)}\n\n` : '');

export const review = async (deps: TickDeps, number: number): Promise<TickResult> => {
  const { config, tracker, runner, repository, journal } = deps;

  // Read it again: the listing may be stale by now.
  const ticket = await tracker.get(number);
  const moves = new TicketMoves(deps, number, 'agent:review');

  const next = await reviewStepOf(ticket, await journal.read(number), config, (branch) =>
    repository.branchTip(number, branch),
  );
  switch (next.kind) {
    case 'not-in-review':
      return { ticket: null };
    case 'no-sha':
      return moves.to(
        'needs-decision',
        'El diario local no tiene el commit del agente para este ticket: no sé qué revisar.',
      );
    case 'closing':
      return close(deps, moves, ticket, next.record);
    case 'closed':
      // A person who closed it after the listing took it: no reviewer, push or merge for it.
      throw new ClosedTicketError(number);
    case 'criteria-changed':
      return moves.to('needs-decision', CRITERIA_CHANGED);
    case 'tip-moved':
      return moves.to(
        'needs-decision',
        `La rama \`${next.branch}\` está en ${where(next.tip)}, pero el agente terminó en ${where(next.sha)}: no reviso ni fusiono un commit que el agente no entregó.`,
      );
  }
  const { record, request } = next;
  const { branch, sha } = record;
  // Taken again from the ticket's own clone, every object checked against its
  // hash (ADR 0006): a tick that stopped before the attempt took it, or a
  // clone of the trusted one made again, finds it here.
  try {
    await repository.receive(number, sha);
  } catch (error) {
    if (error instanceof BrakeError) throw error;
    return moves.to(
      'needs-decision',
      `No pude leer el commit del agente ${where(sha)} tal como es: ${describeError(error)}\n\nNo lo reviso ni lo fusiono.`,
    );
  }
  if (next.kind === 'checks' && next.pending) return awaitChecks(deps, moves, ticket, next.pending);
  if (next.kind === 'open-for-checks') return openForChecks(deps, moves, ticket, record, sha);

  let base: string;
  let policy: Policy;
  let instructions: string;
  try {
    base = await repository.fetchBase();
    policy = parsePolicy(await repository.readFile(base, config.policyPath));
    instructions = await repository.readFile(base, policy.verdictReviewer.prompt);
  } catch (error) {
    return moves.to(
      'needs-decision',
      `No pude leer la política de \`origin/${config.baseBranch}\`: ${describeError(error)}`,
    );
  }

  // Read from the trusted clone, which takes the agent's commit with every
  // object checked against its hash (ADR 0005): one an agent rewrote fails it.
  let changed: string[];
  let ignored: string[];
  let conductorPaths: string[];
  try {
    changed = await repository.changedFiles(base, sha);
    ({ conductorPaths, ignored } = heldPaths(config, await pathsIn(deps, base, sha, changed)));
  } catch (error) {
    if (error instanceof JournalInvariantError || error instanceof BrakeError) throw error;
    return moves.to(
      'needs-decision',
      `No pude leer el commit del agente ${where(sha)} tal como es: ${describeError(error)}\n\nNo lo reviso ni lo fusiono.`,
    );
  }
  // Checked out in a copy, it would choose what the host gives a sandbox: no copy is made of it.
  if (conductorPaths.length) {
    return moves.to('needs-decision', holdsConductorFolder(sha, conductorPaths));
  }
  // Its push would send to origin a copy that never leaves the host: no reviewer sees it either.
  if (ignored.length) {
    return moves.to('needs-decision', holdsIgnored(sha, config.ignoredFiles ?? [], ignored));
  }
  // A rebase comes before any reviewer, so the reviews are on the sha that would be merged.
  let standing: Standing;
  try {
    standing = await repository.standing(sha, base);
  } catch (error) {
    return cannotRead(moves, config.baseBranch, error);
  }
  if (standing.place !== 'on-top') return leaveTheBase(deps, moves, ticket, { sha, standing });

  // The reviewer's time is spent only on work the Conductor can close.
  const reportCheck = checkReport(record.report, request);
  if (!reportCheck.valid) {
    return fail(deps, moves, ticket, {
      comment: `El informe de cierre del agente no cumple su esquema (${reportCheck.problem}), así que no lanzo el revisor.`,
      summary:
        'Your closing report did not match its schema, so the release reviewer did not run. Commit only if something needs fixing.',
      reasons: [reportCheck.problem],
    });
  }

  // The Conductor walks the screens itself, before any reviewer (ADR 0008).
  const screens = await walkScreens(deps, number, { sha, base, changed });
  if (screens?.walkBlock) moves.noteForPerson(walkBlockNote(screens.walkBlock, base));
  if (screens?.stack) moves.noteForNextMove(stackOutputComment(sha, screens.stack));
  // A harness that cannot install at the base is the environment's fault, not
  // the change's: no reviewer judges it and no failure is counted
  // (jhancarlosmj/conductor#27). A stack that fails where the harness installed
  // the same command is the change's, so release-reviewer sees its cause.
  if (screens?.kind === 'inconclusive' && screens.install?.site === 'harness') {
    return moves.to(
      'needs-decision',
      installFailed(config, repository, sha, { ...screens, install: screens.install }),
    );
  }

  const pathReview = await runPathReviewers(deps, moves, ticket, {
    sha,
    base,
    reviewers: pathReviewersFor(changed, policy),
  });
  if (pathReview.kind === 'moved') return pathReview.result;
  const withDefects = pathReview.reviews.filter((review) => defectsOf(review).length);
  if (withDefects.length) {
    return fail(deps, moves, ticket, {
      comment: `Los revisores por ruta encontraron defectos en \`${shortSha(sha)}\`, así que no lanzo \`${RELEASE_REVIEWER}\`:\n\n${withDefects.map(describeDefects).join('\n\n')}`,
      summary: `The path reviewers ${withDefects.map(reviewerOf).join(', ')} found defects on commit ${sha}, so the release reviewer did not run. Fix them all: every path reviewer that applies reviews the new commit again.`,
      reasons: withDefects.flatMap((review) =>
        defectsOf(review).map((defect) => `${reviewerOf(review)}: ${defect}`),
      ),
    });
  }
  // None found a defect, so every review is a report.
  const reports = pathReview.reviews.flatMap((review) => (review.valid ? [review.report] : []));

  let raw: unknown;
  try {
    raw = await runner.review({
      ticket: number,
      sha,
      name: RELEASE_REVIEWER,
      prompt: buildReviewPrompt(
        instructions,
        ticket,
        config,
        { sha, baseSha: base },
        reviewLimits(policy.verdictReviewer.settings),
        reports,
        screens,
      ),
      reviewer: policy.verdictReviewer.settings,
      output: { tag: VERDICT_TAG, schema: verdictSchema({ ticket: number, sha }) },
      ...(screens?.folder ? { screens: screens.folder } : {}),
    });
  } catch (error) {
    if (error instanceof BrakeError) throw error;
    return moves.to('needs-decision', runFailure('El revisor', error));
  }

  const check = checkVerdict(raw, { ticket: number, sha });
  await journal.record(
    number,
    check.valid
      ? { type: 'verdict', sha, verdict: check.value.verdict, reasons: check.value.reasons }
      : { type: 'verdict', sha, verdict: 'INVALID', reasons: [check.problem] },
  );

  if (!check.valid) {
    return fail(deps, moves, ticket, {
      comment: `El veredicto sobre \`${shortSha(sha)}\` no cumple su esquema (${check.problem}), así que cuenta como STOP.`,
      summary: `The release reviewer's verdict on commit ${sha} did not match its schema, so it counts as STOP. If you find nothing to fix, commit nothing and end with the completion signal.${baseHarnessNote(screens)}`,
      reasons: [check.problem],
    });
  }
  const { value: verdict } = check;
  if (verdict.verdict === 'STOP') {
    return fail(deps, moves, ticket, {
      comment: quoteVerdict(verdict),
      summary: `The release reviewer returned STOP on commit ${sha}.${baseHarnessNote(screens)}`,
      reasons: verdict.reasons,
    });
  }

  // GO. The reviewer ran in its own sandbox; make sure nothing moved meanwhile.
  const tipAfter = await repository.branchTip(ticket.number, branch);
  if (tipAfter !== sha) {
    return moves.to(
      'needs-decision',
      `${quoteVerdict(verdict)}\n\nLa rama \`${branch}\` cambió durante el veredicto (ahora en ${where(tipAfter)}): no fusiono.`,
    );
  }
  // Minutes went by: a person who moved the ticket meanwhile decides, not the GO.
  await moves.confirm();

  return awaitPullRequest(deps, moves, ticket, { branch, sha, verdict });
};

/**
 * The GO on `sha` stands, but the tick that gave it stopped before the wait
 * for the checks began. Only a pull request the journal holds for this same
 * sha was pushed and opened; any other is that of an earlier sha, so the push
 * and the pull request are done again first, both of them idempotent.
 */
const openForChecks = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  record: TicketRecord,
  sha: string,
): Promise<TickResult> => {
  if (record.pullRequest !== undefined && record.pullRequestSha === sha) {
    await deps.journal.record(ticket.number, { type: 'checks-pending', sha });
    return { ticket: null };
  }
  const go = record.verdicts.findLast((entry) => entry.sha === sha && entry.verdict === 'GO');
  const verdict: Verdict = {
    ticket: ticket.number,
    commit: sha,
    verdict: 'GO',
    reasons: go?.reasons ?? [],
  };
  return awaitPullRequest(deps, moves, ticket, { branch: record.branch, sha, verdict });
};

/**
 * Push `sha` to its branch, open the pull request or take over the open one,
 * and journal both, the checks-pending event starting the wait for its
 * checks. The checks take minutes: a later tick reads them. Every push of a
 * GO goes through here, the one just given and the one a tick stopped short
 * of (the brake, or a person moving the ticket, after the GO was journalled),
 * so every check that stands between a GO and its push is made here.
 */
const awaitPullRequest = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  { branch, sha, verdict }: { branch: string; sha: string; verdict: Verdict },
): Promise<TickResult> => {
  const { config, tracker, repository, journal } = deps;
  const number = ticket.number;
  // Checked against the base as it is now, whatever gave the GO: a GO the
  // journal kept from before the project named its ignored files, held the
  // Conductor's folder or protected a path, included.
  let base: string;
  let changed: string[];
  let ignored: string[];
  let conductorPaths: string[];
  let policy: Policy;
  let credited: string[];
  try {
    base = await repository.fetchBase();
    changed = await repository.changedFiles(base, sha);
    ({ conductorPaths, ignored } = heldPaths(config, await pathsIn(deps, base, sha, changed)));
    policy = parsePolicy(await repository.readFile(base, config.policyPath));
    credited = await creditedIn(deps, base, sha);
  } catch (error) {
    return await cannotMerge(moves, error, verdict);
  }
  if (conductorPaths.length) {
    return moves.to(
      'needs-decision',
      `${opening(verdict)}${holdsConductorFolder(sha, conductorPaths)}`,
    );
  }
  if (ignored.length) {
    return moves.to(
      'needs-decision',
      `${opening(verdict)}${holdsIgnored(sha, config.ignoredFiles ?? [], ignored)}`,
    );
  }
  const touched = protectedAmong(changed, policy, config.policyPath);
  if (touched.length) {
    return moves.to(
      'needs-decision',
      `${opening(verdict)}${touchesProtected(repository, config.baseBranch, { base, sha, branch }, touched, policy)}`,
    );
  }
  if (credited.length) {
    return fail(deps, moves, ticket, {
      comment: `${quoteVerdict(verdict)}\n\nNo hago push: hay commits con atribución a una herramienta.`,
      summary:
        'Some commits on your branch credit a tool, which this project forbids. Rewrite them so no message, author or committer credits a tool, keeping every change.',
      reasons: credited,
    });
  }
  // The reviews took minutes: only a commit still on top of the base goes on.
  let standing: Standing;
  try {
    standing = await repository.standing(sha, base);
  } catch (error) {
    return await cannotMerge(moves, error, verdict);
  }
  if (standing.place !== 'on-top')
    return leaveTheBase(deps, moves, ticket, { sha, standing, verdict });

  // The push and the pull request start CI: with fewer Actions minutes left than the
  // reserve, the GO waits in agent:review for a later tick (jhancarlosmj/conductor#47).
  if (deps.actionsMinutes?.holds(number)) {
    return holdForMinutes(deps, moves, ticket, sha);
  }

  try {
    await repository.push(branch, sha);
    const pullRequest: PullRequest = await tracker.openPullRequest({
      ticket: number,
      branch,
      base: config.baseBranch,
      title: unmentioned(`${ticket.title} (#${number})`),
      body: unmentioned(
        `Ticket #${number}, rama \`${branch}\`.\n\n${quoteVerdict(verdict)}\n\nCuando todos los checks de la PR pasen sobre \`${sha}\`, la fusión es un push fast-forward de ese commit a \`${config.baseBranch}\`, que git rechaza si la base avanzó.`,
      ),
    });
    await journal.record(number, { type: 'pull-request', number: pullRequest.number, sha });
    await journal.record(number, { type: 'checks-pending', sha });
  } catch (error) {
    return await cannotMerge(moves, error, verdict);
  }
  return { ticket: null };
};

/**
 * Leave the ticket in agent:review with its GO journalled, so a later tick opens the pull
 * request without reviewing again, and say why once: a tick that holds it again finds the
 * Conductor's last comment on it already says so.
 */
const holdForMinutes = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  sha: string,
): Promise<TickResult> => {
  const reading = deps.actionsMinutes?.reading;
  const said = ticket.comments
    .findLast((comment) => comment.fromConductor)
    ?.body.startsWith(ACTIONS_HOLD_OPENING);
  if (!said && isRead(reading)) {
    // Written only while the ticket is still in agent:review and open, as a move is.
    await moves.comment(actionsHoldComment(reading, sha));
  }
  return { ticket: null };
};

/** The push or the merge failed: a person decides. The brake and a bug of the journal stop the tick. */
const cannotMerge = (moves: TicketMoves, error: unknown, verdict?: Verdict) => {
  if (error instanceof JournalInvariantError || error instanceof BrakeError) throw error;
  return moves.to('needs-decision', `${opening(verdict)}No pude fusionar: ${describeError(error)}`);
};

/** The checks in each state, each in the tracker's order. */
const byState = (checks: readonly PullRequestCheck[]): Record<CheckState, PullRequestCheck[]> => {
  const groups: Record<CheckState, PullRequestCheck[]> = {
    pending: [],
    passed: [],
    failed: [],
    stopped: [],
  };
  for (const check of checks) groups[check.state].push(check);
  return groups;
};

/** Check names as a list for the ticket's comment. */
const checkNames = (checks: readonly PullRequestCheck[]) =>
  bullets(checks.map((check) => `\`${check.name}\``));

/**
 * The failure failed checks make: the first MAX_CHECKS_DESCRIBED with the end
 * of their log, cut to MAX_CHECK_LOG_CHARS, and the rest only counted.
 */
const checksFailure = (
  failed: readonly PullRequestCheck[],
  { pullRequest, sha }: ApprovedPullRequest,
): Failure => {
  const described = failed.slice(0, MAX_CHECKS_DESCRIBED).map((check) => ({
    name: check.name,
    log: check.log?.slice(-MAX_CHECK_LOG_CHARS),
  }));
  const more = failed.length - described.length;
  const names = described.map((check) => check.name).join(', ');
  return {
    comment: [
      `Los checks de la PR #${pullRequest} fallaron sobre \`${shortSha(sha)}\`:`,
      ...described.map(({ name, log }) =>
        log ? `**\`${name}\`**\n\n${codeBlock(log)}` : `**\`${name}\`**, sin log.`,
      ),
      ...(more ? [`Y ${more} más.`] : []),
    ].join('\n\n'),
    summary: `The pull request checks failed on commit ${sha}: ${names}${more ? ` and ${more} more` : ''}. Fix what made them fail and commit; the new commit is reviewed again before its own checks run.`,
    reasons: [
      ...described.map(({ name, log }) =>
        log
          ? `Check ${name} failed. The end of its log:\n${log}`
          : `Check ${name} failed, with no log.`,
      ),
      ...(more ? [`${more} more checks failed.`] : []),
    ],
  };
};

/**
 * The pull request of the GO on `sha` is open. Read its checks on `sha`: a
 * failed one is a failure, whatever the others do; one that ended with no
 * result waits for a person, as do checks the tracker cannot read. Every
 * wait counts from the checks-pending event: with no checks yet, the host
 * may not have created them, so the ticket waits NO_CHECKS_GRACE_MINUTES;
 * with one still running, it waits CHECKS_TIMEOUT_MINUTES, and then a person
 * decides, with no failure counted. With every check passed, or none, merge.
 */
const awaitChecks = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  pending: ChecksPendingEntry,
): Promise<TickResult> => {
  const { tracker, journal } = deps;
  const { pullRequest, sha } = pending;
  const onSha = `Los checks de la PR #${pullRequest} sobre \`${shortSha(sha)}\``;
  let checks: readonly PullRequestCheck[] | null;
  try {
    checks = await tracker.checks(pullRequest, sha);
  } catch (error) {
    if (error instanceof JournalInvariantError || error instanceof BrakeError) throw error;
    return await moves.to(
      'needs-decision',
      `No pude leer los checks de la PR #${pullRequest} sobre \`${shortSha(sha)}\`: ${describeError(error)}\n\nNo fusiono. Cuando se puedan leer, ponle \`agent:review\` y los miro de nuevo.`,
    );
  }

  const states = byState(checks ?? []);
  if (states.failed.length) return fail(deps, moves, ticket, checksFailure(states.failed, pending));
  if (states.stopped.length) {
    return moves.to(
      'needs-decision',
      `${onSha} terminaron sin resultado, cancelados o a la espera de una aprobación, así que el agente no tiene nada que arreglar:\n${checkNames(states.stopped)}\n\nNo fusiono. Vuelve a lanzarlos y, cuando terminen, ponle \`agent:review\` para que los mire de nuevo.`,
    );
  }

  const waited = journal.elapsedSince(pending.at);
  if (checks?.length === 0 && waited < NO_CHECKS_GRACE_MINUTES * 60_000) return { ticket: null };
  if (checks === null || states.pending.length) {
    if (waited < CHECKS_TIMEOUT_MINUTES * 60_000) return { ticket: null };
    const since = `${CHECKS_TIMEOUT_MINUTES} minutos después de que empecé a esperarlos`;
    const what = checks
      ? `siguen sin terminar ${since}:\n${checkNames(states.pending)}`
      : `no constan ${since}: la PR aún no muestra ese commit como el suyo.`;
    return moves.to(
      'needs-decision',
      `${onSha} ${what}\n\nNo fusiono. Cuando terminen, vuelve a ponerle \`agent:review\` y los miro de nuevo.`,
    );
  }

  return pushToBase(deps, moves, ticket, pending);
};

/**
 * Every check of the pull request passed on `sha`: merge it by pushing it to
 * origin/<base> as a fast-forward. Already in the base, a tick died after its
 * push, and only the merge is left to record; behind it, the base advanced.
 */
const pushToBase = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  { pullRequest, sha }: ApprovedPullRequest,
): Promise<TickResult> => {
  const { config, repository } = deps;
  let standing: Standing;
  try {
    standing = await repository.standing(sha);
  } catch (error) {
    return cannotRead(moves, config.baseBranch, error);
  }
  if (standing.place === 'in-base') return merge(deps, moves, ticket, { pullRequest, sha });
  if (standing.place === 'behind') return leaveTheBase(deps, moves, ticket, { sha, standing });

  let refused: Standing | null;
  try {
    // Git refuses anything but a fast-forward, so the base moving on in the
    // seconds since the check is caught here.
    refused = (await repository.fastForwardBase(sha)) ? null : await repository.standing(sha);
  } catch (error) {
    return cannotMerge(moves, error);
  }
  if (!refused) return merge(deps, moves, ticket, { pullRequest, sha });
  // Refused while it still sits on top: no advance explains it, and nothing merged.
  if (refused.place === 'on-top') {
    return cannotMerge(
      moves,
      new Error(`git refused the push of ${sha} to the base it sits on top of`),
    );
  }
  return leaveTheBase(deps, moves, ticket, { sha, standing: refused });
};

/** The base could not be read: a person decides. The brake and a bug of the journal stop the tick. */
const cannotRead = (moves: TicketMoves, baseBranch: string, error: unknown) => {
  if (error instanceof JournalInvariantError || error instanceof BrakeError) throw error;
  return moves.to(
    'needs-decision',
    `No pude leer \`origin/${baseBranch}\` para ver si el commit del agente está encima: ${describeError(error)}`,
  );
};

/**
 * `sha` is no longer on top of the base. Behind it is a base advance. Already
 * in it, with no merge in the journal, the branch holds no commit of the
 * agent's own to merge, whether its change was in the base already or
 * someone merged it: a person decides.
 */
const leaveTheBase = (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  { sha, standing, verdict }: { sha: string; standing: Standing; verdict?: Verdict },
): Promise<TickResult> => {
  if (standing.place === 'behind') return rebase(deps, moves, ticket, { sha, standing, verdict });
  return moves.to(
    'needs-decision',
    `${opening(verdict)}La rama está en \`${shortSha(sha)}\`, que ya está en \`origin/${deps.config.baseBranch}\`: no tiene ningún commit propio del agente que fusionar, porque su cambio ya está en la base o alguien lo fusionó, y el diario no tiene esa fusión. ${verdict ? 'No lo fusiono.' : 'No lo reviso ni lo fusiono.'}`,
  );
};

/**
 * `sha` is on origin/<base>: record the merge, have the tracker confirm the
 * pull request shows as merged, and go on to the closing. A pull request the
 * tracker does not show as merged waits for a person; the journal already
 * holds the merge, so a person who hands the ticket back gets the closing.
 */
const merge = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  { pullRequest, sha, verdict }: { pullRequest: number; sha: string; verdict?: Verdict },
): Promise<TickResult> => {
  const { config, tracker, journal } = deps;
  const record = await journal.record(ticket.number, { type: 'merged', sha });
  try {
    await tracker.merge(pullRequest, sha);
  } catch (error) {
    return moves.to(
      'needs-decision',
      `${opening(verdict)}\`${shortSha(sha)}\` ya está en \`origin/${config.baseBranch}\`, pero la PR #${pullRequest} no consta como fusionada: ${describeError(error)}\n\nQuita la etiqueta para que cierre el ticket.`,
    );
  }
  return close(deps, moves, ticket, record);
};

/**
 * origin/<base> moved on from under `sha`, which now leaves it at `fork`.
 * When the agent had its chance to rebase onto this same base, `sha` off it
 * is a failure. Otherwise it is an advance, never a failure: record it and
 * resume the agent's session to rebase onto the new base, which the clone
 * already holds, and run its checks again. A brake before the record leaves
 * nothing to count, so the next tick asks for the rebase again.
 */
const rebase = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  { sha, standing, verdict }: { sha: string; standing: Standing; verdict?: Verdict },
): Promise<TickResult> => {
  const { config, journal } = deps;
  const { base, fork } = standing;
  const prefix = opening(verdict);
  const origin = `origin/${config.baseBranch}`;
  const howToRebase = `Rebase your branch onto ${base}, which your clone already holds as ${origin}, resolve any conflict, run the checks again and commit.`;
  const pending = (await journal.read(ticket.number))?.baseAdvance;
  if (pending?.to === base && pending.resumed) {
    return fail(deps, moves, ticket, {
      comment: `${prefix}El agente tenía que hacer el rebase sobre \`${shortSha(base)}\`, pero \`${shortSha(sha)}\` sigue fuera de \`${origin}\`.`,
      summary: `Your commit ${sha} still does not sit on top of ${origin} at ${base}. ${howToRebase}`,
      reasons: [`${sha} leaves ${origin} at ${fork}, not at ${base}.`],
    });
  }

  await deps.checkBrake?.();
  const record = await journal.record(ticket.number, {
    type: 'base-advanced',
    from: fork,
    to: base,
  });
  const advanced = `${prefix}\`${origin}\` avanzó de \`${shortSha(fork)}\` a \`${shortSha(base)}\`, así que \`${shortSha(sha)}\` ya no está encima. No es un fallo del agente.`;
  if (!resumable(record)) {
    return moves.to(
      'needs-decision',
      `${advanced}\n\nEl diario no tiene la sesión del agente, así que no puedo reanudarla para el rebase.`,
    );
  }
  return attempt(deps, {
    ticket,
    moves,
    queueReason: `${advanced}\n\nReanudo su sesión para que haga el rebase sobre \`${shortSha(base)}\` y vuelva a pasar los checks; después reviso el commit nuevo.`,
    kind: 'resume',
    record,
    reasons: {
      summary: `The base branch ${origin} moved on to ${base}, so your commit ${sha} no longer sits on top of it. ${howToRebase}`,
      reasons: [`${origin} is now at ${base}; your commit ${sha} leaves it at ${fork}.`],
    },
  });
};

/**
 * Walk the screens of `sha` when the project has a walk and the change holds
 * the ticket's walk file, read from the trusted clone (ADR 0008); nothing
 * otherwise, and release-reviewer decides as before. A walk that cannot
 * start is inconclusive, never a STOP of its own: the reviewer sees why. One
 * whose install failed reaches no reviewer: the review leaves it to a person.
 */
const walkScreens = async (
  deps: TickDeps,
  ticket: number,
  { sha, base, changed }: { sha: string; base: string; changed: readonly string[] },
): Promise<ScreenWalkResult | undefined> => {
  const { screenWalk } = deps.config;
  if (!screenWalk) return undefined;
  const file = walkFileOf(screenWalk, ticket);
  if (!changed.includes(file)) return undefined;
  const walkBlock = await walkBlockAt(deps, screenWalk, base);
  const result = await runWalk(deps, { ticket, sha, base, file });
  return walkBlock ? { ...result, walkBlock } : result;
};

const runWalk = async (
  deps: TickDeps,
  { ticket, sha, base, file }: { ticket: number; sha: string; base: string; file: string },
): Promise<ScreenWalkResult> => {
  try {
    const walk = await deps.repository.readFile(sha, file);
    return await deps.runner.screenWalk({ ticket, sha, base, file, walk });
  } catch (error) {
    if (error instanceof JournalInvariantError || error instanceof BrakeError) throw error;
    return {
      kind: 'inconclusive',
      file,
      base,
      reason: `the walk could not run: ${describeError(error)}`,
    };
  }
};

/**
 * How the repository's copy of the walk's block, read from the base as data,
 * stands against the host's (jhancarlosmj/conductor#41): nothing for a
 * repository without one. The walk itself never sees the copy, so it runs the
 * host's block whatever the copy says (ADR 0008).
 */
const walkBlockAt = async (
  deps: TickDeps,
  host: ScreenWalkConfig,
  base: string,
): Promise<WalkBlockMismatch | undefined> => {
  try {
    if (!(await deps.repository.hasFile(base, WALK_BLOCK_COPY))) return undefined;
    const text = await deps.repository.readFile(base, WALK_BLOCK_COPY);
    if (Buffer.byteLength(text) > WALK_BLOCK_MOST_BYTES) {
      return {
        kind: 'invalid',
        problem: `the copy is larger than ${WALK_BLOCK_MOST_BYTES / 1024} KiB, so the Conductor did not compare it`,
      };
    }
    return compareWalkBlock(host, text);
  } catch (error) {
    if (error instanceof JournalInvariantError || error instanceof BrakeError) throw error;
    return { kind: 'invalid', problem: `the Conductor could not read it: ${describeError(error)}` };
  }
};

/** The most of the copy the Conductor reads; a larger one is reported, not compared. */
const WALK_BLOCK_MOST_BYTES = 64 * 1024;
/** The most of the copy's difference a comment quotes, so it stays well within GitHub's limit. */
const WALK_BLOCK_NOTE_MOST_CHARS = 4000;

/**
 * What the person who decides a ticket after its walk reads of the
 * repository's copy of the walk's block (jhancarlosmj/conductor#41). What
 * comes from the copy (its words, and a parse error that quotes it) goes in
 * a code block whose fence is longer than any run of backticks in it, so it
 * cannot close the block, mention anyone or add markup to the Conductor's
 * comment; and it is cut, so a large copy cannot push the comment past
 * GitHub's limit.
 */
const walkBlockNote = (mismatch: WalkBlockMismatch, base: string): string => {
  const copy = `El bloque del recorrido de pantallas que guarda el repositorio (\`${WALK_BLOCK_COPY}\` en la base \`${shortSha(base)}\`)`;
  const ran = 'El Conductor solo ejecuta el bloque del host (ADR 0008).';
  const quoted = (text: string) =>
    codeBlock(
      text.length > WALK_BLOCK_NOTE_MOST_CHARS
        ? `${text.slice(0, WALK_BLOCK_NOTE_MOST_CHARS)}\n… (cortado)`
        : text,
    );
  if (mismatch.kind === 'invalid') {
    return `${copy} no es válido: el Conductor lo rechaza como lo rechazaría en su configuración. ${ran}\n\n${quoted(mismatch.problem)}`;
  }
  const lines = mismatch.differences.map(({ key, host, repository, onlyHost, onlyRepository }) => {
    const verb = key === 'file' || key === 'timeoutMinutes' ? 'usa' : 'ejecuta';
    const words = (list: readonly string[]) => list.map((word) => JSON.stringify(word)).join(', ');
    return [
      `${key}: ${host === undefined ? 'el host no la tiene' : `el host ${verb} ${JSON.stringify(host)}`}; ${repository === undefined ? 'el repositorio no la tiene' : `el repositorio tiene ${JSON.stringify(repository)}`}.`,
      ...(onlyHost.length ? [`Solo en el del host: ${words(onlyHost)}.`] : []),
      ...(onlyRepository.length ? [`Solo en el del repositorio: ${words(onlyRepository)}.`] : []),
    ].join(' ');
  });
  return `${copy} no coincide con el del host, que es el único que ejecuta el Conductor (ADR 0008):\n\n${quoted(lines.join('\n'))}`;
};

/**
 * What the comment of a walk with no evidence, or whose stop failed, says the
 * stack said (jhancarlosmj/conductor#46), so whoever reads the ticket sees
 * why without asking: the end of its log and the output of its stop, each
 * already cut and redacted by the walker, in a code block nothing in it can
 * close, and the folder that keeps them with the output of start.
 */
export const stackOutputComment = (sha: string, stack: StackOutput): string => {
  const stop = stack.stopExitCode === undefined ? 'no terminó' : `salió con ${stack.stopExitCode}`;
  return [
    `Lo que dijo la pila en el recorrido de pantallas de \`${shortSha(sha)}\`, sin lo que puede llevar secretos. La copia, con la salida de \`start\`, está en \`${hideHome(stack.folder)}\` en el host.`,
    stack.log
      ? `El final de su \`stack.log\`:\n\n${codeBlock(hideHome(stack.log))}`
      : 'Su `stack.log` estaba vacío o no era un fichero normal.',
    stack.stop
      ? `La salida de \`stop\`, que ${stop}:\n\n${codeBlock(hideHome(stack.stop))}`
      : `\`stop\` ${stop}, sin salida.`,
  ].join('\n\n');
};

/** What one path reviewer gave: its report, or output outside the schema. */
type PathReview =
  | { readonly valid: true; readonly report: PathReport }
  | { readonly valid: false; readonly reviewer: string; readonly problem: string };

const reviewerOf = (review: PathReview): string =>
  review.valid ? review.report.reviewer : review.reviewer;

/** The defects a review counts as, for the agent: output outside the schema is one. */
const defectsOf = (review: PathReview): readonly string[] =>
  review.valid ? review.report.defects : [`the report did not match its schema: ${review.problem}`];

/** The defects of one path reviewer, for the ticket's comment. */
const describeDefects = (review: PathReview): string =>
  review.valid
    ? `**\`${review.report.reviewer}\`**\n${bullets(review.report.defects)}`
    : `**\`${review.reviewer}\`**, con una salida fuera de su esquema:\n${bullets([review.problem])}`;

/** The path reviews of a commit, or the move a reviewer that could not run led to. */
type PathReviewRun =
  | { readonly kind: 'reviewed'; readonly reviews: readonly PathReview[] }
  | { readonly kind: 'moved'; readonly result: TickResult };

/**
 * Run each path reviewer in turn on `sha`, with its prompt read from
 * `base`, and journal its report. All of them run, whatever the others find;
 * one that does not finish leaves the ticket to a person. Reports are never
 * reused from an earlier tick: the policy on origin/<base> may have changed.
 */
const runPathReviewers = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  { sha, base, reviewers }: { sha: string; base: string; reviewers: readonly PathReviewer[] },
): Promise<PathReviewRun> => {
  const { config, runner, repository, journal } = deps;
  const number = ticket.number;

  // Every prompt first, so a broken policy spends no reviewer's time.
  const reviewersWithPrompts: { reviewer: PathReviewer; instructions: string }[] = [];
  for (const reviewer of reviewers) {
    try {
      const instructions = await repository.readFile(base, reviewer.prompt);
      reviewersWithPrompts.push({ reviewer, instructions });
    } catch (error) {
      const result = await moves.to(
        'needs-decision',
        `No pude leer el prompt del revisor \`${reviewer.name}\` en \`origin/${config.baseBranch}\`: ${describeError(error)}`,
      );
      return { kind: 'moved', result };
    }
  }

  const reviews: PathReview[] = [];
  for (const { reviewer, instructions } of reviewersWithPrompts) {
    const subject = { ticket: number, sha, reviewer: reviewer.name };
    let raw: unknown;
    try {
      raw = await runner.review({
        ticket: number,
        sha,
        name: reviewer.name,
        prompt: buildPathReviewPrompt(
          instructions,
          reviewer.name,
          ticket,
          config,
          { sha, baseSha: base },
          reviewLimits(reviewer.settings),
        ),
        reviewer: reviewer.settings,
        output: { tag: REVIEW_TAG, schema: pathReportSchema(subject) },
      });
    } catch (error) {
      if (error instanceof BrakeError) throw error;
      const result = await moves.to(
        'needs-decision',
        runFailure(`El revisor \`${reviewer.name}\``, error),
      );
      return { kind: 'moved', result };
    }

    const check = checkPathReport(raw, subject);
    await journal.record(number, {
      type: 'path-review',
      sha,
      reviewer: reviewer.name,
      valid: check.valid,
      defects: check.valid ? check.value.defects : [check.problem],
    });
    reviews.push(
      check.valid
        ? { valid: true, report: check.value }
        : { valid: false, reviewer: reviewer.name, problem: check.problem },
    );
  }
  return { kind: 'reviewed', reviews };
};

/**
 * Record a failure. Under the limit, resume the agent's own session with the
 * reasons and take the ticket back to review; at the limit, stop there.
 */
const fail = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  failure: Failure,
): Promise<TickResult> => {
  // A failure the brake keeps from acting on is not one: the next tick sees it again.
  await deps.checkBrake?.();
  const record = await deps.journal.record(ticket.number, {
    type: 'failure',
    summary: failure.summary,
    reasons: failure.reasons,
  });
  const { failures } = record;

  if (failures >= MAX_FAILURES) {
    return moves.to(
      'needs-decision',
      `${failure.comment}\n\nEs el fallo ${failures} de ${MAX_FAILURES} seguidos: paro aquí.`,
    );
  }

  if (!resumable(record)) {
    return moves.to(
      'needs-decision',
      `${failure.comment}\n\nEl diario no tiene la sesión del agente, así que no puedo reanudarla.`,
    );
  }
  return attempt(deps, {
    ticket,
    moves,
    queueReason: `${failure.comment}\n\nFallo ${failures} de ${MAX_FAILURES}: reanudo la sesión del agente con las razones.`,
    kind: 'resume',
    record,
    reasons: failure,
  });
};
