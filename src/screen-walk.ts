// The walk of a ticket's screens (jhancarlosmj/conductor#8, ADR 0008). The
// agent commits a walk file; the Conductor runs it with the base's harness,
// before any reviewer, in three sandboxes the host starts: the commit's stack,
// the base's harness, which alone writes the results folder, and the walk
// file's own process, with no write and no network, which reaches the harness
// only through two FIFOs the host makes. The release reviewer gets the result
// in its prompt and the folder read-only, as it gets the base: something the
// agent cannot write. The project's configuration names the walk and its
// commands; nothing here names a harness.
import { execFile, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, openSync, readSync, writeSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ScreenWalkRun } from './agent-runner.ts';
import type { ScreenWalkConfig, WalkBlockMismatch } from './config.ts';
import { shellCommand, withTimeout, type HooksChecks } from './pnpm-store.ts';
import { redact } from './redact.ts';
import { tail, withoutColours } from './tail.ts';

const execFileAsync = promisify(execFile);

/** A file of the results, as the host read it once the harness ended. */
export interface WalkResultFile {
  /** Its name in the results folder. */
  readonly name: string;
  /** The SHA-256 of the whole file, in hex. */
  readonly sha256: string;
  /** Its text, cut at MAX_RESULT_FILE_CHARS. */
  readonly content: string;
  readonly truncated: boolean;
}

/**
 * An install of the walk that failed (jhancarlosmj/conductor#27): a fault of
 * the environment the walk runs in, such as a project's clone whose git hooks
 * a `prepare` must write and no sandbox may (ADR 0004), not of the change.
 */
/** The two sandboxes a walk installs in: the harness at the base, the stack at the change. */
export type WalkInstallSite = 'harness' | 'stack';

export interface WalkInstallFailure {
  readonly site: WalkInstallSite;
  /** The install command, as a person types it in a shell. */
  readonly command: string;
  readonly exitCode: number;
  /**
   * Present when the check of the project's git hooks at the base found the
   * clone's hooks not the base's, so an install that writes them fails.
   */
  readonly hooksMismatch?: true;
}

/**
 * What the stack said during a walk: its log and the output of its start and
 * stop commands, as the host read them, and how stop ended.
 */
export interface StackTexts {
  /** The stack's log, when it was a plain file with something in it. */
  readonly log?: string;
  /** The end of the start command's output. */
  readonly start?: string;
  /** The end of the stop command's output, or why it gave none. */
  readonly stop?: string;
  /** The stop command's exit code, when it ended. */
  readonly stopExitCode?: number;
}

/**
 * What the stack said, kept in the results folder when the walk gave no
 * evidence on every criterion or its stop failed (jhancarlosmj/conductor#46):
 * the end of each text, as endOfStackText cuts it.
 */
export interface StackOutput extends StackTexts {
  /** The folder in the results that holds the copies. */
  readonly folder: string;
}

/**
 * A word in a result file that says some criterion has no evidence: the
 * harness judges each criterion (ADR 0008), so the host reads only whether it
 * said one failed, was refused or was inconclusive.
 */
const NO_EVIDENCE = /\b(?:failed|refused|inconclusive)\b/i;

/** Whether the harness's result files say some criterion has no evidence. */
const someCriterionUnproved = (files: readonly WalkResultFile[]): boolean =>
  files.some((file) => NO_EVIDENCE.test(file.content));

/** Whether a walk failed: it gave nothing to judge by, or some criterion has no evidence. */
export const walkFailed = (result: ScreenWalkResult): boolean =>
  result.kind === 'inconclusive' || someCriterionUnproved(result.files);

/** The folder of the results that holds what the stack said. */
export const STACK_OUTPUT_FOLDER = 'stack';

/** How many bytes of the end of the stack's log the host reads, at most. */
export const MAX_STACK_LOG_BYTES = 64 * 1024;

