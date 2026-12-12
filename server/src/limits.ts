import { statfs } from 'node:fs/promises';
import type { Config } from './config.ts';
import { CLEAN_PATH, run } from './run.ts';

export async function checkArchive(file: string, kind: 'tar' | 'zip', bytes: number, entries: number, signal: AbortSignal): Promise<boolean> {
  const check = `
import sys, tarfile, zipfile
path, kind, limit, count = sys.argv[1:]
total = 0
with (zipfile.ZipFile(path) if kind == 'zip' else tarfile.open(path, 'r|gz')) as archive:
    items = archive.infolist() if kind == 'zip' else archive
    for number, item in enumerate(items, start=1):
        total += item.file_size if kind == 'zip' else item.size
        if total > int(limit) or number > int(count):
            sys.exit(1)
`;
  const result = await run('python3', ['-I', '-c', check, file, kind, String(bytes), String(entries)], {
    cwd: '/', env: { PATH: CLEAN_PATH }, timeoutMs: 120_000, signal,
  });
  signal.throwIfAborted();
  return result.code === 0;
}

export class ResourceError extends Error {}

export function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) stop();
  });
}

export class DiskBudget {
  private cfg: Config;
  private reserved = 0;

  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  async freeMb(): Promise<number> {
    const { bavail, bsize } = await statfs(this.cfg.dataDir);
    return bavail * bsize / 1024 ** 2;
  }

  async reserve(mb: number, message = 'The build server is low on disk space; try again later', reclaim?: (enough: () => Promise<boolean>) => Promise<void>): Promise<() => void> {
    const needed = () => this.cfg.minFreeMb + this.reserved + mb;
    let free = await this.freeMb();
    if (free < needed() && reclaim) {
      await reclaim(async () => (await this.freeMb()) >= needed());
      free = await this.freeMb();
    }
    if (free < needed()) throw new ResourceError(message);
    this.reserved += mb;
    let released = false;
    return () => {
      if (!released) this.reserved -= mb;
      released = true;
    };
  }

  monitor(timeoutMs: number): { signal: AbortSignal; close: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new ResourceError('The build timed out')), timeoutMs);
    const watch = setInterval(() => {
      void this.freeMb().then((free) => {
        if (free < this.cfg.minFreeMb / 2) {
          controller.abort(new ResourceError('The build was stopped because the build server ran low on disk space; try a smaller root partition or fewer image formats, or try again later'));
        }
      }, () => controller.abort(new ResourceError('Could not check free disk space')));
    }, 1000);
    return { signal: controller.signal, close: () => { clearTimeout(timer); clearInterval(watch); } };
  }
}
