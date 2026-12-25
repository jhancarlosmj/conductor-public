// Who the Conductor's comments mention (ADR 0019, jhancarlosmj/conductor#64):
// the notified person, first thing, in the comment of a move to
// `needs-decision` and in a proposal, and nobody in any other. Each suite that
// drives a tick checks it on every comment its tests left, so each path that
// moves a ticket is held to it.
import { expect } from 'vitest';
import type { MemoryTracker } from '../src/trackers/memory.ts';
import { testApp } from './project-config.ts';

const { notify } = testApp();

/** What opens a comment that calls for the notified person of a test project. */
export const CALL = `@${notify}\n\n`;

/**
 * The logins `text` mentions where GitHub reads a mention: outside code blocks,
 * code spans and URLs, and with no word before the @, as an email address has.
 */
export const mentionsIn = (text: string): string[] => {
  const prose = text
    .replaceAll(/^(`{3,}|~{3,})[^\n`]*\n[\s\S]*?\n\1$/gmu, '')
    .replaceAll(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/gu, '')
    .replaceAll(/https?:\/\/[^\s<>()]*/gu, '');
  return [...prose.matchAll(/(?<![a-z\d]_*)@([a-z\d][\w-]*)/giu)].map(([, login]) => login ?? '');
};

/** Check who every comment the Conductor left on `tracker` mentions. */
export const expectMentionsOnlyWhenNeeded = (tracker: MemoryTracker): void => {
  const calls = new Set(
    tracker.moves.filter(({ to }) => to === 'needs-decision').map(({ message }) => message),
  );
  for (const { number, comments } of tracker.issues.values()) {
    for (const { author, body } of comments) {
      if (author !== 'conductor') continue;
      const proposal = body.includes('Propuesta de triaje: ');
      const needed = calls.has(body) || proposal;
      if (needed)
        expect(body.startsWith(CALL), `#${number} calls for a person: ${body}`).toBe(true);
      expect(mentionsIn(body), `#${number}: ${body}`).toEqual(needed ? [notify] : []);
    }
  }
};
