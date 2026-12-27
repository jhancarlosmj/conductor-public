// Which login git lacked, from what git says when it fails (jhancarlosmj/conductor#77):
// the messages are git's own, as it gave them with no terminal.
import { describe, expect, it } from 'vitest';
import { missingLogin } from './github-host-keys.ts';

const SSH = 'git@github.com:owner/demo.git';
const HTTPS = 'https://github.com/owner/demo.git';

describe('missingLogin (#77)', () => {
  it.each([
    [SSH, 'git@github.com: Permission denied (publickey).', 'ssh-key'],
    [
      HTTPS,
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      'https-login',
    ],
    [
      HTTPS,
      "fatal: could not read Username for 'https://github.com': Device not configured",
      'https-login',
    ],
    [HTTPS, `fatal: Authentication failed for '${HTTPS}/'`, 'https-login'],
    [HTTPS, 'remote: Invalid username or token.', 'https-login'],
    [SSH, 'ssh: Could not resolve hostname github.com', undefined],
    [HTTPS, 'fatal: unable to access: Could not resolve host: github.com', undefined],
  ])('on %s, «%s» is %s', (url, said, missing) => {
    expect(missingLogin(url, new Error(`git clone failed: ${said}`))).toBe(missing);
  });
});