/** What the walk of one commit gave, for the release reviewer. */
export type ScreenWalkResult =
  | {
      readonly kind: 'walked';
      /** The walk file's path in the repository. */
      readonly file: string;
      /** The base the harness came from. */
      readonly base: string;
      /** The walk command's exit code: 0, the only one that gives a walk. */
      readonly exitCode: number;
      /** Each text result at the top of the folder, `summary.md` and the like. */
      readonly files: readonly WalkResultFile[];
      /** Every other name at the top of the folder, such as the screenshots. */
      readonly others: readonly string[];
      /** The results folder on the host, read-only to the reviewer. */
      readonly folder: string;
      /** How the repository's copy of the walk's block differs from the host's (jhancarlosmj/conductor#41). */
      readonly walkBlock?: WalkBlockMismatch;
      /** What the stack said, present only when some criterion has no evidence or the stop failed. */
      readonly stack?: StackOutput;
    }
  | {
      readonly kind: 'inconclusive';
      readonly file: string;
      readonly base: string;
      /** Why the walk gave nothing to judge by, in English. */
      readonly reason: string;
      /** The end of the output of the command that failed, when one did. */
      readonly output?: string;
      /** The install that failed, when the walk stopped there. */
      readonly install?: WalkInstallFailure;
      /** The results folder, when one was made. */
      readonly folder?: string;
      /** What a harness that did not end cleanly left: context, never a result. */
      readonly files?: readonly WalkResultFile[];
      readonly others?: readonly string[];
      readonly walkBlock?: WalkBlockMismatch;
      /** What the stack said, when it was asked to start. */
      readonly stack?: StackOutput;
    };

/** How much of each result file the prompt quotes. */
export const MAX_RESULT_FILE_CHARS = 20_000;

/** A command's end, as a sandbox's exec gives it. */
export interface ExecOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** One of the walk's two run sites, on a checkout of its own. */
export interface WalkSite {
  /** The checkout the sandbox works in, where its commands run. */
  readonly path: string;
  /** Run a command, as a list of words, in the checkout. */
  exec(words: readonly string[]): Promise<ExecOutcome>;
  /** Fire the run's signal now, so Sandcastle kills its commands at that moment (ADR 0020). */
  abort(reason: unknown): void;
  /** Kill what its commands left, and remove the checkout and its store copy. */
  close(): Promise<void>;
}

/** What the harness's sandbox is made with. */
export interface HarnessSiteOptions {
  readonly ticket: number;
  /** The exact base, which the harness is checked out at. */
  readonly base: string;
  /** The walk file's path in the repository, where it is written in the harness. */
  readonly file: string;
  /** The walk file, as the trusted clone holds it at the agent's sha. */
  readonly walk: string;
  /** The results folder, which only this sandbox may write. */
  readonly results: string;
  /** The FIFOs to the walk's child, which only this sandbox may open. */
  readonly channel: readonly string[];
  /** The stack's log, which this sandbox may only read (jhancarlosmj/conductor#34). */
  readonly stackLog: string;
}

/** What the stack's sandbox is made with. */
export interface StackSiteOptions {
  readonly ticket: number;
  /** The agent's commit, checked out. */
  readonly sha: string;
  /** The base, whose store the stack installs from. */
  readonly base: string;
  /** The harness's checkout, read-only to the stack, for its start and stop commands. */
  readonly harness: string;
  /** The stack's log, outside both copies, which this sandbox may write (jhancarlosmj/conductor#34). */
  readonly stackLog: string;
  /** The run's services, as the sandbox's variables. */
  readonly variables: Readonly<Record<string, string>>;
}

/** What opens the walk's two run sites. */
export interface WalkSites {
  harness(options: HarnessSiteOptions): Promise<WalkSite>;
  stack(options: StackSiteOptions): Promise<WalkSite>;
}

/**
 * Start the walk file's own process: `argv`, from `cwd`, reading only
 * `readable` beyond the system and Node, with its standard input and output
 * as pipes, in a process group of its own, with no right to start a
 * process of its own.
 */
export type LaunchChild = (
  argv: readonly string[],
  options: { readonly cwd: string; readonly readable: readonly string[] },
) => ChildProcess;

