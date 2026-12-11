import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';

export interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** A file the command receives, opened for reading, as file descriptor 3. */
  fd3?: string;
  /** Kills the command, with everything it started, when aborted. */
  signal?: AbortSignal;
}

export interface RunResult {
  code: number | null;
  timedOut: boolean;
}

/** PATH given to child processes; ImageBuilder rejects PATH entries containing spaces. */
export const CLEAN_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const children = new Set<number>();

/** Kills every command still running; used when the server shuts down. */
export function killAll(): void {
  for (const pid of children) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  children.clear();
}

/**
 * Runs a command without a shell and with only the environment it is given,
 * so nothing from the server's own environment (tokens included) leaks into
 * it. The command gets its own process group, which is killed as a whole when
 * the timeout expires.
 */
export function run(command: string, args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const fd3 = opts.fd3 === undefined ? undefined : openSync(opts.fd3, 'r');
    let child;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: fd3 === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', fd3],
        detached: true,
      });
    } finally {
      if (fd3 !== undefined) closeSync(fd3);
    }
    const pid = child.pid;
    if (pid !== undefined) children.add(pid);
    let timedOut = false;
    const killGroup = () => {
      try {
        if (pid !== undefined) process.kill(-pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, Math.max(1, opts.timeoutMs));

    opts.signal?.addEventListener('abort', killGroup, { once: true });
    if (opts.signal?.aborted) killGroup();

    child.stdout?.on('data', (chunk: Buffer) => opts.onStdout?.(chunk));
    child.stderr?.on('data', (chunk: Buffer) => opts.onStderr?.(chunk));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', killGroup);
      if (pid !== undefined) children.delete(pid);
      // Reap anything the command left running in its group.
      killGroup();
      resolve({ code, timedOut });
    });
  });
}
