export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  onLine?: (line: string) => void;
}

export type Exec = (cmd: string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: 'pipe' | 'ignore' | 'inherit';
  stdout?: 'pipe' | 'ignore' | 'inherit';
  stderr?: 'pipe' | 'ignore' | 'inherit';
  detached?: boolean;
}

export interface SpawnedProcess {
  pid: number;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  exitCode: number | null;
}

export type SpawnProcess = (cmd: string[], opts: SpawnOptions) => SpawnedProcess;

/** Platform seams so tests can drive the Windows path on any host. */
export const execRuntime: {
  platform: NodeJS.Platform;
  spawn: SpawnProcess;
  spawnSync: (cmd: string[], opts: SpawnOptions) => void;
} = {
  platform: process.platform,
  spawn: (cmd, opts) => Bun.spawn(cmd, opts) as unknown as SpawnedProcess,
  spawnSync: (cmd, opts) => {
    Bun.spawnSync(cmd, opts);
  },
};

const TERM_GRACE_MS = 5_000;
const STOP_SETTLE_MS = 2_000;

const livePids = new Set<number>();
let handlersInstalled = false;

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function killProcessTreeSync(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (execRuntime.platform === 'win32') {
    try {
      execRuntime.spawnSync(['taskkill', '/PID', String(pid), '/T', '/F'], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
    } catch {
      // best effort
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

export async function killProcessTree(
  pid: number,
  signal: NodeJS.Signals = 'SIGKILL',
): Promise<void> {
  if (execRuntime.platform !== 'win32') {
    killProcessTreeSync(pid, signal);
    return;
  }
  try {
    await execRuntime.spawn(['taskkill', '/PID', String(pid), '/T', '/F'], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    }).exited;
  } catch {
    // best effort
  }
}

function installSignalHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  for (const [signal, exitCode] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.on(signal, () => {
      for (const pid of livePids) killProcessTreeSync(pid, 'SIGKILL');
      livePids.clear();
      process.exit(exitCode);
    });
  }
  process.on('exit', () => {
    for (const pid of livePids) killProcessTreeSync(pid, 'SIGKILL');
    livePids.clear();
  });
}

interface Collector {
  text: string;
  pending: string;
  stopped: boolean;
  onLine?: (line: string) => void;
}

async function drainStream(stream: ReadableStream<Uint8Array>, state: Collector): Promise<void> {
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream) {
      if (state.stopped) break;
      const text = decoder.decode(chunk, { stream: true });
      state.text += text;
      if (!state.onLine) continue;
      state.pending += text;
      let nl: number;
      while ((nl = state.pending.indexOf('\n')) !== -1) {
        const line = state.pending.slice(0, nl);
        state.pending = state.pending.slice(nl + 1);
        if (line.trim()) state.onLine(line);
      }
    }
    if (!state.stopped) {
      state.text += decoder.decode();
      if (state.onLine && state.pending.trim()) state.onLine(state.pending);
    }
  } catch {
    // stream cancelled after a timeout stop; keep what was collected
  }
}

export const realExec: Exec = async (cmd, opts = {}) => {
  installSignalHandlers();
  const posix = execRuntime.platform !== 'win32';
  const proc = execRuntime.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env ?? (process.env as Record<string, string>),
    stdout: 'pipe',
    stderr: 'pipe',
    detached: posix,
  });
  const pid = proc.pid;
  livePids.add(pid);

  const out: Collector = { text: '', pending: '', stopped: false, onLine: opts.onLine };
  const err: Collector = { text: '', pending: '', stopped: false };
  let timedOut = false;
  let waitFinished = false;
  let exitCode: number | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let released = false;
  let releaseWait!: () => void;
  const releasedPromise = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });

  const release = () => {
    if (released) return;
    released = true;
    releaseWait();
  };

  const stopReading = () => {
    out.stopped = true;
    err.stopped = true;
    void proc.stdout.cancel().catch(() => {});
    void proc.stderr.cancel().catch(() => {});
  };

  const cleanup = () => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (graceTimer) clearTimeout(graceTimer);
    if (settleTimer) clearTimeout(settleTimer);
    timeoutTimer = null;
    graceTimer = null;
    settleTimer = null;
    livePids.delete(pid);
  };

  const finalizeAfterKill = () => {
    if (waitFinished) {
      cleanup();
      return;
    }
    if (settleTimer) return;
    settleTimer = setTimeout(() => {
      stopReading();
      release();
      if (waitFinished) cleanup();
    }, STOP_SETTLE_MS);
  };

  const onTimeout = () => {
    timedOut = true;
    timeoutTimer = null;
    if (posix) {
      void killProcessTree(pid, 'SIGTERM');
      graceTimer = setTimeout(() => {
        graceTimer = null;
        void killProcessTree(pid, 'SIGKILL');
        finalizeAfterKill();
      }, TERM_GRACE_MS);
    } else {
      void killProcessTree(pid, 'SIGKILL');
      finalizeAfterKill();
    }
  };

  if (opts.timeoutMs) timeoutTimer = setTimeout(onTimeout, opts.timeoutMs);

  const readers = Promise.all([drainStream(proc.stdout, out), drainStream(proc.stderr, err)]);
  const exited = proc.exited.then(
    (code) => {
      exitCode = code;
      return code;
    },
    () => {
      exitCode = proc.exitCode ?? 1;
      return exitCode;
    },
  );
  void exited.then(() => {
    if (!timedOut) {
      cleanup();
    } else if (posix && !groupAlive(pid)) {
      cleanup();
    }
    release();
    return exitCode;
  });

  const code = await Promise.race([exited, releasedPromise.then(() => exitCode ?? 1)]);
  let readerTimer: ReturnType<typeof setTimeout> | null = null;
  const readersDone = await Promise.race([
    readers.then(() => true),
    new Promise<boolean>((resolve) => {
      readerTimer = setTimeout(() => resolve(false), STOP_SETTLE_MS);
    }),
  ]);
  if (readerTimer) clearTimeout(readerTimer);
  if (!readersDone) stopReading();
  waitFinished = true;
  if (timedOut && posix && graceTimer) {
    // Keep the grace timer and live pid armed so SIGKILL still reaches group members
    // that ignored SIGTERM after the direct child exited.
  } else {
    cleanup();
  }
  return { code: exitCode ?? code, stdout: out.text, stderr: err.text, timedOut };
};
