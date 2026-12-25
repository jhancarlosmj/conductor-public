// The project's Claude token, which a run whose role gets it finds in its
// clone's .sandcastle/.env (site-roles.ts). The run site refuses to start
// such a run when the project's clone holds none.
import { readFile } from 'node:fs/promises';
import { tokenFile } from './host-files.ts';

export const TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN';

/** Refuse to start unless the clone's .sandcastle/.env holds a Claude token. */
export const assertAgentToken = async (clonePath: string): Promise<void> => {
  const path = tokenFile(clonePath);
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch {
    throw new Error(`${path} is missing: run \`claude setup-token\` and write ${TOKEN_KEY} there`);
  }
  if (!tokenIn(content)) throw new Error(`${path} has no ${TOKEN_KEY}`);
};

/** The token a .sandcastle/.env holds, if any, without its quotes. */
export const tokenIn = (content: string): string | undefined => {
  const line = content
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith(`${TOKEN_KEY}=`));
  return line?.slice(TOKEN_KEY.length + 1).replace(/^["']|["']$/g, '') || undefined;
};