export interface ScreenWalkerOptions {
  readonly config: ScreenWalkConfig;
  /** Where each ticket's results folders go: the clone's .sandcastle/walks. */
  readonly root: string;
  readonly sites: WalkSites;
  readonly launchChild: LaunchChild;
  /** The time limit; by default the configuration's. */
  readonly timeoutMs?: number;
  /** Where the times of each step go; by default the tick's output. */
  readonly log?: (line: string) => void;
  /** The bytes the channel carries each way; by default MAX_CHANNEL_BYTES. */
  readonly maxChannelBytes?: number;
  /** What the store's last check of the git hooks found, for an install that fails. */
  readonly hooksChecks?: Pick<HooksChecks, 'matched'>;
}

/** How long the stop command may take, even once the time is up. */
export const STOP_TIMEOUT_SECONDS = 60;

/** How long the walk's child may take to end on its own once the harness is done. */
const CHILD_GRACE_MS = 2_000;

/** How long the walk's child may take to end once killed. */
const CHILD_END_MS = 5_000;

class WalkTimeout extends Error {
  override name = 'WalkTimeout';
}

/** A step's own failure, which makes the walk inconclusive with its output. */
class StepFailed extends Error {
  readonly output: string | undefined;
  readonly install: WalkInstallFailure | undefined;
  constructor(reason: string, output: string | undefined, install?: WalkInstallFailure) {
    super(reason);
    this.output = output;
    this.install = install;
  }
}

/** Both streams of a command, whole. */
const textOf = ({ stdout, stderr }: ExecOutcome) =>
  [stdout, stderr].filter((text) => text.trim()).join('\n');

/** The end of a command's output, both streams. */
const outputOf = (outcome: ExecOutcome) => tail(textOf(outcome));

/**
 * The end of the stack's log, which the stack may have replaced with a link,
 * a FIFO, a folder or a very large file (ADR 0008): opened without following
 * a link or waiting on a FIFO, read only as a plain file, and only its last
 * MAX_STACK_LOG_BYTES, without the line the cut began in. Undefined for
 * anything else, or when nothing could be read.
 */
const readStackLog = async (path: string): Promise<string | undefined> => {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stats = await file.stat();
    if (!stats.isFile()) return undefined;
    const { size } = stats;
    const length = Math.min(size, MAX_STACK_LOG_BYTES);
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await file.read(bytes, 0, length, size - length);
    const text = bytes.subarray(0, bytesRead).toString('utf8');
    if (length === size) return text;
    const firstBreak = text.indexOf('\n');
    return firstBreak === -1 ? text : text.slice(firstBreak + 1);
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
};

/** A port no one listens on now, on 127.0.0.1. */
const freePort = (): Promise<number> =>
  new Promise((done, failed) => {
    const server = createServer();
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });

/** `words` with each placeholder of `values` filled in. */
const fill = (words: readonly string[], values: Readonly<Record<string, string>>): string[] =>
  words.map((word) =>
    word.replace(/\{([^{}]*)\}/g, (whole, name: string) => values[name] ?? whole),
  );

/** The bytes the channel carries each way, by default, before the walk is inconclusive. */
export const MAX_CHANNEL_BYTES = 64 * 1024 * 1024;

/** How often the host reads and writes the FIFOs, which it never waits on. */
const CHANNEL_POLL_MS = 10;

/** The bytes one read of `{toChild}` takes. */
const CHANNEL_CHUNK_BYTES = 64 * 1024;

/** The child's output the harness has not read yet, past which the host stops reading the child. */
const MAX_PENDING_BYTES = 1024 * 1024;

const errorCode = (error: unknown): string | undefined =>
  error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;

/** The host's two ends of the channel, for the walk to stop and to ask what went past its cap. */
interface Relay {
  /** Why the channel stopped short: a side that wrote more than its cap. */
  readonly overflow: () => string | undefined;
  readonly stop: () => void;
}

