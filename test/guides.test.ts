// The README, which npm and the public repository show (ADR 0023), and the
// guides of docs/ it links: the README stays short, every guide is one link
// away from it, and every relative link leads to a versioned file the public
// repository gets too, and to a heading that file has. npm resolves those
// links against `repository`, so a path that works in a checkout works there.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PANEL_COMMANDS } from '../src/panel-command-names.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

const read = (path: string): Promise<string> => readFile(join(ROOT, path), 'utf8');

const versioned = async (): Promise<string[]> =>
  (await exec('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 })).stdout
    .split('\0')
    .filter(Boolean);

/** What public-release.ts leaves out, read as text: the script runs when it is imported. */
const excluded = async (): Promise<string[]> => {
  const list = /EXCLUDED = \[([^\]]*)\]/.exec(await read('scripts/public-release.ts'))?.[1] ?? '';
  return [...list.matchAll(/'([^']+)'/g)].map(([, path = '']) => path);
};

/** `text` without its code blocks, whose `#` and `[` are no heading and no link. */
const prose = (text: string): string => text.replace(/^ *```[\s\S]*?^ *```$/gm, '');

/** The anchors GitHub gives the headings of `text`. */
const anchors = (text: string): string[] =>
  [...prose(text).matchAll(/^#+ (.+)$/gm)].map(([, heading = '']) =>
    heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, '')
      .replaceAll(' ', '-'),
  );

const links = (text: string): string[] =>
  [...prose(text).matchAll(/\]\(([^)\s]+)\)/g)]
    .map(([, target = '']) => target)
    .filter((target) => !/^[a-z]+:/.test(target));

/** The guides: what docs/ holds outside its folders. */
const guides = (files: readonly string[]): string[] =>
  files.filter((path) => /^docs\/[^/]+\.md$/.test(path));

describe('the README and the guides of docs/', () => {
  it('the README has 150 lines at most and links every guide', async () => {
    const readme = await read('README.md');
    const linked = links(readme).map((target) => target.split('#')[0]);

    expect(readme.trimEnd().split('\n').length).toBeLessThanOrEqual(150);
    expect(guides(await versioned())).not.toEqual([]);
    for (const guide of guides(await versioned())) expect(linked).toContain(guide);
  });

  it('the README names every command of `conductor`', async () => {
    const readme = await read('README.md');
    for (const command of ['init', 'doctor', 'tick', ...PANEL_COMMANDS, 'panel', 'panel install']) {
      expect(readme).toContain(`\`conductor ${command}`);
    }
  });

  it('every relative link leads to a file the public repository has, and to a heading of it', async () => {
    const files = await versioned();
    const left = await excluded();
    expect(left).toContain('docs/agents');
    const broken: string[] = [];
    for (const from of ['README.md', ...guides(files)]) {
      for (const target of links(await read(from))) {
        const [path = '', anchor] = target.split('#');
        const to = path === '' ? from : normalize(join(dirname(from), path));
        const published =
          files.some((file) => file === to || file.startsWith(`${to}/`)) &&
          !left.some((out) => to === out || to.startsWith(`${out}/`));
        if (
          !published ||
          (anchor !== undefined && to.endsWith('.md') && !anchors(await read(to)).includes(anchor))
        ) {
          broken.push(`${from}: ${target}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
