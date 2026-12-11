import { createWriteStream, type WriteStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.ts';
import { HttpError, errorMessage } from './errors.ts';
import { packageError, parseManifest, resolvePackages } from './imagebuild.ts';
import type { ImagebuilderCache, ImagebuilderLease } from './imagebuilder.ts';
import { type BuildRequest, HASH_RE } from './request.ts';
import { CLEAN_PATH, run } from './run.ts';
import { type Sources, formatFor } from './sources.ts';
import type { ProfileImage, ProfileInfo, ProfilesJson, Upstream } from './upstream.ts';
import type { Uploads } from './uploads.ts';
import { type Workspace, type Workspaces, removeTree } from './workspace.ts';

export type JobState = 'queued' | 'running' | 'done' | 'failed';
export type Stage =
  | 'queued'
  | 'init'
  | 'download_imagebuilder'
  | 'validate_manifest'
  | 'building_image'
  | 'done'
  | 'failed';

export interface BuildResult {
  build_at: string;
  id: string;
  target: string;
  version_number: string;
  version_code: string;
  titles: Record<string, string>[];
  images: ProfileImage[];
  manifest: Record<string, string>;
  build_cmd: string[];
  store_bytes: number;
}

export interface Job {
  hash: string;
  request: BuildRequest;
  state: JobState;
  stage: Stage;
  detail: string;
  /** Who submitted the job, for per-client limits. */
  client: string;
  enqueued_at: string;
  started_at?: string;
  finished_at?: string;
  result?: BuildResult;
}

export interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/**
 * Writes an executable file below `root` without following links. The directory
 * comes from an uploaded file package, which may contain links, and a link in the
 * way would make the server write wherever it points, outside the build.
 */
export async function writeInside(root: string, parts: string[], content: string): Promise<void> {
  let dir = root;
  await mkdir(dir, { recursive: true });
  for (const name of parts.slice(0, -1)) {
    dir = path.join(dir, name);
    const info = await lstat(dir).catch(() => undefined);
    if (info === undefined) await mkdir(dir);
    else if (!info.isDirectory()) {
      throw new BuildError(`The file package has something other than a directory at ${parts.slice(0, -1).join('/')}`);
    }
  }
  const file = path.join(dir, parts[parts.length - 1]!);
  await removeTree(file);
  // "wx" refuses to write through anything that appeared in the meantime.
  await writeFile(file, content, { flag: 'wx', mode: 0o755 });
}

/** A build failure whose message is safe and useful to show to the requester. */
class BuildError extends Error {}

const MAX_LOG_BYTES = 16 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 1024 * 1024;
const RESPONSE_LOG_BYTES = 256 * 1024;
const LOG_CHUNK_BYTES = 64 * 1024;
const MB = 1024 * 1024;
/**
 * Disk a build with a custom root partition can need while it runs, per megabyte of
 * that partition: the unpacked images of every filesystem and boot method exist side
 * by side before they are compressed. Measured at 2.6 for the largest request the
 * defaults allow (x86, 2048 MB, both filesystems, both boot methods, every format).
 */
const DISK_PER_ROOTFS_MB = 3;
const DISK_CHECK_INTERVAL_MS = 3000;

/** Writes one build's output to disk: the combined live log plus stdout and stderr on their own. */
class JobLog {
  private combined: WriteStream;
  private out: WriteStream;
  private err: WriteStream;
  private written = 0;
  private truncated = false;
  /** Set when the log could not be written (a full disk, say); the build then fails. */
  failed: Error | undefined;

  constructor(dir: string) {
    this.combined = createWriteStream(path.join(dir, 'build.log'), { flags: 'a' });
    this.out = createWriteStream(path.join(dir, 'stdout.log'), { flags: 'a' });
    this.err = createWriteStream(path.join(dir, 'stderr.log'), { flags: 'a' });
    // Without a listener, a failed write would take the whole server down.
    for (const stream of [this.combined, this.out, this.err]) {
      stream.on('error', (err) => {
        this.failed ??= err;
      });
    }
  }

  write(kind: 'stdout' | 'stderr', chunk: Buffer | string): void {
    if (this.truncated || this.failed) return;
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.written += data.length;
    if (this.written > MAX_LOG_BYTES) {
      this.truncated = true;
      this.combined.write('\n[log truncated]\n');
      return;
    }
    this.combined.write(data);
    (kind === 'stdout' ? this.out : this.err).write(data);
  }

  async close(): Promise<void> {
    await Promise.all(
      [this.combined, this.out, this.err].map(
        (s) =>
          new Promise<void>((resolve) => {
            // A stream that failed never calls back from end().
            if (s.destroyed) return resolve();
            s.once('error', () => resolve());
            s.end(() => resolve());
          }),
      ),
    );
  }
}

async function readTail(file: string, maxBytes: number): Promise<string> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch {
    return '';
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    // Drop the partial first line of a tail.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } finally {
    await handle.close();
  }
}

