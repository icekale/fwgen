import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { type Config, OFFICIAL_UPSTREAM_URL } from './config.ts';
import { errorMessage } from './errors.ts';
import { applyImageOptions } from './imagebuild.ts';
import { DiskBudget, interruptible } from './limits.ts';
import type { ImageOptions } from './request.ts';
import { CLEAN_PATH, run } from './run.ts';
import type { ExtraSet } from './sources.ts';
import { type Upstream, isSnapshot } from './upstream.ts';

const MARKER = '.fwgen.json';
/** Bumped when the way ImageBuilders are kept on disk changes; older ones are fetched again. */
const LAYOUT = 2;
/** The package repository lists: apk's and opkg's. */
const REPOSITORY_FILES = ['repositories', 'repositories.conf'];
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const EXTRACT_TIMEOUT_MS = 10 * 60_000;
const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** An ImageBuilder held for the duration of a build, so it is not evicted meanwhile. */
export interface ImagebuilderLease {
  /** The ImageBuilder exactly as upstream ships it; never written to. */
  dir: string;
  /** Names the ImageBuilder: also the key of its package cache. */
  key: string;
  release(): void;
}

/**
 * Keeps extracted ImageBuilders on disk, downloading them on first use and
 * evicting the least recently used.
 *
 * A cached ImageBuilder is kept exactly as shipped: every build works on its
 * own private view of it (see Workspaces), so builds neither see each other's
 * leftovers nor need to take turns.
 */
export class ImagebuilderCache {
  private cfg: Config;
  private upstream: Upstream;
  private root: string;
  private fetchImpl: typeof fetch;
  private preparing = new Map<string, { task: Promise<void>; controller: AbortController; users: number }>();
  private disk: DiskBudget;
  /** ImageBuilders being deleted right now, by key. */
  private removing = new Map<string, Promise<void>>();
  private leases = new Map<string, number>();
  /** Called with the key of every ImageBuilder that is deleted. */
  onEvict: (key: string) => Promise<void> = async () => {};

  constructor(cfg: Config, upstream: Upstream, fetchImpl: typeof fetch = fetch, disk = new DiskBudget(cfg)) {
    this.disk = disk;
    this.cfg = cfg;
    this.upstream = upstream;
    this.root = path.join(cfg.dataDir, 'ib');
    this.fetchImpl = fetchImpl;
  }

