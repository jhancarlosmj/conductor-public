# The Conductor merges by pushing the reviewed sha to the base as a fast-forward

The Conductor merges a ticket by pushing the reviewed sha to `origin/<base>` as a fast-forward, and the tracker only confirms afterwards that the pull request shows as merged. We chose this over GitHub's rebase-merge (`gh pr merge --rebase --match-head-commit`) because that merge always rewrites the commits onto whatever the base holds at that moment. If the base advanced in the seconds between the Conductor's last check and the merge, GitHub would merge a combination that no agent ran checks on and no reviewer saw. Git refuses a push that is not a fast-forward, so the check and the merge become one step that cannot be overtaken, and the base then holds exactly the sha that got the GO. A protected branch or a ruleset that requires the update to come through a pull request would block the push, but the first project's repository was private on a plan without rulesets, and its base, `develop`, had no protection.

## Consequences

- `Repository` gains the fast-forward push; `Tracker.merge` becomes a check that the pull request shows as merged, so the tracker still has its seven operations and a merge GitHub did not register is noticed rather than assumed.
- The pull request stays the record of the change on GitHub, but GitHub no longer merges it: its rebase-merge setting and its automatic branch deletion play no part, and the closing removes the branch on origin itself, as it already does.
- A project whose base branch requires pull requests cannot use the Conductor as it stands; it would need another way to merge without a window.
