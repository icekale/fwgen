import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.ts';
import { HttpError } from './errors.ts';
import { checkArchive, DiskBudget, ResourceError } from './limits.ts';
import { CLEAN_PATH, run } from './run.ts';

const MAX_ENTRIES = 20_000;
const EXTRACT_TIMEOUT_MS = 120_000;
const UPLOAD_TTL_MS = 24 * 3_600_000;

/** Top-level names that mark an archive as already laid out like a root filesystem. */
const ROOT_DIRS = new Set([
  'bin', 'boot', 'dev', 'etc', 'lib', 'lib64', 'mnt', 'opt', 'overlay', 'proc', 'rom', 'root', 'sbin', 'sys',
  'tmp', 'usr', 'var', 'www',
]);

/** Paths whose files must be executable for the firmware to use them. */
const EXECUTABLE_PATTERNS = [
  /^etc\/init\.d\/[^/]+$/,
  /^etc\/uci-defaults\/[^/]+$/,
  /^etc\/hotplug\.d\/.+$/,
  /^etc\/rc\.local$/,
  /^(usr\/)?s?bin\/[^/]+$/,
  /^usr\/libexec\/.+$/,
  /^usr\/local\/s?bin\/[^/]+$/,
  /\.sh$/,
];

interface Walked {
  entries: number;
  bytes: number;
}

/**
 * Stores uploaded file packages, unpacked and ready to be overlaid onto a
 * firmware's root filesystem.
 *
 * Overlaying files is equivalent to running code on the build host, because
 * ImageBuilder executes init scripts from the overlay while assembling the
 * image. The checks here keep the unpacked tree well-formed; they do not make
 * untrusted uploads safe. Uploads must stay restricted to trusted users.
 */
export class Uploads {
  private cfg: Config;
  private root: string;
  private disk: DiskBudget;

  constructor(cfg: Config, disk = new DiskBudget(cfg)) {
    this.disk = disk;
    this.cfg = cfg;
    this.root = path.join(cfg.dataDir, 'uploads');
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    for (const name of await readdir(this.root)) {
      if (name.startsWith('.tmp-')) await rm(path.join(this.root, name), { recursive: true, force: true });
    }
  }

  /** Directory holding the unpacked files of an upload. */
  contentDir(id: string): string {
    return path.join(this.root, id, 'root');
  }

  /** Whether an upload exists; using it also keeps it from expiring. */
  async touch(id: string): Promise<boolean> {
    try {
      const now = new Date();
      await utimes(path.join(this.root, id), now, now);
      return true;
    } catch {
      return false;
    }
  }

  async save(stream: Readable, filename: string): Promise<{ files_id: string; size: number; entries: number }> {
    const lower = filename.toLowerCase();
    const kind = lower.endsWith('.zip') ? 'zip' : /\.(tar\.gz|tgz)$/.test(lower) ? 'tar' : undefined;
    if (!kind) throw new HttpError(400, 'Unsupported archive type; upload a .tar.gz, .tgz or .zip file');

    const tmp = path.join(this.root, `.tmp-${randomBytes(8).toString('hex')}`);
    const archive = path.join(tmp, 'archive');
    const unpacked = path.join(tmp, 'unpacked');
    const release = await this.disk.reserve(this.cfg.maxFilesSizeMb * 11).catch((error) => {
      if (error instanceof ResourceError) throw new HttpError(503, error.message);
      throw error;
    });
    const { signal, close } = this.disk.monitor(300_000);
    try {
      await mkdir(unpacked, { recursive: true });
      const hash = createHash('sha256');
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        hash.update(chunk);
      });
      await pipeline(stream, createWriteStream(archive), { signal });
      if ((stream as Readable & { truncated?: boolean }).truncated) {
        throw new HttpError(413, `File package is larger than ${this.cfg.maxFilesSizeMb} MB`);
      }
      if (size === 0) throw new HttpError(400, 'The uploaded file is empty');
      const id = createHash('sha256').update(kind).update(hash.digest()).digest('hex').slice(0, 32);