/**
 * Relay the walk's child and the harness through the two FIFOs, with no
 * thread of the pool held and no wait on the harness: the host opens both
 * ends without blocking, and reads and writes them on a timer. What the
 * harness writes in `toChild` goes to the child's input; the child's output
 * goes into `fromChild`; its errors are drained and dropped. The harness
 * opens `toChild` before `fromChild` and ends the walk by closing `toChild`:
 * once `fromChild` is open, an end of file there ends the child's input,
 * after a moment the host kills the child's group, and the host closes
 * `fromChild` only once the child's output ended, so the harness reads that
 * end once no code of the walk file runs any more. Past `maxBytes` either
 * way the host stops reading that side, kills the child, and the walk is
 * inconclusive.
 */
const relay = (
  child: ChildProcess,
  { fromChild, toChild }: { fromChild: string; toChild: string },
  maxBytes: number,
): Relay => {
  child.stdin?.on('error', () => undefined);
  // Nothing reads the child's errors: drained, so a full pipe never stops it.
  child.stderr?.resume();
  // Open now, so the harness's own open of `toChild` never waits on the host.
  let input: number | undefined = openSync(toChild, constants.O_RDONLY | constants.O_NONBLOCK);
  let output: number | undefined;
  let outputDone = false;
  let inputDone = false;
  let sawInput = false;
  let childDone = false;
  let stopped = false;
  let overflow: string | undefined;
  let fromHarness = 0;
  let toHarness = 0;
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  const chunk = Buffer.alloc(CHANNEL_CHUNK_BYTES);
  let timer: NodeJS.Timeout | undefined;

  const closeInput = () => {
    if (input !== undefined) closeSync(input);
    input = undefined;
  };
  const closeOutput = () => {
    if (output !== undefined) closeSync(output);
    output = undefined;
    outputDone = true;
  };
  // The harness is done: the child's input ends, and it gets a moment to end.
  const endInput = () => {
    if (inputDone) return;
    inputDone = true;
    child.stdin?.end();
    const late = setTimeout(() => void killChild(child), CHILD_GRACE_MS);
    child.once('exit', () => clearTimeout(late));
  };
  const exceed = (reason: string) => {
    if (overflow) return;
    overflow = reason;
    inputDone = true;
    closeInput();
    pending.length = 0;
    pendingBytes = 0;
    child.stdout?.pause();
    void killChild(child).then(closeOutput);
  };

  const connect = () => {
    if (output !== undefined || outputDone) return;
    try {
      output = openSync(fromChild, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (error) {
      // ENXIO: the harness does not read `fromChild` yet.
      if (errorCode(error) !== 'ENXIO') outputDone = true;
    }
  };
  const read = () => {
    while (input !== undefined && !inputDone) {
      if (child.stdin?.writableNeedDrain) return;
      let bytes: number;
      try {
        bytes = readSync(input, chunk, 0, chunk.length, null);
      } catch (error) {
        if (errorCode(error) !== 'EAGAIN') endInput();
        return;
      }
      if (bytes === 0) {
        // No writer: an end of file once the harness has opened `toChild`,
        // which it did before `fromChild`, or once it wrote in it.
        if (sawInput || output !== undefined) endInput();
        return;
      }
      sawInput = true;
      fromHarness += bytes;
      if (fromHarness > maxBytes) {
        exceed(`the harness wrote more than ${maxBytes} bytes to the walk file's process`);
        return;
      }
      child.stdin?.write(Buffer.from(chunk.subarray(0, bytes)));
    }
  };
  const flush = () => {
    if (output === undefined) return;
    while (pending.length > 0) {
      const head = pending[0] as Buffer;
      let bytes: number;
      try {
        bytes = writeSync(output, head);
      } catch (error) {
        if (errorCode(error) === 'EAGAIN') return;
        // The harness closed `fromChild`: what the child writes goes nowhere.
        pending.length = 0;
        pendingBytes = 0;
        closeOutput();
        child.stdout?.resume();
        return;
      }
      pendingBytes -= bytes;
      if (bytes < head.length) {
        pending[0] = head.subarray(bytes);
        return;
      }
      pending.shift();
    }
    if (childDone) closeOutput();
    else if (child.stdout?.isPaused()) child.stdout.resume();
  };

  child.stdout?.on('data', (data: Buffer) => {
    if (overflow) return;
    toHarness += data.length;
    if (toHarness > maxBytes) {
      exceed(`the walk file's process wrote more than ${maxBytes} bytes to the harness`);
      return;
    }
    if (outputDone) return;
    pending.push(data);
    pendingBytes += data.length;
    if (pendingBytes > MAX_PENDING_BYTES) child.stdout?.pause();
    flush();
  });
  child.stdout?.on('end', () => {
    childDone = true;
    if (!overflow) flush();
  });

  const pump = () => {
    if (stopped) return;
    connect();
    read();
    flush();
    timer = setTimeout(pump, CHANNEL_POLL_MS);
  };
  pump();
  return {
    overflow: () => overflow,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners('data');
      child.stdout?.resume();
      closeInput();
      closeOutput();
    },
  };
};

/** Kill `child` and every process of its group, and wait a little for its end. */
const killChild = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, 'exit').catch(() => undefined);
  try {
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
  await Promise.race([ended, new Promise((done) => setTimeout(done, CHILD_END_MS))]);
};

