// Loaded with --import into the processes of init's tests and the doctor
// they run (#62): every call to GitHub's API goes to the stand-in that
// FAKE_GITHUB_API names, so no test reaches GitHub. The Conductor itself
// reads no variable for its API: this file, which only the tests load, is
// the one way to point it elsewhere.
const GITHUB_API = 'https://api.github.com';
const target = process.env['FAKE_GITHUB_API'];

if (target) {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return real(
      url.startsWith(`${GITHUB_API}/`) ? `${target}${url.slice(GITHUB_API.length)}` : input,
      init,
    );
  };
}
