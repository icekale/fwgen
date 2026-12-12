import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Config } from './config.ts';
import { HttpError, errorMessage } from './errors.ts';
import { parseApkDetails, parseOpkgDetails, toSizeIndex, type PackageDetails } from './pkgindex.ts';

export const RELEASE_RE = /^\d+\.\d+\.\d+$/;
/** "SNAPSHOT" is the development branch; "25.12-SNAPSHOT" is the tip of a release branch. */
export const SNAPSHOT_RE = /^(\d+\.\d+-)?SNAPSHOT$/;
export const TARGET_PART_RE = /^[a-z0-9_]+$/;

/**
 * usign keys ImmortalWrt signs its checksum lists with, from
 * https://github.com/immortalwrt/keyring (directory `usign`).
 */
const BUILTIN_KEYS = [
  // 24.10 release builds
  'RWQ/2QEfNAtQ3csOLH+4IytQyH3e+wOAn0rLo0iTGG5f7FTw/hfzfwVM',
  // 25.12 release builds
  'RWRGejXBTX+8XLYq8lHqqiiqkeAmXhfP0JxEleqViajPTJ8d/PVqQsDT',
  // snapshot builds
  'RWSOrVQgxABbDRrln8TtawCuHdpsk60tVVmpx1bNcAou1MGhIZZ2ueW6',
];

const MINUTE = 60_000;
const VERSIONS_TTL = 10 * MINUTE;
const RELEASE_TTL = 6 * 60 * MINUTE;
const SNAPSHOT_TTL = 30 * MINUTE;
const FETCH_TIMEOUT_MS = 45_000;
const MAX_BODY_BYTES = 48 * 1024 * 1024;
const MAX_MEMO_ENTRIES = 64;
const PROBE_TIMEOUT_MS = 8_000;

export interface PackageIndex {
  architecture: string;
  packages: Record<string, string>;
}

export interface ProbeResult {
  url: string;
  ok: boolean;
  ms: number;
  newest: string;
}

export interface ProfileImage {
  name: string;
  type: string;
  filesystem?: string;
  sha256?: string;
  size?: number;
}

export interface ProfileInfo {
  device_packages?: string[];
  image_prefix?: string;
  images?: ProfileImage[];
  titles?: Record<string, string>[];
  supported_devices?: string[];
}

export interface ProfilesJson {
  arch_packages: string;
  default_packages: string[];
  linux_kernel?: { version: string; release: string; vermagic: string };
  profiles: Record<string, ProfileInfo>;
  target: string;
  version_code: string;
  version_number: string;
}

export interface ImagebuilderInfo {
  name: string;
  sha256: string;
  url: string;
}

interface Memo<T> {
  value: Promise<T>;
  expires: number;
}

export function isSnapshot(version: string): boolean {
  return SNAPSHOT_RE.test(version);
}

export function isVersion(version: string): boolean {
  return RELEASE_RE.test(version) || SNAPSHOT_RE.test(version);
}

/** "25.12" for 25.12.2 and 25.12-SNAPSHOT; "snapshot" for the development branch. */
export function seriesOf(version: string): string {
  const m = /^(\d+\.\d+)[.-]/.exec(version);
  return m ? m[1]! : 'snapshot';
}

/** Whether a release uses apk (25.12 and later, and snapshots) rather than opkg. */
export function usesApk(version: string): boolean {
  const series = seriesOf(version);
  if (series === 'snapshot') return true;
  const [major = 0, minor = 0] = series.split('.').map(Number);
  return major > 25 || (major === 25 && minor >= 12);
}

/** Where a version lives on the download server. */
export function releasePath(version: string): string {
  return version === 'SNAPSHOT' ? 'snapshots' : `releases/${version}`;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Decodes a usign public key or signature: "Ed", an 8-byte key id, then the key or signature itself. */
function usignBlob(text: string, payloadLength: number): { keyId: string; payload: Buffer } | undefined {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('untrusted comment:'))[0];
  if (!line || !/^[A-Za-z0-9+/]+=*$/.test(line)) return undefined;
  const raw = Buffer.from(line, 'base64');
  if (raw.length !== 10 + payloadLength || raw.subarray(0, 2).toString('latin1') !== 'Ed') return undefined;
  return { keyId: raw.subarray(2, 10).toString('hex'), payload: raw.subarray(10) };
}

/** Checks usign signatures against a fixed set of public keys. */
export class SignatureVerifier {
  private keys = new Map<string, ReturnType<typeof createPublicKey>>();

