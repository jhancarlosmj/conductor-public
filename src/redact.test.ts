import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { REDACTED, redact } from './redact.ts';

describe('redact', () => {
  it("replaces each value it is given, such as a run service's URL", () => {
    const url = 'postgres://walk:s3cret@127.0.0.1:55432/walk';
    expect(redact(`connecting to ${url} now`, [url])).toBe(`connecting to ${REDACTED} now`);
  });

  it("writes the host's home as ~", () => {
    expect(redact(`open ${homedir()}/x/stack.log`)).toBe('open ~/x/stack.log');
  });

  it('replaces every line that carries a mail, as the stack writes its codes there', () => {
    expect(redact('up on 4200\n[mail] socio@example.com  123456\nready')).toBe(
      `up on 4200\n[mail] ${REDACTED}\nready`,
    );
  });

  it('replaces the user and password of an address, and keeps the host', () => {
    expect(redact('GET https://bob:hunter2@example.com/a failed')).toBe(
      `GET https://${REDACTED}@example.com/a failed`,
    );
  });

  it.each([
    ['TOKEN=abc123', `TOKEN=${REDACTED}`],
    ['password: hunter2', `password: ${REDACTED}`],
    ['{"apiKey": "k-123"}', `{"apiKey": "${REDACTED}"}`],
    ['/login?token=987654&next=/home', `/login?token=${REDACTED}&next=/home`],
    ['SESSION_SECRET=x y', `SESSION_SECRET=${REDACTED} y`],
    ['Authorization: Bearer eyJh.eyJz.sig', `Authorization: ${REDACTED}`],
    ['cookie=sid=1', `cookie=${REDACTED}`],
  ])('replaces the value of a key that may hold a secret: %s', (text, redacted) => {
    expect(redact(text)).toBe(redacted);
  });

  it('replaces a bearer token and a token with a known shape anywhere', () => {
    expect(redact('sent Bearer abc.def-ghi')).toBe(`sent Bearer ${REDACTED}`);
    expect(redact(`a ghp_${'a'.repeat(36)} b`)).toBe(`a ${REDACTED} b`);
    expect(redact('jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl end')).toBe(`jwt ${REDACTED} end`);
  });

  it('leaves the cause in what Node, a schema or a shell says (review of #46)', () => {
    const text = [
      "Error: listen EADDRINUSE { code: 'EADDRINUSE', errno: -48, syscall: 'listen' }",
      'primaryKey: id',
      'exit code: 1',
      'session: started',
      'tokenizer: ready',
    ].join('\n');
    expect(redact(text)).toBe(text);
  });

  it.each([
    ['GITHUB_TOKEN=abc', `GITHUB_TOKEN=${REDACTED}`],
    ['accessToken: abc', `accessToken: ${REDACTED}`],
    ['Authorization: token ghx', `Authorization: ${REDACTED}`],
    ['password="two words" next', `password="${REDACTED}" next`],
    ["{'secret': 'a b'}", `{'secret': '${REDACTED}'}`],
  ])('replaces a secret-looking key whole: %s', (text, redacted) => {
    expect(redact(text)).toBe(redacted);
  });

  it.each([
    ['a GitHub fine-grained token', `github_pat_${'A1'.repeat(20)}`],
    ['an npm token', `npm_${'a1B2'.repeat(9)}`],
    ['an AWS access key', 'AKIAIOSFODNN7EXAMPLE'],
  ])('replaces %s anywhere', (_, token) => {
    expect(redact(`got ${token} here`)).toBe(`got ${REDACTED} here`);
  });

  it('replaces the user and password of an address whose password holds an @', () => {
    expect(redact('GET https://u:p@ss@host.test/x')).toBe(`GET https://${REDACTED}@host.test/x`);
  });

  it('replaces a private key block over several lines, and one the cut left open', () => {
    const block = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAB\n-----END RSA PRIVATE KEY-----';
    expect(redact(`before\n${block}\nafter`)).toBe(`before\n${REDACTED}\nafter`);
    expect(redact('before\n-----BEGIN PRIVATE KEY-----\nMIIEow')).toBe(`before\n${REDACTED}`);
    expect(redact('MIIEow\n-----END PRIVATE KEY-----\nafter')).toBe(`${REDACTED}\nafter`);
  });

  it('leaves what holds no secret as it is', () => {
    const text =
      'the stack exited with code 1\nlistening on http://127.0.0.1:4200/\nError: EADDRINUSE';
    expect(redact(text)).toBe(text);
  });
});