/**
 * Reduces what a build left in its output directory to plain files and
 * directories. The directory is served to visitors, and a link in it would
 * make the server hand out whatever the link points at.
 */
async function keepPlainFiles(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await chmod(full, 0o755);
      await keepPlainFiles(full);
    } else if (entry.isFile()) {
      await chmod(full, 0o644);
    } else {
      await rm(full, { force: true });
    }
  }
}

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(full);
    else if (entry.isFile()) total += (await stat(full)).size;
  }
  return total;
}

/**
 * The build queue: accepts jobs, runs them with bounded concurrency, keeps
 * their state on disk so a restart loses nothing, and expires old results.
 */
export class BuildQueue {
  private cfg: Config;
  private upstream: Upstream;
  private imagebuilders: ImagebuilderCache;
  private uploads: Uploads;
  private sources: Sources;
  private workspaces: Workspaces;
  private log: Logger;
  /** Told about every build that finishes, for statistics. */
  onFinished: (job: Job, seconds: number) => void = () => {};

  private buildsDir: string;
  private storeDir: string;

  private jobs = new Map<string, Job>();
  private pending: string[] = [];
  private running = new Set<string>();
  /** Queued jobs whose directory is still being set up; they must not start yet. */
  private preparing = new Set<string>();
  private persistChain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    cfg: Config,
    upstream: Upstream,
    imagebuilders: ImagebuilderCache,
    uploads: Uploads,
    sources: Sources,
    workspaces: Workspaces,
    log: Logger,
  ) {
    this.cfg = cfg;
    this.upstream = upstream;
    this.imagebuilders = imagebuilders;
    this.uploads = uploads;
    this.sources = sources;
    this.workspaces = workspaces;
    this.log = log;
    this.buildsDir = path.join(cfg.dataDir, 'builds');
    this.storeDir = path.join(cfg.dataDir, 'store');
  }

  get storeRoot(): string {
    return this.storeDir;
  }

  private jobDir(hash: string): string {
    return path.join(this.buildsDir, hash);
  }

  /** Restores jobs from disk; anything interrupted by the last shutdown is queued again. */
  async load(): Promise<void> {
    await Promise.all([this.buildsDir, this.storeDir].map((d) => mkdir(d, { recursive: true })));

    const restored: Job[] = [];
    for (const name of await readdir(this.buildsDir)) {
      const dir = path.join(this.buildsDir, name);
      let job: Job | undefined;
      try {
        if (HASH_RE.test(name)) job = JSON.parse(await readFile(path.join(dir, 'job.json'), 'utf8')) as Job;
      } catch {
        // unreadable record
      }
      if (!job || job.hash !== name) {
        await removeTree(dir).catch(() => {});
        continue;
      }
      if (job.state === 'done') {
        try {
          await stat(path.join(this.storeDir, name));
        } catch {
          await removeTree(dir).catch(() => {});
          continue;
        }
      }
      restored.push(job);
    }

    restored.sort((a, b) => a.enqueued_at.localeCompare(b.enqueued_at));
    for (const job of restored) {
      if (job.state === 'queued' || job.state === 'running') {
        job.state = 'queued';
        job.stage = 'queued';
        job.detail = 'queued';
        delete job.started_at;
        await removeTree(path.join(this.jobDir(job.hash), 'files')).catch(() => {});
        this.pending.push(job.hash);
      }
      this.jobs.set(job.hash, job);
    }

    // Artifacts without a finished job belong to builds that never completed.
    for (const name of await readdir(this.storeDir)) {
      if (this.jobs.get(name)?.state !== 'done') {
        // Never fatal: what a broken build left behind must not keep the server from starting.
        await removeTree(path.join(this.storeDir, name)).catch((err) =>
          this.log.error({ err, name }, 'could not remove leftover build output'),
        );
      }
    }
    this.pump();
  }

  get(hash: string): Job | undefined {
    return this.jobs.get(hash);
  }

  counts(): { pending: number; running: number } {
    return { pending: this.pending.length, running: this.running.size };
  }

  /** Jobs a client has waiting or running. */
  activeFor(client: string): number {
    let n = 0;
    for (const hash of [...this.pending, ...this.running]) {
      if (this.jobs.get(hash)?.client === client) n++;
    }
    return n;
  }

  /** 1-based position in the queue, 0 once a job has started. */
  position(hash: string): number {
    return this.pending.indexOf(hash) + 1;
  }

  /**
   * Queues a build. If the same build is already queued, running or finished
   * that job is returned instead; a failed one is replaced by a new attempt.
   */
  submit(hash: string, request: BuildRequest, client: string): Job {
    const existing = this.jobs.get(hash);
    if (existing && existing.state !== 'failed') return existing;

    const job: Job = {
      hash,
      request,
      state: 'queued',
      stage: 'queued',
      detail: 'queued',
      client,
      enqueued_at: new Date().toISOString(),
    };
    this.jobs.set(hash, job);
    this.pending.push(hash);
    this.preparing.add(hash);
    void this.resetJobDir(job).then(() => {
      this.preparing.delete(hash);
      this.pump();
    });
    return job;
  }

  private async resetJobDir(job: Job): Promise<void> {
    const dir = this.jobDir(job.hash);
    try {
      await removeTree(dir);
      await mkdir(dir, { recursive: true });
      await this.persist(job);
    } catch (err) {
      this.log.error({ err, hash: job.hash }, 'could not prepare job directory');
    }
  }

  /** Writes a job record. Writes are serialised so the newest state always lands last. */
  private persist(job: Job): Promise<void> {
    const write = this.persistChain.then(async () => {
      const file = path.join(this.jobDir(job.hash), 'job.json');
      const tmp = `${file}.tmp`;
      // The record can hold the first-boot script, which may contain credentials.
      await writeFile(tmp, JSON.stringify(job), { mode: 0o600 });
      await rename(tmp, file);
    });
    this.persistChain = write.catch(() => {});
    return write;
  }

  /** Stops starting builds. Builds killed after this are left to be queued again on the next start. */
  stop(): void {
    this.stopped = true;
  }

  private pump(): void {
    while (!this.stopped && this.running.size < this.cfg.concurrency) {
      const index = this.pending.findIndex((hash) => this.jobs.has(hash) && !this.preparing.has(hash));
      if (index < 0) return;
      const [hash] = this.pending.splice(index, 1) as [string];
      const job = this.jobs.get(hash)!;
      this.running.add(hash);
      void this.execute(job)
        .catch((err) => {
          // execute() deals with a failed build itself; this is the server failing to
          // record one. The job must still end, or it would hold its slot forever.
          this.log.error({ err, hash }, 'build could not be completed');
          if (job.state === 'running' && !this.stopped) {
            job.state = 'failed';
            job.stage = 'failed';
            job.detail = 'The build server hit an internal error';
            job.finished_at = new Date().toISOString();
            delete job.request.defaults;
          }
        })
        .finally(() => {
          this.running.delete(hash);
          this.pump();
        });
    }
  }

  private async setStage(job: Job, stage: Stage): Promise<void> {
    job.stage = stage;
    try {
      await this.persist(job);
    } catch (err) {
      this.log.warn({ err, hash: job.hash }, 'could not record job stage');
    }
  }

  private async execute(job: Job): Promise<void> {
    const dir = this.jobDir(job.hash);
    job.state = 'running';
    job.stage = 'init';
    job.detail = 'started';
    job.started_at = new Date().toISOString();
    await mkdir(dir, { recursive: true });
    const log = new JobLog(dir);
    let failure: unknown;
    try {
      await this.persist(job);
      job.result = await this.build(job, log);
      if (log.failed) throw log.failed;
    } catch (err) {
      failure = err ?? new Error('unknown failure');
    }

    // A build can leave directories behind that the server cannot enter; they must not stop the cleanup.
    for (const leftover of [path.join(dir, 'files'), path.join(this.storeDir, `.tmp-${job.hash}`)]) {
      await removeTree(leftover).catch((err) => this.log.error({ err, leftover }, 'could not remove build leftovers'));
    }
    if (failure !== undefined && job.result !== undefined) {
      // The build itself worked but its log could not be kept: there is no result to serve.
      delete job.result;
      await removeTree(path.join(this.storeDir, job.hash)).catch(() => {});
    }

    if (failure !== undefined && this.stopped) {
      // The server is shutting down and killed the build. The record on disk
      // still says "running", so the next start queues the job again.
      await log.close();
      return;
    }

    if (failure === undefined) {
      job.state = 'done';
      job.stage = 'done';
      job.detail = 'done';
    } else {
      job.state = 'failed';
      job.stage = 'failed';
      if (failure instanceof BuildError) {
        job.detail = failure.message;
      } else {
        job.detail = 'The build server hit an internal error';
        this.log.error({ err: failure, hash: job.hash }, 'build crashed');
      }
      log.write('stderr', `\n${job.detail}\n`);
    }
    job.finished_at = new Date().toISOString();
    // The script is no longer needed and may contain credentials.
    delete job.request.defaults;
    await log.close();
    try {
      await this.persist(job);
    } catch (err) {
      this.log.error({ err, hash: job.hash }, 'could not record job result');
    }
    const seconds = Math.round((Date.parse(job.finished_at) - Date.parse(job.started_at ?? job.finished_at)) / 1000);
    this.log.info(
      { hash: job.hash, state: job.state, target: job.request.target, profile: job.request.profile, seconds },
      'build finished',
    );
    try {
      this.onFinished(job, seconds);
    } catch (err) {
      this.log.warn({ err }, 'could not record build statistics');
    }
  }

  /** Megabytes free on the disk the data directory is on. */
  private async freeMb(): Promise<number> {
    const { bavail, bsize } = await statfs(this.cfg.dataDir);
    return (bavail * bsize) / MB;
  }

  private async make(
    ws: Workspace,
    args: string[],
    log: JobLog,
    deadline: number,
  ): Promise<{ code: number | null; timedOut: boolean; stdout: string; stderr: string }> {
    log.write('stdout', `\n$ make ${args.join(' ')}\n`);
    const captured = { stdout: [] as Buffer[], stderr: [] as Buffer[], bytes: 0 };
    const capture = (kind: 'stdout' | 'stderr') => (chunk: Buffer) => {
      log.write(kind, chunk);
      if (captured.bytes < MAX_CAPTURE_BYTES) {
        captured[kind].push(chunk);
        captured.bytes += chunk.length;
      }
    };
    // A build that is about to fill the disk is stopped: a full disk takes down far more
    // than this one build (other builds, the server's own records, whatever else the
    // machine runs).
    const stop = new AbortController();
    let diskLow = false;
    const watch = setInterval(() => {
      void this.freeMb().then(
        (free) => {
          if (free < this.cfg.minFreeMb / 2 && !diskLow) {
            diskLow = true;
            this.log.error({ freeMb: Math.round(free) }, 'disk almost full; stopping a build');
            stop.abort();
          }
        },
        () => {},
      );
    }, DISK_CHECK_INTERVAL_MS);
    let result;
    try {
      result = await ws.run(['make', ...args], {
        timeoutMs: deadline - Date.now(),
        onStdout: capture('stdout'),
        onStderr: capture('stderr'),
        signal: stop.signal,
      });
    } finally {
      clearInterval(watch);
    }
    if (diskLow) {
      throw new BuildError(
        'The build was stopped because the build server ran low on disk space; try a smaller root partition or fewer image formats, or try again later',
      );
    }
    return {
      ...result,
      stdout: Buffer.concat(captured.stdout).toString('utf8'),
      stderr: Buffer.concat(captured.stderr).toString('utf8'),
    };
  }

  private async build(job: Job, log: JobLog): Promise<BuildResult> {
    const { request, hash } = job;
    const deadline = Date.now() + this.cfg.jobTimeoutSec * 1000;
    const [target, subtarget] = request.target.split('/') as [string, string];

    // Refused up front when the disk could not take it; watched while it runs (see make())
    // because other builds and other software use the same disk.
    const needMb = this.cfg.minFreeMb + Math.ceil((request.rootfs_size_mb ?? 0) * DISK_PER_ROOTFS_MB);
    if ((await this.freeMb()) < needMb) {
      throw new BuildError(
        request.rootfs_size_mb
          ? 'The build server does not have the disk space for a root partition of this size right now; choose a smaller one or try again later'
          : 'The build server is low on disk space; try again later',
      );
    }

    let profiles;
    let lease: ImagebuilderLease;
    try {
      profiles = await this.upstream.profiles(request.version, target, subtarget);
      lease = await this.imagebuilders.acquire(request.version, request.target, () => {
        log.write('stdout', 'Downloading ImageBuilder...\n');
        void this.setStage(job, 'download_imagebuilder');
      });
    } catch (err) {
      if (err instanceof HttpError) throw new BuildError(err.message);
      // The reason is worth telling the requester (a download that failed, a checksum that
      // does not match), but not where things are kept on this server.
      this.log.error({ err, hash }, 'could not prepare the ImageBuilder');
      throw new BuildError(errorMessage(err).replaceAll(this.cfg.dataDir, '(data)'));
    }

    let ws: Workspace | undefined;
    try {
      const profile = Object.hasOwn(profiles.profiles, request.profile) ? profiles.profiles[request.profile] : undefined;
      if (!profile) throw new BuildError(`Unsupported profile: ${request.profile}`);
      ws = await this.workspaces.create(
        hash,
        lease.dir,
        lease.key,
        path.join(this.storeDir, `.tmp-${hash}`),
        path.join(this.jobDir(hash), 'files'),
      );
      const result = await this.assemble(job, log, deadline, lease, ws, profiles, profile);
      // Only what a successful build fetched goes into the shared cache.
      await this.workspaces.harvest(ws).catch((err) => this.log.warn({ err }, 'could not update the package cache'));
      return result;
    } finally {
      lease.release();
      if (ws) await this.workspaces.destroy(ws).catch((err) => this.log.warn({ err }, 'could not remove workspace'));
    }
  }

  /** Explains a failed make run, and empties the package cache if one of its entries was bad. */
  private async failure(ws: Workspace, stderr: string, extras: boolean, fallback: string): Promise<BuildError> {
    if (/file integrity error|sha256sum mismatch|Checksum or size mismatch|md5sum mismatch/i.test(stderr)) {
      this.log.warn({ cache: ws.cacheKey }, 'a cached package failed verification; emptying the package cache');
      await this.workspaces.purge(ws.cacheKey).catch(() => {});
      return new BuildError('A downloaded package was damaged; please try again');
    }
    if (/is too big|out of space/.test(stderr)) {
      return new BuildError(
        'The firmware does not fit: remove some packages, or increase the root partition size if the device has one',
      );
    }
    const reason = packageError(stderr) ?? fallback;
    // A feed whose signature does not verify is ignored by the package manager, so its packages look missing.
    const unverified = extras && /Signature check failed|UNTRUSTED signature/.test(stderr);
    return new BuildError(unverified ? `${reason} (a package feed failed signature verification)` : reason);
  }

  private async assemble(
    job: Job,
    log: JobLog,
    deadline: number,
    lease: ImagebuilderLease,
    ws: Workspace,
    profiles: ProfilesJson,
    profile: ProfileInfo,
  ): Promise<BuildResult> {
    const { request, hash } = job;

    const extras = this.sources.configured
      ? await this.sources.prepare({ version: request.version, target: request.target, arch: profiles.arch_packages })
      : undefined;
    const notes = await this.imagebuilders.configure(request.version, lease.dir, ws.layer, request.image, extras);
    for (const note of [...(extras?.notes ?? []), ...notes]) log.write('stdout', `${note}\n`);
    await this.workspaces.seed(ws, formatFor(request.version) === 'apk' ? 'link' : 'copy');

    const overlay = path.join(this.jobDir(hash), 'files');
    let hasOverlay = false;
    if (request.files_id) {
      const source = this.uploads.contentDir(request.files_id);
      const copied = await run('cp', ['-a', `${source}/.`, overlay], {
        cwd: this.cfg.dataDir,
        env: { PATH: CLEAN_PATH },
        timeoutMs: 120_000,
      }).catch(() => ({ code: 1 }));
      if (copied.code !== 0) throw new BuildError('The uploaded file package is no longer available; upload it again');
      hasOverlay = true;
    }
    if (request.defaults) {
      await writeInside(overlay, ['etc', 'uci-defaults', '99-fwgen-defaults'], request.defaults);
      hasOverlay = true;
    }

    const packages = resolvePackages(request, profiles.default_packages ?? [], profile.device_packages ?? []);
    const selection = [`PROFILE=${request.profile}`, `PACKAGES=${packages.join(' ')}`];

    await this.setStage(job, 'validate_manifest');
    const manifestRun = await this.make(ws, ['manifest', ...selection], log, deadline);
    if (manifestRun.timedOut) throw new BuildError('The build timed out');
    if (manifestRun.code !== 0) {
      throw await this.failure(
        ws,
        manifestRun.stderr,
        extras !== undefined,
        'The package selection could not be resolved; see the build log',
      );
    }

    const binDir = path.join(this.storeDir, `.tmp-${hash}`);
    const imageArgs = ['image', ...selection, `BIN_DIR=${ws.outPath}`];
    if (hasOverlay) imageArgs.push(`FILES=${ws.filesPath}`);
    if (request.rootfs_size_mb) imageArgs.push(`ROOTFS_PARTSIZE=${request.rootfs_size_mb}`);

    await this.setStage(job, 'building_image');
    const imageRun = await this.make(ws, imageArgs, log, deadline);
    if (imageRun.timedOut) throw new BuildError('The build timed out');
    if (imageRun.code !== 0) {
      throw await this.failure(ws, imageRun.stderr, extras !== undefined, 'The image build failed; see the build log');
    }

    await keepPlainFiles(binDir);
    let produced: {
      profiles?: Record<string, { images?: ProfileImage[]; titles?: Record<string, string>[] }>;
      target?: string;
      version_code?: string;
      version_number?: string;
    };
    try {
      produced = JSON.parse(await readFile(path.join(binDir, 'profiles.json'), 'utf8'));
    } catch {
      throw new BuildError('The build finished but produced no images for this profile');
    }
    const built = produced.profiles?.[request.profile];
    const images: ProfileImage[] = [];
    for (const image of built?.images ?? []) {
      if (typeof image.name !== 'string' || path.basename(image.name) !== image.name) continue;
      let size: number;
      try {
        // A link here would let a build publish any file the server can read.
        const info = await lstat(path.join(binDir, image.name));
        if (!info.isFile()) continue;
        size = info.size;
      } catch {
        continue;
      }
      images.push({
        name: image.name,
        type: String(image.type ?? ''),
        filesystem: image.filesystem,
        sha256: image.sha256,
        size,
      });
    }
    if (images.length === 0) throw new BuildError('The build finished but produced no images for this profile');

    const storeBytes = await directorySize(binDir);
    const finalDir = path.join(this.storeDir, hash);
    await removeTree(finalDir);
    await rename(binDir, finalDir);

    return {
      build_at: new Date().toISOString(),
      id: request.profile,
      target: produced.target ?? request.target,
      version_number: produced.version_number ?? request.version,
      version_code: produced.version_code ?? profiles.version_code,
      titles: built?.titles ?? profile.titles ?? [],
      images,
      manifest: parseManifest(manifestRun.stdout),
      build_cmd: ['make', ...imageArgs.map((a) => a.replace(this.cfg.dataDir, ''))],
      store_bytes: storeBytes,
    };
  }

  private expiresAt(job: Job): number {
    const finished = Date.parse(job.finished_at ?? job.enqueued_at);
    return job.state === 'done'
      ? finished + this.cfg.resultTtlHours * 3_600_000
      : finished + this.cfg.failureTtlMinutes * 60_000;
  }

  /** The API representation of a job; its `status` is also the HTTP status to send. */
  async describe(job: Job): Promise<Record<string, unknown> & { status: number }> {
    const base = { request_hash: job.hash, enqueued_at: job.enqueued_at };
    if (job.state === 'queued') {
      return {
        status: 202,
        detail: 'queued',
        imagebuilder_status: 'queued',
        queue_position: this.position(job.hash),
        ...base,
      };
    }
    if (job.state === 'running') {
      return { status: 202, detail: 'started', imagebuilder_status: job.stage, queue_position: 0, ...base };
    }
    const dir = this.jobDir(job.hash);
    const [stdout, stderr] = await Promise.all([
      readTail(path.join(dir, 'stdout.log'), RESPONSE_LOG_BYTES),
      readTail(path.join(dir, 'stderr.log'), RESPONSE_LOG_BYTES),
    ]);
    if (job.state === 'failed' || !job.result) {
      return { status: 500, detail: job.detail, imagebuilder_status: 'failed', ...base, stdout, stderr };
    }
    const { store_bytes: _storeBytes, ...result } = job.result;
    return {
      status: 200,
      detail: 'done',
      imagebuilder_status: 'done',
      ...base,
      bin_dir: job.hash,
      expires_at: new Date(this.expiresAt(job)).toISOString(),
      ...result,
      stdout,
      stderr,
    };
  }

  /** Reads the next piece of a job's combined log, cut at a line boundary. */
  async readLog(
    job: Job,
    offset: number,
  ): Promise<{ offset: number; next_offset: number; text: string; done: boolean }> {
    const finished = job.state === 'done' || job.state === 'failed';
    let handle;
    try {
      handle = await open(path.join(this.jobDir(job.hash), 'build.log'), 'r');
    } catch {
      return { offset, next_offset: offset, text: '', done: finished };
    }
    try {
      const { size } = await handle.stat();
      const start = Math.min(offset, size);
      const buf = Buffer.alloc(Math.min(LOG_CHUNK_BYTES, size - start));
      await handle.read(buf, 0, buf.length, start);
      let length = buf.length;
      const atEnd = start + length >= size;
      if (!atEnd || !finished) {
        // Hold back a trailing partial line so multi-byte characters are never split.
        const newline = buf.lastIndexOf(0x0a);
        if (newline >= 0) length = newline + 1;
        else if (!atEnd) length = buf.length;
        else length = 0;
      }
      const next = start + length;
      return {
        offset: start,
        next_offset: next,
        text: buf.subarray(0, length).toString('utf8'),
        done: finished && next >= size,
      };
    } finally {
      await handle.close();
    }
  }

  private async remove(hash: string): Promise<void> {
    this.jobs.delete(hash);
    for (const dir of [this.jobDir(hash), path.join(this.storeDir, hash)]) {
      await removeTree(dir).catch((err) => this.log.error({ err, dir }, 'could not remove an expired build'));
    }
  }

  /** Expires old jobs, enforces the artifact store budget, and prunes caches. */
  async cleanup(): Promise<void> {
    const now = Date.now();
    const finished = [...this.jobs.values()].filter((j) => j.state === 'done' || j.state === 'failed');
    for (const job of finished) {
      if (this.expiresAt(job) <= now) await this.remove(job.hash);
    }

    const done = [...this.jobs.values()]
      .filter((j) => j.state === 'done')
      .sort((a, b) => (a.finished_at ?? '').localeCompare(b.finished_at ?? ''));
    let total = done.reduce((sum, j) => sum + (j.result?.store_bytes ?? 0), 0);
    const budget = this.cfg.maxStoreGb * 1024 ** 3;
    for (const job of done) {
      if (total <= budget) break;
      total -= job.result?.store_bytes ?? 0;
      await this.remove(job.hash);
    }

    const referenced = new Set<string>();
    for (const hash of [...this.pending, ...this.running]) {
      const id = this.jobs.get(hash)?.request.files_id;
      if (id) referenced.add(id);
    }
    await this.uploads.prune(referenced);

    await this.imagebuilders.prune();
  }
}
