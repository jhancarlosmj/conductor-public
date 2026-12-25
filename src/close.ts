// The closing and cleanup. With the pull request merged, the Conductor
// applies the agent's wiki patch, or takes its reason why the wiki needs
// nothing; closes the ticket with each acceptance criterion ticked and its
// proof in the closing comment; removes the ticket's clone, its ref in the trusted clone,
// its walks and its branch on origin; and moves it to agent:done, taking off the ready label in
// the same write, since a closed ticket is no longer ready. Its moves are the
// only ones a closed ticket allows, its own closing's. The journal stays,
// for a later audit. A step that fails leaves the ticket in needs-decision, and a
// wiki patch that does not apply leaves it open. So do acceptance criteria
// that changed since the attempt, since proofs pair with criteria by position.
// Each step is safe to run again, so a tick takes up a closing that did not end
// (tick.ts) from wherever the last one stopped; the journal records its end.
import { attributionIn } from './attribution.ts';
import { BrakeError } from './brake.ts';
import {
  acceptanceCriteria,
  answeredRequest,
  checkReport,
  tickCriteria,
} from './closing-report.ts';
import type { TickDeps } from './deps.ts';
import type { TicketRecord } from './journal.ts';
import { describeError, shortSha, type TicketMoves, type TickResult } from './moves.ts';
import type { Ticket } from './ticket.ts';

/** Close a ticket whose pull request is merged; `record.mergedSha` is set. */
export const close = async (
  deps: TickDeps,
  reviewMoves: TicketMoves,
  ticket: Ticket,
  record: TicketRecord,
): Promise<TickResult> => {
  const { config, tracker, repository, journal, wiki } = deps;
  // The closing moves the ticket it closed, and only the closing does (jhancarlosmj/conductor#30).
  const moves = reviewMoves.forClosing();
  const merged = `Fusionado en \`${config.baseBranch}\` con la PR #${record.pullRequest}, sobre \`${shortSha(record.mergedSha ?? '')}\``;
  const stuck = (why: string) => moves.to('needs-decision', `${merged}, pero ${why}`);
  // A person who moved the ticket during the merge decides what follows it.
  await moves.confirm();

  // Checked before the verdict too; a tick that died after the merge comes back here.
  const request = answeredRequest(record.closingRequest, ticket.body, config.wiki);
  if (!request) {
    return stuck(
      'los criterios de aceptación cambiaron desde que el agente empezó: cada prueba va con un criterio por su posición, así que no cierro el ticket.',
    );
  }
  const check = checkReport(record.report, request);
  if (!check.valid) {
    return stuck(
      `el informe de cierre del agente no vale (${check.problem}): no cierro el ticket.`,
    );
  }
  const { report } = check;

  let current = record;
  let wikiLine: string | null = null;
  if (report.wiki && 'patch' in report.wiki) {
    if (!config.wiki || !wiki) return stuck('el proyecto no tiene wiki: no cierro el ticket.');
    const message = `docs(${config.wiki.commitScope}): ${report.wiki.subject} (#${ticket.number})`;
    if (!current.wikiCommit) {
      const credited = attributionIn({ sha: '', author: '', committer: '', message });
      if (credited) {
        return stuck(`el commit de la wiki tendría atribución (${credited}): no cierro el ticket.`);
      }
      let sha: string;
      try {
        sha = await wiki.apply(report.wiki.patch, message);
      } catch (error) {
        if (error instanceof BrakeError) throw error;
        return stuck(
          `el parche de la wiki no aplica, así que no cierro el ticket: ${describeError(error)}\n\nLa PR ya está fusionada: aplica el parche a mano y cierra el ticket, sin relanzarlo.`,
        );
      }
      current = await journal.record(ticket.number, { type: 'wiki-commit', sha });
    }
    wikiLine = `Wiki: commit \`${shortSha(current.wikiCommit ?? '')}\` en \`${config.wiki.branch}\`, «${message}».`;
  } else if (report.wiki) {
    wikiLine = `Wiki: sin cambios, porque ${report.wiki.unchanged}`;
  }

  // The proofs and the wiki line go in whichever comment ends the closing.
  const criteria = acceptanceCriteria(ticket.body).map(
    (criterion, index) => `- [x] ${criterion} Prueba: ${report.proofs[index] ?? ''}`,
  );
  const closing = [
    ...(criteria.length ? [`Criterios de aceptación:\n${criteria.join('\n')}`] : []),
    ...(wikiLine ? [wikiLine] : []),
  ];

  if (!current.closedAt) {
    try {
      await tracker.close(ticket.number, tickCriteria(ticket.body));
    } catch (error) {
      if (error instanceof BrakeError) throw error;
      return stuck(`no pude cerrar el ticket: ${describeError(error)}`);
    }
    await journal.record(ticket.number, { type: 'closed' });
  }
  try {
    await repository.removeTicket(ticket.number, current.branch);
  } catch (error) {
    if (error instanceof BrakeError) throw error;
    return stuck(
      [
        `ticket cerrado; no pude limpiar su rama ni su clon: ${describeError(error)}`,
        ...closing,
      ].join('\n\n'),
    );
  }

  // The ready label goes with the move, so a tick that dies before it leaves
  // both for the next closing, and none that dies after it leaves one behind.
  const done = await moves.to(
    'agent:done',
    [`${merged}. Ticket cerrado; su rama y su clon, borrados.`, ...closing].join('\n\n'),
    [config.readyLabel],
  );
  await journal.record(ticket.number, { type: 'done' });
  return done;
};
