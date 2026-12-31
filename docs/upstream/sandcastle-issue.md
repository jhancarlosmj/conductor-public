# Issue for mattpocock/sandcastle

The text below is about the two parts of the Conductor's local patch that Sandcastle 0.20.0 still needed (ADR 0007). What was sent, and what came of it:

- **Part 1**, the removals that stop at a pinned file, as https://github.com/mattpocock/sandcastle/issues/1952. Still open, with no answer, and 0.21.0 changes nothing here.
- **Part 2**, the read of `.sandcastle/.env`, lets a sandbox read files of the host. https://github.com/mattpocock/sandcastle/issues/1953 asked the maintainers for a private channel, with no details. Once they turned private reporting on, the details went out as the advisory GHSA-6jfc-x2rw-r8gx (https://github.com/mattpocock/sandcastle/security/advisories/GHSA-6jfc-x2rw-r8gx). This file was already public by then, in the public repository's first release, and the advisory says so. Sandcastle 0.21.0, of 28 December 2026, answers part of it: it reads the file only as a plain one, a `head` sandbox can no longer write it, and `DEVELOPER_DIR` in it no longer widens what `seatbelt()` lets a sandbox read. It still takes every key, still gives an empty one the host's own value, and sets no size limit, so the patch keeps those three.

---

## Title

0.20.0: removals stop at a pinned file, and resolveEnv trusts a `.sandcastle/.env` the sandbox can write

## Body

Thanks for the fix to #1915 in 0.20.0. With `seatbelt()`, our probes that swap the private home and tmp, and a removed worktree's folders, for links while Sandcastle removes them now leave the target intact. Two related gaps remain, both reachable by a process the agent leaves running (double fork and `setsid`), which keeps the sandbox's write rights by path until the run's paths move.

### 1. A removal stops at a file or folder the agent pinned

Before the folder moves out of reach, such a process can, inside the sandbox's home or tmp, or inside a worktree:

- flag a file immutable (`chflags uchg`) or a folder append-only (`chflags uappnd`);
- add an access-list entry that denies delete (`chmod +a 'everyone deny delete'`);
- close a folder to its owner (`chmod 000`).

`seatbelt()` allows all three on its writable paths. `removePrivateDirs`, the shutdown hook and `deleteMoved` then fail partway (errors ignored or warned), and the `sandcastle-closing-*` folder stays in the host's temp dir, or `.closing-<uuid>` stays in `.sandcastle/worktrees`. Nothing of the host is emptied, but one folder is left behind for each such run, and only a person can remove it. A run with `seatbelt()` whose agent ran `chflags uchg` on one file in `$HOME` was enough.

Once the folder is out of reach, walking it once before the removal fixes it: for each folder before reading it, and for each file, clear the flags (`lchflags(0)`), the extended ACL, and for folders set mode `0700`, never following a link. Separate passes of `chflags -R` and `chmod -R` are not enough, since each stops at a folder only another pass opens. On Linux, GNU `chmod -R u+rwx` (which changes a folder before reading it and does not follow links) covers `chmod 000`.

### 2. `resolveEnv` reads a file the sandbox can write, follows links in it, and takes any key

`resolveEnv` reads `<repo>/.sandcastle/.env` on the host before each run. With `branchStrategy: { type: "head" }` the sandbox's writable mount is the repository itself, so the agent (or a process it left behind) can write that file for the next run. As of 0.20.0:

- `parseEnvFile` follows a symbolic link at `.env` or at `.sandcastle`, and a hard link, so the next sandbox's environment can hold the contents of any file the host user can read.
- A key with an empty value takes the host's own value (`value = fileValue || process.env[key]`), so `SSH_AUTH_SOCK=` hands the next sandbox the host's ssh-agent socket path, and `FOO=` any host variable.
- Every key is taken. `DEVELOPER_DIR` in the merged env is read by `seatbelt()`'s `developerDirReadRoot` and added to the profile's readable roots, so `DEVELOPER_DIR=/Users/<user>` lets the next sandbox read the user's home.

What we patch locally: read the file only with `O_NOFOLLOW | O_NONBLOCK`, require a regular file with `nlink === 1` and a size limit, check that `.sandcastle` is a plain folder with the same inode before and after the open, and that the name still names the file opened. Never fill an empty value from `process.env`. Take only an allowlist of keys (for us, `CLAUDE_CODE_OAUTH_TOKEN`). A general fix might be some of: no host fallback for empty values; no links; and not letting a key from `.sandcastle/.env` reach `seatbelt()`'s profile (`DEVELOPER_DIR`), or ignoring the file when the sandbox can write it.

Versions: `@ai-hero/sandcastle` 0.20.0, macOS 27.2, `seatbelt()`.