  constructor(publicKeys: string[]) {
    for (const text of publicKeys) {
      const key = usignBlob(text, 32);
      if (!key) throw new Error('not a usign public key');
      // An Ed25519 public key wrapped in the fixed SubjectPublicKeyInfo header.
      const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.payload]);
      this.keys.set(key.keyId, createPublicKey({ key: der, format: 'der', type: 'spki' }));
    }
  }

  /** Returns nothing when `signature` is a valid signature of `message`; otherwise says why not. */
  check(message: Buffer, signature: string): string | undefined {
    const sig = usignBlob(signature, 64);
    if (!sig) return 'the signature file is malformed';
    const key = this.keys.get(sig.keyId);
    if (!key) return `it is signed with a key this server does not know (${sig.keyId})`;
    return verify(null, message, key, sig.payload) ? undefined : 'the signature does not match';
  }
}

/** Fetches and caches release metadata from the ImmortalWrt download server. */
export class Upstream {
  private cfg: Config;
  private cacheDir: string;
  private inflight = new Map<string, Promise<Buffer>>();
  private memo = new Map<string, Memo<unknown>>();
  private fetchImpl: typeof fetch;
  private base: string;
  private verifier: SignatureVerifier | undefined;

  constructor(cfg: Config, fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    this.cacheDir = path.join(cfg.dataDir, 'cache');
    this.fetchImpl = fetchImpl;
    this.base = cfg.upstreamUrls[0]!;
    this.verifier = cfg.verifySignatures ? new SignatureVerifier([...BUILTIN_KEYS, ...cfg.upstreamKeys]) : undefined;
  }

  /** The download server currently in use. */
  get baseUrl(): string {
    return this.base;
  }

