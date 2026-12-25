// The wiki clone as the runs of several tickets share it: its commit
// and push hold the wiki's lock.
import { describe, expect, it } from 'vitest';
import { MemoryLocks, WIKI_LOCK, type Locks } from './lock.ts';
import { sharedWiki } from './shared-clone.ts';
import * as sharedClone from './shared-clone.ts';

describe('sharedWiki', () => {
  it("holds the wiki's lock for each patch it applies", async () => {
    const inner = new MemoryLocks();
    let held = false;
    const locks: Locks = {
      take: (name) => inner.take(name),
      hold: (name, use) =>
        inner.hold(name, async () => {
          held = name === WIKI_LOCK;
          try {
            return await use();
          } finally {
            held = false;
          }
        }),
    };
    const calls: string[] = [];
    const wiki = sharedWiki(
      {
        apply: async (patch) => {
          calls.push(`${patch}${held ? ' locked' : ''}`);
          return 'sha';
        },
      },
      locks,
    );

    expect(await wiki.apply('p', 'm')).toBe('sha');
    expect(calls).toEqual(['p locked']);
  });

  it('serializes no repository any more: the trusted clone keeps its own lock (jhancarlosmj/conductor#14)', () => {
    expect(Object.keys(sharedClone)).not.toContain('sharedRepository');
  });
});
