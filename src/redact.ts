// What the Conductor takes out of a text a sandbox wrote before it keeps or
// quotes it (jhancarlosmj/conductor#46): the stack's log and the output of its
// start and stop commands, which a comment on the tracker shows to everyone.
// A rule of its own, new with #46: before it the Conductor only wrote the
// host's home as `~`. It errs on the side of taking out too much, but leaves
// the words that say why a stack fell over, such as Node's `code: 'EADDRINUSE'`.
import { hideHome } from './moves.ts';

/** What stands in for each part taken out. */
export const REDACTED = '[redacted]';

/** The words that make a key's value a secret, as the last word of its name. */
const SECRET_WORDS = [
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'apikey',
  'api_key',
  'api-key',
  'access_key',
  'private_key',
  'secret_key',
  'credential',
  'credentials',
  'cookie',
  'authorization',
];

/** `word` as written in lower case, capitalised for a camelCase name, or upper case. */
const spellings = (word: string): string[] => {
  const camel = word.replace(/[_-](\w)/g, (_, c: string) => c.toUpperCase());
  return [word, camel, camel[0]?.toUpperCase() + camel.slice(1), word.toUpperCase()];
};

/**
 * A key's name whose last word is a secret word: the whole name
 * (`password`), or its last part after `_`, `-` or `.` (`GITHUB_TOKEN`), or
 * after a lower-case run in camelCase (`accessToken`). A name such as
 * `primaryKey`, `code` or `tokenizer` is none.
 */
const SECRET_NAME = `\\b(?:[A-Za-z0-9]+[_.-])*(?:[a-z0-9]+(?=[A-Z]))?(?:${[...new Set(SECRET_WORDS.flatMap(spellings))].sort((a, b) => b.length - a.length).join('|')})s?\\b`;

/** A secret key's value in quotes, which may hold spaces, up to its closing quote. */
const QUOTED_VALUE = new RegExp(
  `(${SECRET_NAME})(["']?\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\3).)*)\\3`,
  'g',
);

/** A secret key's value without quotes, with the scheme of an Authorization header. */
const PLAIN_VALUE = new RegExp(
  `(${SECRET_NAME})(["']?\\s*[:=]\\s*)((?:(?:Bearer|Basic|token)\\s+)?[^\\s"'&,;]+)`,
  'g',
);

/** The user and password of an address, up to the last `@` before its host. */
const URL_USER = /\b([a-z][\w+.-]*:\/\/)[^\s/]*@/gi;

/** A token in the Authorization header's form, wherever it stands. */
const BEARER = /\b(Bearer|Basic)\s+[\w.~+/=-]+/g;

/**
 * Tokens with a shape of their own: GitHub's classic and fine-grained ones,
 * npm's, OpenAI-style and Slack keys, an AWS access key, and a JSON web token.
 */
const SHAPED =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|npm_[A-Za-z0-9]{20,}|sk-[\w-]{20,}|xox[abprs]-[\w-]{10,}|A[KS]IA[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;

/**
 * A private key block, whole, or cut by the end of the text at either side:
 * the tail of a log may begin in the middle of one.
 */
const KEY_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const KEY_BLOCK_END = /^(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z ]*PRIVATE KEY-----/;

/** A line about a mail the stack sent, where it writes the codes a walk signs in with. */
const MAIL_LINE = /^.*\[mail\].*$/gim;

/**
 * `text` with each part that may hold a secret replaced by REDACTED: each
 * value of `known`, such as the URLs of the run's services, private key
 * blocks, every line that carries `[mail]`, the user and password of an
 * address, the value of a key whose name ends in a secret word, and tokens
 * with a known shape. The host's home is `~`, as in every comment.
 */
export const redact = (text: string, known: readonly string[] = []): string => {
  let out = text;
  // The longest first, so a value that holds another goes out whole.
  for (const value of [...known].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length))
    out = out.replaceAll(value, REDACTED);
  return hideHome(out)
    .replace(KEY_BLOCK_END, REDACTED)
    .replace(KEY_BLOCK, REDACTED)
    .replace(MAIL_LINE, `[mail] ${REDACTED}`)
    .replace(URL_USER, `$1${REDACTED}@`)
    .replace(QUOTED_VALUE, `$1$2$3${REDACTED}$3`)
    .replace(PLAIN_VALUE, `$1$2${REDACTED}`)
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(SHAPED, REDACTED);
};