/** Each file at the top of `folder`: the text ones read whole and hashed, the rest named. */
export const readResults = async (
  folder: string,
): Promise<{ files: WalkResultFile[]; others: string[] }> => {
  const files: WalkResultFile[] = [];
  const others: string[] = [];
  for (const name of (await readdir(folder)).sort()) {
    const path = join(folder, name);
    if (!name.endsWith('.md') || !(await lstat(path)).isFile()) {
      others.push(name);
      continue;
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes: Buffer;
    try {
      bytes = await file.readFile();
    } finally {
      await file.close();
    }
    const text = bytes.toString('utf8');
    files.push({
      name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      content: text.slice(0, MAX_RESULT_FILE_CHARS),
      truncated: text.length > MAX_RESULT_FILE_CHARS,
    });
  }
  return { files, others };
};

/** The walk of a ticket's screens, as the project's configuration declares it (ADR 0008). */
export class ScreenWalker {
  private readonly config: ScreenWalkConfig;
  private readonly root: string;
  private readonly sites: WalkSites;
  private readonly launchChild: LaunchChild;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly maxChannelBytes: number;
  private readonly hooksChecks: Pick<HooksChecks, 'matched'> | undefined;

  constructor({
    config,
    root,
    sites,
    launchChild,
    timeoutMs,
    log,
    maxChannelBytes,
    hooksChecks,
  }: ScreenWalkerOptions) {
    this.maxChannelBytes = maxChannelBytes ?? MAX_CHANNEL_BYTES;
    this.hooksChecks = hooksChecks;
    this.config = config;
    this.root = root;
    this.sites = sites;
    this.launchChild = launchChild;
    this.timeoutMs = timeoutMs ?? config.timeoutMinutes * 60_000;
    this.log = log ?? ((line) => console.log(line));
  }

  /**
   * Walk the screens of `sha`: the harness at `base` in a sandbox of its
   * own, the stack at `sha` in another, the walk file in a process the host
   * starts with no write and no network, and the two joined by FIFOs the
   * host makes. Each step that fails, and the time limit, give an
   * inconclusive result; the stop command and the closing of every sandbox
   * run whatever happens. The results are read once the harness has ended.
   */
  async walk({
    ticket,
    sha,
    base,
    file,
    walk,
    variables = {},
    signal,
  }: ScreenWalkRun & {
    readonly variables?: Readonly<Record<string, string>>;
  }): Promise<ScreenWalkResult> {
    // With every link followed, as Seatbelt matches the paths a sandbox gets.
    await mkdir(join(this.root, String(ticket)), { recursive: true });
    const folder = await realpath(join(this.root, String(ticket)));
    const results = join(
      folder,
      `${sha.slice(0, 12)}-${Date.now()}-${randomBytes(3).toString('hex')}`,
    );
    await mkdir(results);
    const channelFolder = join(folder, `.channel-${randomBytes(6).toString('hex')}`);
    // The stack's log, made before either sandbox opens, as Sandcastle
    // refuses to mount a path that does not exist: the stack writes it, the harness reads it,
    // and the walk's child, which reads only the harness, never sees it
    // (jhancarlosmj/conductor#34).
    const stackLogFolder = join(folder, `.stack-log-${randomBytes(6).toString('hex')}`);
    const channel = {
      fromChild: join(channelFolder, 'from-child'),
      toChild: join(channelFolder, 'to-child'),
    };
    const stackLog = join(stackLogFolder, 'stack.log');
    try {
      await mkdir(channelFolder, { mode: 0o700 });
      await execFileAsync('/usr/bin/mkfifo', ['-m', '600', channel.fromChild, channel.toChild]);
      await mkdir(stackLogFolder, { mode: 0o700 });
      await writeFile(stackLog, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // A walk that could not set up leaves neither its FIFOs nor its log behind.
      await rm(channelFolder, { recursive: true, force: true }).catch(() => undefined);
      await rm(stackLogFolder, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const inconclusive = (
      reason: string,
      output?: string,
      install?: WalkInstallFailure,
    ): Extract<ScreenWalkResult, { kind: 'inconclusive' }> => ({
      kind: 'inconclusive',
      file,
      base,
      reason,
      ...(output ? { output } : {}),
      ...(install ? { install } : {}),
      folder: results,
    });
    const times: string[] = [];
    let step = 'harness copy';
    let timer: NodeJS.Timeout | undefined;
    let harness: WalkSite | undefined;
    let stack: WalkSite | undefined;
    // The harness's run ends as the time is up, at that moment; the stack's goes on
    // for its stop command (ADR 0020).
    const timeUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const late = new WalkTimeout();
        harness?.abort(late);
        reject(late);
      }, this.timeoutMs);
    });
    timeUp.catch(() => undefined);
    // The brake stops both runs as it comes on, and the walk fails with it.
    const braking = new Promise<never>((_, reject) => {
      const stop = () => {
        harness?.abort(signal?.reason);
        stack?.abort(signal?.reason);
        reject(signal?.reason);
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
    });
    braking.catch(() => undefined);
    /** Whether `error` is the brake's, which the walk rethrows rather than make it inconclusive. */
    const braked = (error: unknown) => signal?.aborted === true && error === signal.reason;
    /** `promise`, as step `name`, or the time limit's error, whichever comes first. */
    const during = async <T>(name: string, promise: Promise<T>): Promise<T> => {
      step = name;
      promise.catch(() => undefined);
      const started = Date.now();
      try {
        return await Promise.race([promise, timeUp, braking]);
      } finally {
        times.push(`${name} ${((Date.now() - started) / 1000).toFixed(1)} s`);
      }
    };

    // The sites asked for, kept so one that opens once the time is up is
    // closed too: its copy, its store copy and its sandbox's folders.
    const opening: Promise<WalkSite>[] = [];
    const open = (site: Promise<WalkSite>): Promise<WalkSite> => {
      opening.push(site);
      return site;
    };
    let child: ChildProcess | undefined;
    let channelRelay: Relay | undefined;
    let values: Record<string, string> = {};
    let started = false;
    let walked: ExecOutcome | undefined;
    let failed: ScreenWalkResult | undefined;
    // What the stack said, kept only if the walk gives no evidence (#46).
    const said: { -readonly [K in keyof StackTexts]: StackTexts[K] } = {};
    let stopped = false;
    /** The brake's error, once it stopped the walk. */
    let stoppedBy: unknown;
    try {
      harness = await during(
        'harness copy',
        open(
          this.sites.harness({
            ticket,
            base,
            file,
            walk,
            results,
            channel: [channel.fromChild, channel.toChild],
            stackLog,
          }),
        ),
      );
      stack = await during(
        'stack copy',
        open(this.sites.stack({ ticket, sha, base, harness: harness.path, stackLog, variables })),
      );
      const port = String(await freePort());
      values = {
        ticket: String(ticket),
        sha,
        base,
        checkout: stack.path,
        harness: harness.path,
        walk: join(harness.path, file),
        results,
        port,
        // An address, not localhost: a process that serves the same port on
        // ::1, which a lookup of localhost may give first, is never walked.
        origin: `http://127.0.0.1:${port}`,
        ...channel,
        stackLog,
      };
      const { install, start } = this.config;
      if (install) {
        const words = fill(install, values);
        const [ofHarness, ofStack] = await during(
          'install',
          Promise.all([harness.exec(words), stack.exec(words)]),
        );
        // Named with its command and exit code, so a person can tell an
        // environment that cannot install from a change that broke one.
        const command = shellCommand(words);
        // The sites' store copies ran the check of the hooks at this base as they opened.
        const hooksMismatch = this.hooksChecks?.matched(base) === false;
        for (const [site, outcome] of [
          ['harness', ofHarness],
          ['stack', ofStack],
        ] as const) {
          if (outcome.exitCode === 0) continue;
          throw new StepFailed(
            `the ${site}'s install \`${command}\` exited ${outcome.exitCode}`,
            outputOf(outcome),
            {
              site,
              command,
              exitCode: outcome.exitCode,
              ...(hooksMismatch ? { hooksMismatch } : {}),
            },
          );
        }
      }
      started = true;
      const up = await during('start', stack.exec(fill(start, values)));
      said.start = textOf(up);
      if (up.exitCode !== 0) {
        throw new StepFailed(
          `the stack did not start: its start command exited ${up.exitCode}`,
          outputOf(up),
        );
      }
      step = 'walk';
      child = this.launchChild(fill(this.config.child, values), {
        cwd: harness.path,
        readable: [harness.path],
      });
      child.on('error', () => undefined);
      channelRelay = relay(child, channel, this.maxChannelBytes);
      walked = await during('walk', harness.exec(fill(this.config.walk, values)));
    } catch (error) {
      if (braked(error)) {
        stoppedBy = error;
      } else if (error instanceof WalkTimeout) {
        failed = inconclusive(
          `the walk took longer than ${this.timeoutMs / 1000} s, at the ${step}`,
        );
      } else if (error instanceof StepFailed) {
        failed = inconclusive(error.message, error.output, error.install);
      } else {
        failed = inconclusive(
          `the walk could not run, at the ${step}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      clearTimeout(timer);
      channelRelay?.stop();
      if (child) await killChild(child);
      const { stop } = this.config;
      // A walk the brake stopped runs no stop command: its stack's run is stopped already.
      if (stack && started && stop && stoppedBy === undefined) {
        const stopping = Date.now();
        stopped = true;
        await withTimeout(
          stack.exec(fill(stop, values)),
          STOP_TIMEOUT_SECONDS * 1000,
          'the stop command',
        )
          .then((outcome) => {
            said.stop = textOf(outcome);
            said.stopExitCode = outcome.exitCode;
            if (outcome.exitCode !== 0)
              this.log(`#${ticket} walk: the stop command exited ${outcome.exitCode}`);
          })
          .catch((error: unknown) => {
            said.stop = error instanceof Error ? error.message : String(error);
            this.log(`#${ticket} walk: ${String(error)}`);
          });
        times.push(`stop ${((Date.now() - stopping) / 1000).toFixed(1)} s`);
      }
      // Closing kills every process of their commands; one that left its
      // group has neither the results nor the harness among its paths.
      for (const sandbox of [stack, harness]) {
        await sandbox
          ?.close()
          .catch((error: unknown) => this.log(`#${ticket} walk: ${String(error)}`));
      }
      // A site still opening as the time ran out is closed once it opens,
      // without holding the walk's answer back for it.
      for (const site of opening) {
        site.then(
          (late) => {
            if (late === harness || late === stack) return;
            late.close().catch((error: unknown) => this.log(`#${ticket} walk: ${String(error)}`));
          },
          // A site that failed to open was the walk's answer already.
          () => undefined,
        );
      }
      await rm(channelFolder, { recursive: true, force: true }).catch(() => undefined);
      // Read once the stack's sandbox closed, so nothing writes it any more.
      if (started) {
        const log = await readStackLog(stackLog);
        if (log !== undefined) said.log = log;
      }
      // The log holds the stack's mail codes: they outlive the walk nowhere.
      await rm(stackLogFolder, { recursive: true, force: true }).catch(() => undefined);
      this.log(`#${ticket} walk of ${sha.slice(0, 12)}: ${times.join(', ')}`);
    }
    if (stoppedBy !== undefined) throw stoppedBy;
    /** What the walk gave, from how its steps ended and the results the harness left. */
    const outcome = async (): Promise<ScreenWalkResult> => {
      // A side past its cap stopped the channel: whatever came after follows from it.
      const overflow = channelRelay?.overflow();
      if (overflow) return inconclusive(overflow, walked ? outputOf(walked) : undefined);
      if (failed) return failed;
      const exitCode = walked?.exitCode ?? 1;
      const output = walked ? outputOf(walked) : undefined;
      const { files, others } = await readResults(results);
      if (files.length === 0) {
        return inconclusive(
          `the harness left no result: its walk command exited ${exitCode}`,
          output,
        );
      }
      // Only a harness that ended cleanly gives a walk; what another left
      // before it failed may be half written.
      if (exitCode !== 0) {
        return {
          ...inconclusive(
            `the harness did not end cleanly: its walk command exited ${exitCode}`,
            output,
          ),
          files,
          others,
        };
      }
      return { kind: 'walked', file, base, exitCode, files, others, folder: results };
    };
    const result = await outcome();
    // A walk that gives evidence on every criterion and stops cleanly keeps
    // nothing more (#46); a stop that ran and gave no exit code did not.
    const stopFailed = stopped && said.stopExitCode !== 0;
    const unproved = walkFailed(result);
    if (!started || (!unproved && !stopFailed)) return result;
    try {
      const stackOutput = await keepStackOutput(results, said, Object.values(variables));
      return { ...result, stack: stackOutput };
    } catch (error) {
      // A copy that cannot be kept never hides what the walk gave.
      this.log(`#${ticket} walk: could not keep what the stack said: ${String(error)}`);
      return result;
    }
  }
}

