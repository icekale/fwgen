import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, readdir, rename, rm, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.ts';
import { CLEAN_PATH, type RunOptions, type RunResult, run } from './run.ts';
import { SANDBOX_PATH, Sandbox } from './sandbox.ts';

/**
 * A build's private working copy of an ImageBuilder.
 *
 * With the sandbox on, the copy is an overlay: the pristine ImageBuilder
 * underneath, read-only, and an empty layer on top that receives everything
 * the build writes. Without it, the ImageBuilder is copied in full.
 */
export interface Workspace {
  /** Where the server puts files that should replace or add to the ImageBuilder's. */
  layer: string;
  /** Paths as the build sees them, for make's command line. */
  outPath: string;
  filesPath: string;
  /** Runs a command in the ImageBuilder directory. */
  run(command: string[], opts: Pick<RunOptions, 'timeoutMs' | 'onStdout' | 'onStderr' | 'signal'>): Promise<RunResult>;
  base: string;
  /** Where the build finds the shared package cache, and which cache that is. */
  cachePath: string;
  cacheKey: string;
}

const BUILD_ENV = { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC' };
const PROBE_TIMEOUT_MS = 20_000;
const COPY_TIMEOUT_MS = 10 * 60_000;
/**
 * Package cache entries are plain package files with unremarkable names. Package
 * indexes stay out of the shared cache: every build fetches its own, so one build
 * cannot hand a stale index to the next.
 */
const CACHE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+~-]*\.(apk|ipk)$/;