  private async probe(url: string): Promise<ProbeResult> {
    const started = Date.now();
    try {
      const res = await this.fetchImpl(`${url}/.versions.json`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        headers: { 'user-agent': 'fwgen' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { versions_list?: unknown };
      const versions = (Array.isArray(body.versions_list) ? body.versions_list : [])
        .filter((v): v is string => typeof v === 'string' && RELEASE_RE.test(v))
        .sort((a, b) => compareVersions(b, a));
      if (versions.length === 0) throw new Error('no versions listed');
      return { url, ok: true, ms: Date.now() - started, newest: versions[0]! };
    } catch {
      return { url, ok: false, ms: Date.now() - started, newest: '' };
    }
  }

  /**
   * Chooses among the configured download servers: of those that respond and
   * carry the newest release any of them has, the one that answered fastest.
   * Keeps the current choice when none responds. Does nothing with a single server.
   */
  async select(): Promise<ProbeResult[]> {
    const candidates = this.cfg.upstreamUrls;
    if (candidates.length < 2) return [];
    const results = await Promise.all(candidates.map((url) => this.probe(url)));
    const working = results.filter((r) => r.ok);
    if (working.length === 0) return results;
    const newest = working.map((r) => r.newest).sort((a, b) => compareVersions(b, a))[0]!;
    const best = working.filter((r) => r.newest === newest).sort((a, b) => a.ms - b.ms)[0]!;
    // Stay put unless the current server is out or clearly slower.
    const current = working.find((r) => r.url === this.base && r.newest === newest);
    if (!current || current.ms > best.ms * 2 + 100) this.base = best.url;
    return results;
  }

  /**
   * The download server to use for a version. Mirrors often carry releases
   * only, so for a snapshot the servers are asked in turn which one has it.
   */
  async baseUrlFor(version: string): Promise<string> {
    if (!isSnapshot(version) || this.cfg.upstreamUrls.length < 2) return this.base;
    return this.memoize(`base:${version}`, SNAPSHOT_TTL, async () => {
      const candidates = [this.base, ...this.cfg.upstreamUrls.filter((u) => u !== this.base)];
      for (const url of candidates) {
        try {
          const res = await this.fetchImpl(`${url}/${releasePath(version)}/.overview.json`, {
            method: 'HEAD',
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            headers: { 'user-agent': 'fwgen' },
          });
          if (res.ok) return url;
        } catch {
          // try the next one
        }
      }
      return this.base;
    });
  }

  /** The version a path on the download server belongs to, if it is a snapshot's. */
  private snapshotOf(relPath: string): string | undefined {
    if (relPath.startsWith('snapshots/')) return 'SNAPSHOT';
    const m = /^releases\/(\d+\.\d+-SNAPSHOT)\//.exec(relPath);
    return m ? m[1] : undefined;
  }

  private ttl(version: string): number {
    return isSnapshot(version) ? SNAPSHOT_TTL : RELEASE_TTL;
  }

  /**
   * Returns the body of an upstream file, from the disk cache while it is
   * fresh. A stale copy is served if upstream is unreachable. With `fresh`
   * the cache is bypassed.
   */
  private async bytes(relPath: string, ttlMs: number, fresh = false): Promise<Buffer> {
    const snapshot = this.snapshotOf(relPath);
    const url = `${snapshot ? await this.baseUrlFor(snapshot) : this.base}/${relPath}`;
    // Keyed by path, not server: every configured server mirrors the same files.
    const file = path.join(this.cacheDir, createHash('sha256').update(relPath).digest('hex'));

    let cachedAt = 0;
    try {
      cachedAt = (await stat(file)).mtimeMs;
    } catch {
      // not cached yet
    }
    if (!fresh && cachedAt > 0 && Date.now() - cachedAt < ttlMs) return readFile(file);

    const pending = this.inflight.get(relPath);
    if (pending) return pending;

    const request = (async () => {
      try {
        const res = await this.fetchImpl(url, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { 'user-agent': 'fwgen' },
        });
        if (res.status === 404) throw new HttpError(404, `Not found upstream: ${relPath}`);
        if (!res.ok) throw new Error(`upstream responded ${res.status} for ${relPath}`);
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length > MAX_BODY_BYTES) throw new Error(`upstream file too large: ${relPath}`);
        await mkdir(this.cacheDir, { recursive: true });
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, body);
        await rename(tmp, file);
        return body;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (cachedAt > 0 && !fresh) return readFile(file);
        throw new HttpError(502, `Could not reach the ImmortalWrt download server: ${errorMessage(err)}`);
      } finally {
        this.inflight.delete(relPath);
      }
    })();
    this.inflight.set(relPath, request);
    return request;
  }

  private async text(relPath: string, ttlMs: number): Promise<string> {
    return (await this.bytes(relPath, ttlMs)).toString('utf8');
  }

  private async json<T>(relPath: string, ttlMs: number): Promise<T> {
    const body = await this.text(relPath, ttlMs);
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new HttpError(502, `Upstream returned invalid JSON for ${relPath}`);
    }
  }

  /** Memoises a derived value in memory so repeated requests skip the JSON work. */
  private memoize<T>(key: string, ttlMs: number, compute: () => Promise<T>): Promise<T> {
    const hit = this.memo.get(key) as Memo<T> | undefined;
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = compute();
    this.memo.set(key, { value, expires: Date.now() + ttlMs });
    value.catch(() => {
      if (this.memo.get(key)?.value === value) this.memo.delete(key);
    });
    if (this.memo.size > MAX_MEMO_ENTRIES) {
      const oldest = this.memo.keys().next().value;
      if (oldest !== undefined) this.memo.delete(oldest);
    }
    return value;
  }

  async versions(): Promise<{ versions: string[]; defaultVersion: string }> {
    return this.memoize('versions', VERSIONS_TTL, async () => {
      const raw = await this.json<{ stable_version?: string; versions_list?: string[] }>(
        '.versions.json',
        VERSIONS_TTL,
      );
      const releases = (raw.versions_list ?? [])
        .filter((v) => RELEASE_RE.test(v) && compareVersions(v, this.cfg.minVersion) >= 0)
        .sort((a, b) => compareVersions(b, a));
      if (releases.length === 0) throw new HttpError(502, 'Upstream lists no supported versions');
      const stable = raw.stable_version ?? '';
      const versions = [...releases];
      if (this.cfg.snapshots) {
        // Release branches newest first, then the development branch.
        for (const series of new Set(releases.map(seriesOf))) versions.push(`${series}-SNAPSHOT`);
        versions.push('SNAPSHOT');
      }
      return { versions, defaultVersion: releases.includes(stable) ? stable : releases[0]! };
    });
  }

  async assertVersion(version: string): Promise<void> {
    if (!isVersion(version)) throw new HttpError(400, `Invalid version: ${version}`);
    const { versions } = await this.versions();
    if (!versions.includes(version)) throw new HttpError(400, `Unsupported version: ${version}`);
  }

  /** Raw `.overview.json` text (the device list) for a release. */
  async overviewText(version: string): Promise<string> {
    await this.assertVersion(version);
    return this.text(`${releasePath(version)}/.overview.json`, this.ttl(version));
  }

  private async targets(version: string): Promise<Set<string>> {
    return this.memoize(`targets:${version}`, this.ttl(version), async () => {
      const overview = JSON.parse(await this.overviewText(version)) as { profiles?: { target?: string }[] };
      return new Set((overview.profiles ?? []).map((p) => p.target ?? ''));
    });
  }

  /** Rejects targets the release does not have, before asking upstream about them. */
  async assertTarget(version: string, target: string, subtarget: string): Promise<void> {
    await this.assertVersion(version);
    if (!TARGET_PART_RE.test(target) || !TARGET_PART_RE.test(subtarget)) {
      throw new HttpError(400, `Invalid target: ${target}/${subtarget}`);
    }
    if (!(await this.targets(version)).has(`${target}/${subtarget}`)) {
      throw new HttpError(400, `Unsupported target for ${version}: ${target}/${subtarget}`);
    }
  }

  /**
   * The checksum list of a target, name → sha256. With signature checking on,
   * the list is only returned if upstream's signature on it verifies.
   */
  private async checksums(version: string, target: string, subtarget: string, fresh = false): Promise<Map<string, string>> {
    const dir = `${releasePath(version)}/targets/${target}/${subtarget}`;
    const load = async () => {
      const ttl = this.ttl(version);
      const sums = await this.bytes(`${dir}/sha256sums`, ttl, fresh);
      if (this.verifier) {
        let signature: Buffer;
        try {
          signature = await this.bytes(`${dir}/sha256sums.sig`, ttl, fresh);
        } catch (err) {
          if (err instanceof HttpError && err.status === 404) {
            throw new HttpError(502, `The checksum list for ${version} ${target}/${subtarget} is not signed`);
          }
          throw err;
        }
        const problem = this.verifier.check(sums, signature.toString('utf8'));
        if (problem) {
          throw new HttpError(502, `The checksum list for ${version} ${target}/${subtarget} cannot be trusted: ${problem}`);
        }
      }
      const map = new Map<string, string>();
      for (const line of sums.toString('utf8').split('\n')) {
        const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
        if (m) map.set(m[2]!, m[1]!);
      }
      return map;
    };
    if (fresh) return load();
    return this.memoize(`sums:${version}:${target}/${subtarget}`, this.ttl(version), async () => {
      try {
        return await load();
      } catch (err) {
        // The list and its signature may have been cached on either side of an upstream rebuild.
        if (err instanceof HttpError && err.status === 502 && /cannot be trusted/.test(err.message)) {
          return this.checksums(version, target, subtarget, true);
        }
        throw err;
      }
    });
  }

  /** `profiles.json` of a target, checked against the checksum list. */
  async profilesText(version: string, target: string, subtarget: string): Promise<string> {
    await this.assertTarget(version, target, subtarget);
    const rel = `${releasePath(version)}/targets/${target}/${subtarget}/profiles.json`;
    const ttl = this.ttl(version);
    let body = await this.bytes(rel, ttl);
    if (!this.verifier) return body.toString('utf8');

    const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    let expected = (await this.checksums(version, target, subtarget)).get('profiles.json');
    if (expected !== digest(body)) {
      // Snapshots are rebuilt daily: fetch both again in case the cache straddles a rebuild.
      this.memo.delete(`sums:${version}:${target}/${subtarget}`);
      expected = (await this.checksums(version, target, subtarget, true)).get('profiles.json');
      body = await this.bytes(rel, ttl, true);
    }
    if (expected === undefined) throw new HttpError(502, `Upstream publishes no checksum for ${rel}`);
    if (expected !== digest(body)) throw new HttpError(502, `Checksum mismatch for ${rel}`);
    return body.toString('utf8');
  }

  async profiles(version: string, target: string, subtarget: string): Promise<ProfilesJson> {
    return this.memoize(`profiles:${version}:${target}/${subtarget}`, this.ttl(version), async () => {
      const text = await this.profilesText(version, target, subtarget);
      const parsed = JSON.parse(text) as ProfilesJson;
      if (typeof parsed.arch_packages !== 'string' || typeof parsed.profiles !== 'object') {
        throw new HttpError(502, 'Upstream profiles.json has an unexpected shape');
      }
      return parsed;
    });
  }

  /** Serialised `{architecture, packages}` merged from every package index of a target. */
  async packagesText(version: string, target: string, subtarget: string): Promise<string> {
    return this.memoize(`packagesText:${version}:${target}/${subtarget}`, this.ttl(version), async () =>
      JSON.stringify(await this.packageIndex(version, target, subtarget)),
    );
  }

  /** Package names and versions merged from every official package index of a target. */
  async packageIndex(version: string, target: string, subtarget: string): Promise<PackageIndex> {
    return this.memoize(`packages:${version}:${target}/${subtarget}`, this.ttl(version), async () => {
      const profiles = await this.profiles(version, target, subtarget);
      const arch = profiles.arch_packages;
      if (!/^[A-Za-z0-9_.+-]+$/.test(arch)) throw new HttpError(502, 'Upstream reports an invalid architecture');

      const ttl = this.ttl(version);
      const sources = this.indexDirs(version, target, subtarget, profiles).map((dir) => `${dir}/index.json`);

      const indexes = await Promise.all(
        sources.map(async (src) => {
          try {
            return await this.json<{ packages?: Record<string, string> }>(src, ttl);
          } catch (err) {
            // A release need not publish every feed.
            if (err instanceof HttpError && err.status === 404) return {};
            throw err;
          }
        }),
      );
      const packages: Record<string, string> = {};
      for (const index of indexes) Object.assign(packages, index.packages ?? {});
      if (Object.keys(packages).length === 0) {
        throw new HttpError(502, `No package index found for ${version} ${target}/${subtarget}`);
      }
      return { architecture: arch, packages };
    });
  }

  /** The directories on the download server that hold a target's package indexes. */
  private indexDirs(version: string, target: string, subtarget: string, profiles: ProfilesJson): string[] {
    const base = releasePath(version);
    // The target's own packages first: where a name appears twice, the first index read wins.
    const dirs = [`${base}/targets/${target}/${subtarget}/packages`];
    const k = profiles.linux_kernel;
    if (k && [k.version, k.release, k.vermagic].every((s) => /^[A-Za-z0-9._-]+$/.test(String(s)))) {
      dirs.push(`${base}/targets/${target}/${subtarget}/kmods/${k.version}-${k.release}-${k.vermagic}`);
    }
    for (const feed of this.cfg.feeds) dirs.push(`${base}/packages/${profiles.arch_packages}/${feed}`);
    return dirs;
  }

  /**
   * Size and dependencies of every package in the official indexes of a
   * target, one set per index. Shown as estimates only, so an index that is
   * missing or unreadable is simply left out.
   */
  async packageDetails(version: string, target: string, subtarget: string): Promise<PackageDetails[]> {
    return this.memoize(`details:${version}:${target}/${subtarget}`, this.ttl(version), async () => {
      const profiles = await this.profiles(version, target, subtarget);
      if (!/^[A-Za-z0-9_.+-]+$/.test(profiles.arch_packages)) throw new HttpError(502, 'Upstream reports an invalid architecture');
      const ttl = this.ttl(version);
      const apk = usesApk(version);
      const sets = await Promise.all(
        this.indexDirs(version, target, subtarget, profiles).map(async (dir) => {
          try {
            if (apk) return parseApkDetails(await this.bytes(`${dir}/packages.adb`, ttl));
            const gz = await this.bytes(`${dir}/Packages.gz`, ttl);
            return parseOpkgDetails(gunzipSync(gz, { maxOutputLength: MAX_BODY_BYTES }).toString('utf8'));
          } catch (err) {
            if (err instanceof HttpError && err.status !== 404) throw err;
            return {};
          }
        }),
      );
      return sets;
    });
  }

  /** Serialised size index of a target: what `packageDetails` found, in the compact form the page reads. */
  async sizesText(version: string, target: string, subtarget: string, extra: PackageDetails[] = []): Promise<string> {
    return JSON.stringify(toSizeIndex([...(await this.packageDetails(version, target, subtarget)), ...extra]));
  }

  /** Locates the ImageBuilder archive of a target and its published checksum. */
  async imagebuilder(version: string, target: string, subtarget: string): Promise<ImagebuilderInfo> {
    await this.assertTarget(version, target, subtarget);
    const dir = `${releasePath(version)}/targets/${target}/${subtarget}`;
    for (const [name, sha256] of await this.checksums(version, target, subtarget)) {
      if (/^[A-Za-z0-9._+-]*imagebuilder[A-Za-z0-9._+-]*\.tar\.(zst|xz)$/.test(name)) {
        return { sha256, name, url: `${await this.baseUrlFor(version)}/${dir}/${name}` };
      }
    }
    throw new HttpError(400, `No ImageBuilder is published for ${version} ${target}/${subtarget}`);
  }
}