      const maxUnpacked = this.cfg.maxFilesSizeMb * 1024 * 1024 * 10;
      if (!(await checkArchive(archive, kind, maxUnpacked, MAX_ENTRIES, signal))) {
        throw new HttpError(400, 'The archive is invalid or exceeds the unpacked size or entry limit');
      }
      const extract =
        kind === 'zip'
          ? ['unzip', '-q', '-o', archive, '-d', unpacked]
          : ['tar', '-xzf', archive, '-C', unpacked, '--no-same-owner', '--no-same-permissions'];
      // prlimit caps the size of any single extracted file, bounding what a decompression bomb can write.
      const result = await run('prlimit', [`--fsize=${maxUnpacked}`, '--', ...extract], {
        cwd: tmp,
        env: { PATH: CLEAN_PATH, LC_ALL: 'C' },
        timeoutMs: EXTRACT_TIMEOUT_MS,
        signal,
      });
      if (result.code !== 0) throw new HttpError(400, 'The archive could not be unpacked');

      let content = unpacked;
      const top = await readdir(unpacked, { withFileTypes: true });
      if (top.length === 0) throw new HttpError(400, 'The archive is empty');
      // An archive of a single folder such as "files/" is taken to mean that folder's content.
      if (top.length === 1 && top[0]!.isDirectory() && !ROOT_DIRS.has(top[0]!.name)) {
        content = path.join(unpacked, top[0]!.name);
      }

      const walked: Walked = { entries: 0, bytes: 0 };
      await this.normalize(content, '', walked, maxUnpacked, signal);
      signal.throwIfAborted();
      if (walked.entries === 0) throw new HttpError(400, 'The archive is empty');

      const final = path.join(this.root, id);
      await rm(final, { recursive: true, force: true });
      await mkdir(final, { recursive: true });
      await rename(content, path.join(final, 'root'));
      return { files_id: id, size, entries: walked.entries };
    } catch (error) {
      if (signal.aborted) throw new HttpError(503, 'Upload stopped: timeout or insufficient disk space');
      throw error;
    } finally {
      close();
      release();
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Rejects special files, clears setuid bits, and makes well-known script locations executable. */
  private async normalize(dir: string, rel: string, walked: Walked, maxBytes: number, signal: AbortSignal): Promise<void> {
    await chmod(dir, 0o755);
    for (const name of await readdir(dir)) {
      signal.throwIfAborted();
      const full = path.join(dir, name);
      const relPath = rel === '' ? name : `${rel}/${name}`;
      const info = await lstat(full);
      walked.entries++;
      if (walked.entries > MAX_ENTRIES) throw new HttpError(400, `The archive has more than ${MAX_ENTRIES} entries`);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await this.normalize(full, relPath, walked, maxBytes, signal);
      } else if (info.isFile()) {
        walked.bytes += info.size;
        if (walked.bytes > maxBytes) throw new HttpError(400, 'The archive unpacks to more than the allowed size');
        let mode = info.mode & 0o777;
        mode |= 0o600;
        if (EXECUTABLE_PATTERNS.some((re) => re.test(relPath))) mode |= 0o111;
        if (relPath === 'etc/shadow') mode = 0o600;
        await chmod(full, mode);
      } else {
        throw new HttpError(400, `The archive contains a special file that is not allowed: ${relPath}`);
      }
    }
  }

  /** Deletes uploads that have not been used for a day and are not needed by a waiting build. */
  async prune(referenced: ReadonlySet<string>): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return;
    }
    const now = Date.now();
    for (const name of names) {
      if (name.startsWith('.tmp-') || referenced.has(name)) continue;
      const dir = path.join(this.root, name);
      try {
        if (now - (await stat(dir)).mtimeMs > UPLOAD_TTL_MS) await rm(dir, { recursive: true, force: true });
      } catch {
        // already removed
      }
    }
  }
}