/**
 * The end of a text of the stack, as a walk keeps and quotes it: without its
 * colours first, so none splits a secret from the rule that finds it, then
 * redacted, then cut, so the cut never leaves part of a secret.
 */
export const endOfStackText = (text: string, known: readonly string[]): string | undefined =>
  tail(redact(withoutColours(text), known));

/**
 * Keep what the stack said in the results folder, each text as
 * endOfStackText cuts it, with `known` among what it takes out.
 */
const keepStackOutput = async (
  results: string,
  said: StackTexts,
  known: readonly string[],
): Promise<StackOutput> => {
  const folder = join(results, STACK_OUTPUT_FOLDER);
  // A folder of the host's own: one the harness left of that name is refused.
  await mkdir(folder, { mode: 0o700 });
  const end = (text: string | undefined) =>
    text === undefined ? undefined : endOfStackText(text, known);
  const kept: { -readonly [K in keyof StackOutput]: StackOutput[K] } = { folder };
  for (const [key, name] of [
    ['log', 'stack.log'],
    ['start', 'start.log'],
    ['stop', 'stop.log'],
  ] as const) {
    const text = end(said[key]);
    if (text === undefined) continue;
    kept[key] = text;
    await writeFile(join(folder, name), text, { flag: 'wx', mode: 0o600 });
  }
  if (said.stopExitCode !== undefined) kept.stopExitCode = said.stopExitCode;
  return kept;
};