/** Deletes a tree even if a build left directories it cannot enter. */
export async function removeTree(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    await run('chmod', ['-R', 'u+rwX', dir], { cwd: '/', env: { PATH: CLEAN_PATH }, timeoutMs: 120_000 }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

/** The size of a regular file; undefined for anything else, links included. */
async function fileSize(file: string): Promise<number | undefined> {
  try {
    const info = await lstat(file);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile();
  } catch {
    return false;
  }
}

export class Workspaces {
  private cfg: Config;
  private root: string;
  private cacheRoot: string;
  private sandbox: Sandbox | undefined;

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.root = path.join(cfg.dataDir, 'work');
    this.cacheRoot = path.join(cfg.dataDir, 'pkgcache');
    if (cfg.sandbox) this.sandbox = new Sandbox(cfg.bwrapPath, path.join(cfg.dataDir, 'sandbox'));
  }

  get sandboxed(): boolean {
    return this.sandbox !== undefined;
  }

  /** Clears what an earlier run left behind and checks that the sandbox works on this host. */
  async init(): Promise<void> {
    await removeTree(this.root);
    await mkdir(this.root, { recursive: true });
    await mkdir(this.cacheRoot, { recursive: true });
    if (!this.sandbox) return;

    const probe = path.join(this.root, '.probe');
    for (const d of ['lower', 'upper', 'work']) await mkdir(path.join(probe, d), { recursive: true });
    let stderr = '';
    let failure = '';
    try {
      const cmd = this.sandbox.wrap(
        {
          overlay: {
            lower: path.join(probe, 'lower'),
            upper: path.join(probe, 'upper'),
            work: path.join(probe, 'work'),
            target: '/build/ib',
          },
          mounts: [],
          cwd: '/build/ib',
          env: { PATH: SANDBOX_PATH },
        },
        ['sh', '-c', 'echo ok > probe'],
      );
      const result = await run(cmd.command, cmd.args, {
        cwd: '/',
        env: {},
        timeoutMs: PROBE_TIMEOUT_MS,
        fd3: cmd.fd3,
        onStderr: (chunk) => (stderr += chunk.toString('utf8')),
      });
      if (result.code !== 0) failure = stderr.trim() || `exit code ${result.code}`;
      else if (!(await isFile(path.join(probe, 'upper', 'probe')))) failure = 'the overlay did not capture writes';
    } catch (err) {
      failure = (err as NodeJS.ErrnoException).code === 'ENOENT' ? `${this.cfg.bwrapPath} is not installed` : String(err);
    }
    await removeTree(probe);
    if (failure) {
      throw new Error(
        `The build sandbox does not work on this host: ${failure}\n` +
          'Builds run inside bubblewrap (version 0.11 or newer) and need unprivileged user namespaces and overlay mounts. ' +
          'In Docker, the container must be allowed to create them: see docs/deploy.md. ' +
          'To run builds without isolation, set FWGEN_SANDBOX=off.',
      );
    }
  }

  /**
   * Sets up the working copy for one build.
   *
   * @param id       names the workspace; the build's hash
   * @param pristine the ImageBuilder as shipped
   * @param cacheKey names the package cache to share with other builds of this ImageBuilder
   * @param outDir   host directory that receives the images
   * @param filesDir host directory of files to overlay onto the firmware
   */
  async create(id: string, pristine: string, cacheKey: string, outDir: string, filesDir: string, signal?: AbortSignal): Promise<Workspace> {
    const base = path.join(this.root, id);
    await removeTree(base);
    await mkdir(base, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await mkdir(filesDir, { recursive: true });
    const home = path.join(base, 'home');
    await mkdir(home);
    const cache = this.cacheDir(cacheKey);
    await mkdir(cache, { recursive: true });

    if (this.sandbox) {
      const sandbox = this.sandbox;
      const layer = path.join(base, 'upper');
      await mkdir(layer);
      await mkdir(path.join(base, 'work'));
      const spec = {
        overlay: { lower: pristine, upper: layer, work: path.join(base, 'work'), target: '/build/ib' },
        mounts: [
          { source: outDir, target: '/build/out', writable: true },
          { source: filesDir, target: '/build/files' },
          { source: home, target: '/build/home', writable: true },
          // Read-only: a build can use cached packages but not alter them.
          { source: cache, target: '/build/cache' },
        ],
        cwd: '/build/ib',
        env: { PATH: SANDBOX_PATH, HOME: '/build/home', ...BUILD_ENV },
      };
      return {
        layer,
        outPath: '/build/out',
        filesPath: '/build/files',
        base,
        cachePath: '/build/cache',
        cacheKey,
        run: (command, opts) => {
          const cmd = sandbox.wrap(spec, command);
          return run(cmd.command, cmd.args, { cwd: '/', env: {}, fd3: cmd.fd3, ...opts });
        },
      };
    }

    // No sandbox: a full copy, cheap only on filesystems that can share blocks.
    const layer = path.join(base, 'ib');
    try {
      const copied = await run('cp', ['-a', '--reflink=auto', pristine, layer], {
        cwd: '/',
        env: { PATH: CLEAN_PATH },
        timeoutMs: COPY_TIMEOUT_MS,
        signal,
      });
      if (copied.code !== 0) throw new Error('could not copy the ImageBuilder');
    } catch (error) {
      await removeTree(base);
      throw error;
    }
    return {
      layer,
      outPath: outDir,
      filesPath: filesDir,
      base,
      cachePath: cache,
      cacheKey,
      run: (command, opts) =>
        run(command[0]!, command.slice(1), { cwd: layer, env: { PATH: CLEAN_PATH, HOME: home, ...BUILD_ENV }, ...opts }),
    };
  }

  async destroy(ws: Workspace): Promise<void> {
    await removeTree(ws.base);
  }

  private cacheDir(key: string): string {
    return path.join(this.cacheRoot, key);
  }

  /**
   * Fills the build's download directory with the packages earlier builds for
   * the same ImageBuilder fetched: as links into the read-only cache where the
   * package manager follows them (apk does), as copies where it does not (opkg
   * downloads again rather than use a linked file).
   */
  async seed(ws: Workspace, how: 'link' | 'copy', signal?: AbortSignal): Promise<void> {
    const dl = path.join(ws.layer, 'dl');
    await mkdir(dl, { recursive: true });
    let names: string[];
    try {
      names = await readdir(this.cacheDir(ws.cacheKey));
    } catch {
      return;
    }
    for (const name of names) {
      signal?.throwIfAborted();
      if (!CACHE_NAME_RE.test(name)) continue;
      if (how === 'link') {
        await symlink(path.posix.join(ws.cachePath, name), path.join(dl, name)).catch(() => {});
      } else {
        await copyFile(path.join(this.cacheDir(ws.cacheKey), name), path.join(dl, name), constants.COPYFILE_FICLONE).catch(() => {});
      }
    }
  }

  /**
   * Takes what a build downloaded into the shared package cache.
   *
   * The package managers check every cached package against the signed index
   * before using it, so a bad entry cannot end up in a firmware; it can only
   * make later builds fail, and the cache is emptied when that happens.
   */
  async harvest(ws: Workspace, signal?: AbortSignal): Promise<number> {
    const dl = path.join(ws.layer, 'dl');
    const cache = this.cacheDir(ws.cacheKey);
    await mkdir(cache, { recursive: true });
    let added = 0;
    let names: string[] = [];
    try {
      // The build owns this directory and may have swapped it for a link to somewhere
      // else on the server; only a real directory is read.
      if ((await lstat(dl)).isDirectory()) names = await readdir(dl);
    } catch {
      // the build never got as far as downloading
    }
    for (const name of names) {
      signal?.throwIfAborted();
      if (!CACHE_NAME_RE.test(name)) continue;
      const file = path.join(dl, name);
      const size = await fileSize(file);
      // Links are what came from the cache; so is a file the cache already has at that size.
      if (size === undefined || size === (await fileSize(path.join(cache, name)))) continue;
      const tmp = path.join(cache, `.${name}.${process.pid}.tmp`);
      try {
        await unlink(tmp).catch(() => {});
        await link(file, tmp);
        await chmod(tmp, 0o644);
        await rename(tmp, path.join(cache, name));
        added++;
      } catch {
        await unlink(tmp).catch(() => {});
      }
    }
    return added;
  }

  /** Empties a package cache, for when one of its entries turned out to be bad. */
  async purge(key: string): Promise<void> {
    await removeTree(this.cacheDir(key));
  }
}