  /** Removes downloads and extractions an earlier run left half done. */
  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    for (const name of await readdir(this.root)) {
      if (name.startsWith('.tmp-')) await rm(path.join(this.root, name), { recursive: true, force: true });
    }
  }

  /**
   * Returns a ready ImageBuilder, fetching it if needed. Snapshots are
   * rebuilt upstream every day, so theirs are kept per checksum: a new
   * snapshot is a new ImageBuilder, and the old one ages out.
   */
  async acquire(version: string, target: string, onDownload?: () => void, signal = new AbortController().signal): Promise<ImagebuilderLease> {
    const [t, s] = target.split('/') as [string, string];
    let name = target.replace('/', '-');
    let info;
    if (isSnapshot(version)) {
      info = await interruptible(this.upstream.imagebuilder(version, t, s), signal);
      name += `@${info.sha256.slice(0, 16)}`;
    }
    const key = `${version}/${name}`;
    const dir = path.join(this.root, version, name);
    const marker = path.join(dir, MARKER);

    // Held from here on, so pruning cannot delete the directory between the check and its use.
    this.leases.set(key, (this.leases.get(key) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const n = (this.leases.get(key) ?? 1) - 1;
      if (n > 0) this.leases.set(key, n);
      else this.leases.delete(key);
    };

    try {
      const removal = this.removing.get(key);
      if (removal) await interruptible(removal, signal);
      signal.throwIfAborted();
      if (!(await this.ready(marker))) {
        onDownload?.();
        let pending = this.preparing.get(key);
        if (pending?.controller.signal.aborted) {
          await interruptible(pending.task.catch(() => {}), signal);
          pending = this.preparing.get(key);
        }
        signal.throwIfAborted();
        if (!pending) {
          const controller = new AbortController();
          const task = (async () => {
            if (await this.ready(marker)) return;
            const source = info ?? await interruptible(this.upstream.imagebuilder(version, t, s), controller.signal);
            const unreserve = await this.disk.reserve(3072, undefined, (enough) => this.prune(enough, controller.signal));
            try {
              await this.fetch(source, dir, `${version} ${target}`, controller.signal);
            } finally {
              unreserve();
            }
          })().finally(() => this.preparing.delete(key));
          pending = { task, controller, users: 0 };
          this.preparing.set(key, pending);
        }
        pending.users++;
        try {
          await interruptible(pending.task, signal);
        } finally {
          if (--pending.users === 0 && signal.aborted) pending.controller.abort(signal.reason);
        }
      }
      signal.throwIfAborted();
      const now = new Date();
      await utimes(marker, now, now).catch(() => {});
      return { dir, key, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  private async ready(marker: string): Promise<boolean> {
    try {
      return (JSON.parse(await readFile(marker, 'utf8')) as { layout?: number }).layout === LAYOUT;
    } catch {
      return false;
    }
  }

  private async fetch(info: { name: string; sha256: string; url: string }, dir: string, label: string, signal: AbortSignal): Promise<void> {
    const tmp = path.join(this.root, `.tmp-${randomBytes(8).toString('hex')}`);
    const archive = `${tmp}.archive`;
    try {
      await this.download(info.url, archive, info.sha256, signal);
      await mkdir(tmp, { recursive: true });
      const result = await run('tar', ['-xf', archive, '-C', tmp, '--strip-components=1', '--no-same-owner'], {
        cwd: this.root,
        env: { PATH: CLEAN_PATH, LC_ALL: 'C' },
        timeoutMs: EXTRACT_TIMEOUT_MS,
        signal,
      });
      if (result.code !== 0) throw new Error(`could not extract ${info.name}`);
      await writeFile(
        path.join(tmp, MARKER),
        JSON.stringify({ layout: LAYOUT, name: info.name, sha256: info.sha256, ready_at: new Date().toISOString() }),
      );
      await rm(dir, { recursive: true, force: true });
      await mkdir(path.dirname(dir), { recursive: true });
      await rename(tmp, dir);
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      throw new Error(`Could not prepare ImageBuilder for ${label}: ${errorMessage(err)}`);
    } finally {
      await rm(archive, { force: true });
    }
  }

  private async download(url: string, dest: string, sha256: string, signal: AbortSignal): Promise<void> {
    const res = await this.fetchImpl(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
      headers: { 'user-agent': 'fwgen' },
    });
    if (!res.ok || !res.body) throw new Error(`download failed with HTTP ${res.status}`);
    const hash = createHash('sha256');
    let size = 0;
    const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      hash.update(chunk);
      if (size > MAX_ARCHIVE_BYTES) body.destroy(new Error('archive exceeds the size limit'));
    });
    await pipeline(body, createWriteStream(dest), { signal });
    const actual = hash.digest('hex');
    if (actual !== sha256) throw new Error(`checksum mismatch (expected ${sha256}, got ${actual})`);
  }

  /**
   * Writes what one build changes about its ImageBuilder into `root`, the
   * build's private layer over the pristine `dir`: `.config` narrowed to the
   * requested image kinds, package repositories pointed at the download
   * server in use, and the extra sources' repositories, keys and package
   * files. Returns remarks for the build log.
   */
  async configure(
    version: string,
    dir: string,
    root: string,
    image: ImageOptions | undefined,
    extras?: ExtraSet,
    signal = new AbortController().signal,
  ): Promise<string[]> {
    const notes: string[] = [];
    const config = await readFile(path.join(dir, '.config'), 'utf8');
    await writeFile(path.join(root, '.config'), applyImageOptions(config, image));

    for (const name of REPOSITORY_FILES) {
      let content: string;
      try {
        content = await readFile(path.join(dir, name), 'utf8');
      } catch {
        continue;
      }
      content = content.replaceAll(OFFICIAL_UPSTREAM_URL, await interruptible(this.upstream.baseUrlFor(version), signal));
      const apk = name === 'repositories';
      if (extras && extras.repositories.length > 0 && extras.format === (apk ? 'apk' : 'ipk')) {
        const lines = extras.repositories.join('\n');
        content = apk ? `${content.replace(/\n*$/, '\n')}${lines}\n` : `${lines}\n${content}`;
      }
      await writeFile(path.join(root, name), content);
    }

    if (extras && extras.keys.length > 0) {
      await mkdir(path.join(root, 'keys'), { recursive: true });
      for (const key of extras.keys) {
        // A key file the ImageBuilder ships under the same name is the same key.
        if (await exists(path.join(dir, 'keys', key.fileName))) continue;
        await writeFile(path.join(root, 'keys', key.fileName), key.content);
      }
    }
    if (extras && extras.files.length > 0) {
      await mkdir(path.join(root, 'packages'), { recursive: true });
      for (const file of extras.files) {
        signal.throwIfAborted();
        if (await exists(path.join(dir, 'packages', file.name))) {
          notes.push(`Extra package file ${file.name} was skipped: the ImageBuilder ships a file of that name`);
          continue;
        }
        try {
          await copyFile(file.path, path.join(root, 'packages', file.name));
        } catch (err) {
          notes.push(`Extra package file ${file.name} could not be installed: ${errorMessage(err)}`);
        }
      }
    }
    return notes;
  }

  /** Deletes ImageBuilders that are unusable or beyond the configured limit, least recently used first. */
  async prune(enough?: () => Promise<boolean>, signal?: AbortSignal): Promise<void> {
    const entries: { key: string; dir: string; usedAt: number }[] = [];
    let versions: string[];
    try {
      versions = await readdir(this.root);
    } catch {
      return;
    }
    const remove = async (key: string, dir: string) => {
      if (this.leases.has(key) || this.preparing.has(key) || this.removing.has(key)) return;
      // Recorded before the first await: a build that asks for this ImageBuilder while it
      // is being deleted waits for the deletion and then fetches it again, instead of
      // starting on a directory that is half gone.
      const task = rm(dir, { recursive: true, force: true })
        .then(() => this.onEvict(key)).finally(() => this.removing.delete(key));
      this.removing.set(key, task);
      await task;
    };
    for (const version of versions) {
      if (version.startsWith('.')) continue;
      let names: string[];
      try {
        names = await readdir(path.join(this.root, version));
      } catch {
        continue;
      }
      for (const name of names) {
        const dir = path.join(this.root, version, name);
        const key = `${version}/${name}`;
        const marker = path.join(dir, MARKER);
        signal?.throwIfAborted();
        const info = await stat(marker).catch(() => undefined);
        if (info?.isFile() && await this.ready(marker)) entries.push({ key, dir, usedAt: info.mtimeMs });
        else await remove(key, dir);
      }
    }
    entries.sort((older, newer) => older.usedAt - newer.usedAt);
    for (const [index, entry] of entries.entries()) {
      if (enough ? await enough() : entries.length - index <= this.cfg.maxImagebuilders) break;
      signal?.throwIfAborted();
      await remove(entry.key, entry.dir);
    }
  }
}
