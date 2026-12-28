import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execRuntime, killProcessTreeSync, realExec } from '@/exec';
import { currentPlatform } from '@/platform';

import { makeFakeExec } from './helpers/fakeExec';

function shellArg(value: string): string {
  if (process.platform === 'win32') return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hangScript(pidFile: string): string {
  return `import { writeFileSync } from 'node:fs';
const child = Bun.spawn(['bun', '-e', 'await Bun.sleep(30000)'], { stdout: 'inherit', stderr: 'inherit' });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
await Bun.sleep(30000);
`;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function fakeProcess(
  pid: number,
  stdout: string,
  exited: Promise<number>,
  exitCode: number | null,
) {
  return {
    pid,
    stdout: new Blob([stdout]).stream(),
    stderr: new Blob(['']).stream(),
    exited,
    exitCode,
  };
}

function cleanupTree(dir: string, pidFile: string): void {
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    if (pidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

describe('realExec', () => {
  test('captures stdout and exit code', async () => {
    const r = await realExec(['bun', '-e', "console.log('hello')"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('hello');
    expect(r.timedOut).toBe(false);
  });

  test('streams stdout lines to onLine while still returning full output', async () => {
    const lines: string[] = [];
    const r = await realExec(['bun', '-e', "console.log('one'); console.log('two')"], {
      onLine: (l) => lines.push(l),
    });
    expect(lines).toEqual(['one', 'two']);
    expect(r.stdout).toBe('one\ntwo\n');
  });

  test('reports non-zero exit without throwing', async () => {
    const r = await realExec(['bun', '-e', "console.error('boom'); process.exit(3)"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('boom');
  });

  test('kills a hung process when timeoutMs elapses', async () => {
    const r = await realExec(['bun', '-e', 'await Bun.sleep(30_000)'], { timeoutMs: 80 });
    expect(r.code).not.toBe(0);
    expect(r.timedOut).toBe(true);
  });

  test('a timed-out shell stops its sleeping grandchild and returns near the deadline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cue-exec-'));
    const pidFile = join(dir, 'grandchild.pid');
    const scriptFile = join(dir, 'hang.ts');
    writeFileSync(scriptFile, hangScript(pidFile));
    try {
      const started = Date.now();
      const r = await realExec(currentPlatform().shell(`bun ${shellArg(scriptFile)}`), {
        timeoutMs: 800,
      });
      const elapsed = Date.now() - started;
      expect(r.timedOut).toBe(true);
      expect(elapsed).toBeLessThan(4_500);
      expect(existsSync(pidFile)).toBe(true);
      const grandchildPid = Number(readFileSync(pidFile, 'utf8'));
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && pidAlive(grandchildPid)) await Bun.sleep(50);
      expect(pidAlive(grandchildPid)).toBe(false);
    } finally {
      cleanupTree(dir, pidFile);
    }
  }, 10_000);

  test.skipIf(process.platform === 'win32')(
    'a child that ignores SIGTERM is killed after the grace period',
    async () => {
      const started = Date.now();
      const r = await realExec(
        ['bun', '-e', "process.on('SIGTERM', () => {}); await Bun.sleep(30_000)"],
        { timeoutMs: 150 },
      );
      const elapsed = Date.now() - started;
      expect(r.timedOut).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(4_900);
      expect(elapsed).toBeLessThan(9_000);
    },
    15_000,
  );

  test.skipIf(process.platform === 'win32')(
    'still SIGKILLs a grandchild that ignores SIGTERM after its parent exits',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cue-grand-'));
      const pidFile = join(dir, 'grandchild.pid');
      const scriptFile = join(dir, 'stubborn.ts');
      writeFileSync(
        scriptFile,
        `import { writeFileSync } from 'node:fs';
const child = Bun.spawn(['bun', '-e', "process.on('SIGTERM', () => {}); await Bun.sleep(30000)"], { stdout: 'inherit', stderr: 'inherit' });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
await Bun.sleep(30000);
`,
      );
      try {
        const started = Date.now();
        const r = await realExec(['bun', scriptFile], { timeoutMs: 500 });
        expect(r.timedOut).toBe(true);
        const grandchildPid = Number(readFileSync(pidFile, 'utf8'));
        const deadline = Date.now() + 6_000;
        while (Date.now() < deadline && pidAlive(grandchildPid)) await Bun.sleep(50);
        expect(pidAlive(grandchildPid)).toBe(false);
        expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
      } finally {
        cleanupTree(dir, pidFile);
      }
    },
    12_000,
  );

  test('the windows sync cleanup stops the tree through the injected seam', () => {
    const original = { ...execRuntime };
    const calls: string[][] = [];
    execRuntime.platform = 'win32';
    execRuntime.spawnSync = (cmd) => {
      calls.push(cmd);
    };
    try {
      killProcessTreeSync(4242, 'SIGKILL');
      expect(calls).toContainEqual(['taskkill', '/PID', '4242', '/T', '/F']);
    } finally {
      execRuntime.platform = original.platform;
      execRuntime.spawn = original.spawn;
      execRuntime.spawnSync = original.spawnSync;
    }
  });

  test('the windows path stops the tree through taskkill', async () => {
    const original = { ...execRuntime };
    const calls: string[][] = [];
    const exit = deferred<number>();
    execRuntime.platform = 'win32';
    execRuntime.spawn = (cmd) => {
      calls.push(cmd);
      if (cmd[0] === 'taskkill') {
        exit.resolve(1);
        return fakeProcess(0, '', Promise.resolve(0), 0);
      }
      return fakeProcess(4242, 'partial output\n', exit.promise, null);
    };
    try {
      const r = await realExec(['agent'], { timeoutMs: 40 });
      expect(r.timedOut).toBe(true);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe('partial output\n');
      expect(calls).toContainEqual(['taskkill', '/PID', '4242', '/T', '/F']);
    } finally {
      execRuntime.platform = original.platform;
      execRuntime.spawn = original.spawn;
      execRuntime.spawnSync = original.spawnSync;
    }
  });

  test('SIGINT stops a live child tree before the runner exits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cue-sigint-'));
    const pidFile = join(dir, 'grandchild.pid');
    const scriptFile = join(dir, 'hang.ts');
    const driverFile = join(dir, 'driver.ts');
    writeFileSync(scriptFile, hangScript(pidFile));
    const execUrl = new URL('../src/exec.ts', import.meta.url).href;
    writeFileSync(
      driverFile,
      `import { existsSync } from 'node:fs';
import { realExec } from ${JSON.stringify(execUrl)};
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(pidFile)})) {
    clearInterval(timer);
    process.kill(process.pid, 'SIGINT');
  }
}, 50);
await realExec(['bun', ${JSON.stringify(scriptFile)}]);
`,
    );
    try {
      const driver = Bun.spawn(['bun', driverFile], { stdout: 'ignore', stderr: 'ignore' });
      await driver.exited;
      expect(existsSync(pidFile)).toBe(true);
      const grandchildPid = Number(readFileSync(pidFile, 'utf8'));
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && pidAlive(grandchildPid)) await Bun.sleep(50);
      expect(pidAlive(grandchildPid)).toBe(false);
    } finally {
      cleanupTree(dir, pidFile);
    }
  }, 10_000);
});

describe('makeFakeExec', () => {
  test('returns scripted results and records calls', async () => {
    const { exec, calls } = makeFakeExec([
      { match: ['gh', 'issue', 'list'], result: { stdout: '[]' } },
    ]);
    const r = await exec(['gh', 'issue', 'list', '--repo', 'a/b']);
    expect(r.stdout).toBe('[]');
    expect(calls[0]).toEqual(['gh', 'issue', 'list', '--repo', 'a/b']);
  });

  test('replays scripted stdout through onLine to simulate streaming', async () => {
    const { exec } = makeFakeExec([{ match: ['claude'], result: { stdout: 'l1\nl2\n' } }]);
    const lines: string[] = [];
    await exec(['claude'], { onLine: (l) => lines.push(l) });
    expect(lines).toEqual(['l1', 'l2']);
  });

  test('throws on an unexpected command', async () => {
    const { exec } = makeFakeExec([]);
    await expect(exec(['rm', '-rf', '/'])).rejects.toThrow('unexpected exec');
  });
});
