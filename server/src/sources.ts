import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync } from 'node:zlib';
import { errorMessage } from './errors.ts';
import { CLEAN_PATH, run } from './run.ts';
import { checkArchive, DiskBudget, interruptible } from './limits.ts';
import { parseApkDetails, parseOpkgDetails, type PackageDetails } from './pkgindex.ts';
import { seriesOf, usesApk } from './upstream.ts';

export { seriesOf };

/**
 * Extra package sources: third-party packages a deployment chooses to offer
 * next to the official ImmortalWrt feeds. They are declared in a JSON file
 * (`FWGEN_SOURCES_FILE`), never by visitors.
 *
 * Two kinds exist:
 *  - `feed`: a signed package repository, added to the ImageBuilder's
 *    repository list together with its public key;
 *  - `files`: package files fetched by URL (optionally out of an archive)
 *    and placed in the ImageBuilder's local package directory.
 */

export type PackageFormat = 'apk' | 'ipk';

export interface FeaturedPackage {
  name: string;
  title: { zh: string; en: string };
}

interface SourceCommon {
  id: string;
  format: PackageFormat;
  /** Release series such as "25.12"; empty means every release that uses `format`. */
  series: string[];
  /** Package architectures such as "x86_64"; empty means all. */
  architectures: string[];
  /** Packages shown as one-click choices in the page. */
  featured: FeaturedPackage[];
}

export interface FeedSource extends SourceCommon {
  type: 'feed';
  /** Repository directory; may contain placeholders. */
  url: string;
  key: FeedKey;
}

export interface SourceFile {
  url: string;
  sha256?: string;
  /** The download is an archive (tar.gz, zip or a makeself `.run`) holding package files. */
  unpack: boolean;
}

export interface FilesSource extends SourceCommon {
  type: 'files';
  files: SourceFile[];
}

export type Source = FeedSource | FilesSource;

/** A public key, ready to be dropped into an ImageBuilder's `keys` directory. */
export interface FeedKey {
  fileName: string;
  content: string;
}

export interface SourceContext {
  version: string;
  /** "target/subtarget" */
  target: string;
  /** Package architecture of the target. */
  arch: string;
}

export interface ExtraPackageFile {
  name: string;
  path: string;
  sha256: string;
}

/** What a build needs from the extra sources that apply to it. */
export interface ExtraSet {
  format: PackageFormat;
  /** Lines to add to the ImageBuilder's repository list. */
  repositories: string[];
  keys: FeedKey[];
  files: ExtraPackageFile[];
  /** Human-readable remarks for the build log. */
  notes: string[];
}

export interface ExtraIndex {
  packages: Record<string, string>;
  featured: (FeaturedPackage & { source: string })[];
}

interface Logger {
  warn(obj: unknown, msg?: string): void;
}

const ID_RE = /^[a-z][a-z0-9_]{0,31}$/;
const SERIES_RE = /^\d+\.\d+$/;
const ARCH_RE = /^[A-Za-z0-9_.+-]+$/;
const PACKAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
// Deliberately narrow: these URLs end up in ImageBuilder configuration files.
const URL_RE = /^https?:\/\/[A-Za-z0-9._~:/?&=%@+-]+$/;
const PACKAGE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._+~-]*\.(apk|ipk)$/;
const PLACEHOLDERS = ['arch', 'version', 'series', 'target', 'subtarget'] as const;

const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const MAX_UNPACKED_FILE_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 5000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const INDEX_TIMEOUT_MS = 30_000;
const EXTRACT_TIMEOUT_MS = 120_000;
/** Downloads without a pinned checksum are fetched again after this long. */
const REFRESH_MS = 12 * 3_600_000;
const INDEX_TTL_MS = 30 * 60_000;
const INDEX_RETRY_MS = 5 * 60_000;
/** How long the package list of a page waits for a source before going on without it. */
const INDEX_WAIT_MS = 8_000;
/** How long a build waits for a source's downloads. */
const PREPARE_WAIT_MS = 3 * 60_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  // The work itself carries on; a later call picks up its result from the cache.
  work.catch(() => {});
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Which package manager a release uses: apk from 25.12 on, opkg before. */
export function formatFor(version: string): PackageFormat {
  return usesApk(version) ? 'apk' : 'ipk';
}

export function expandUrl(template: string, ctx: SourceContext): string {
  const [target = '', subtarget = ''] = ctx.target.split('/');
  const values: Record<string, string> = {
    arch: ctx.arch,
    version: ctx.version,
    series: seriesOf(ctx.version),
    target,
    subtarget,
  };
  return template.replace(/\{([a-z]+)\}/g, (_m, name: string) => values[name] ?? '');
}

/**
 * Reads a usign public key (the format opkg feeds are signed with). The file
 * opkg looks for is named after the key's fingerprint, which is part of the key.
 */
export function usignKey(text: string, comment: string): FeedKey {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('untrusted comment:'))
    .pop();
  if (!line || !/^[A-Za-z0-9+/]+=*$/.test(line)) throw new Error('not a usign public key');
  const raw = Buffer.from(line, 'base64');
  // "Ed" + 8-byte fingerprint + 32-byte Ed25519 key
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') throw new Error('not a usign public key');
  return {
    fileName: raw.subarray(2, 10).toString('hex'),
    content: `untrusted comment: ${comment}\n${line}\n`,
  };
}

/** Reads a PEM public key (the format apk repositories are signed with). */
export function pemKey(text: string, fileName: string): FeedKey {
  const body = text
    .replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('untrusted comment:'))
    .join('')
    .replace(/\s+/g, '');
  if (body.length < 64 || !/^[A-Za-z0-9+/]+=*$/.test(body)) throw new Error('not a PEM public key');
  const lines = body.match(/.{1,64}/g) ?? [];
  return { fileName, content: `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n` };
}

/** Splits a package file name into package name and version; null if it is not one. */
export function parsePackageFileName(file: string): { name: string; version: string } | null {
  if (!PACKAGE_FILE_RE.test(file)) return null;
  if (file.endsWith('.ipk')) {
    // name_version_arch.ipk
    const parts = file.slice(0, -4).split('_');
    if (parts.length < 2 || !PACKAGE_NAME_RE.test(parts[0]!)) return null;
    return { name: parts[0]!, version: parts[1]! };
  }
  // name-version.apk, where the version starts with a digit and may end in -rN
  const m = /^(.+)-(\d[^-]*(?:-r\d+)?)\.apk$/.exec(file);
  if (!m || !PACKAGE_NAME_RE.test(m[1]!)) return null;
  return { name: m[1]!, version: m[2]! };
}

/** Parses an opkg `Packages` index into name → version. */
export function parseOpkgIndex(text: string): Record<string, string> {
  const packages: Record<string, string> = {};
  let name = '';
  for (const line of text.split('\n')) {
    if (line.startsWith('Package: ')) name = line.slice(9).trim();
    else if (line.startsWith('Version: ') && PACKAGE_NAME_RE.test(name)) packages[name] = line.slice(9).trim();
    else if (line.trim() === '') name = '';
  }
  return packages;
}

/**
 * Finds the compressed payload of a makeself installer (`.run`): the header is
 * a shell script that records the payload's size, and the payload is the tail
 * of the file. Returns the payload's offset, or -1 if this is not a makeself file.
 * The installer itself is never executed.
 */
export function makeselfPayloadOffset(head: Buffer, fileSize: number): number {
  const text = head.toString('latin1');
  if (!text.startsWith('#!')) return -1;
  const m = /^filesizes="([0-9 ]+)"\s*$/m.exec(text);
  if (!m) return -1;
  const payload = m[1]!
    .trim()
    .split(/\s+/)
    .reduce((sum, n) => sum + Number(n), 0);
  if (!Number.isSafeInteger(payload) || payload <= 0 || payload >= fileSize) return -1;
  return fileSize - payload;
}

function fail(where: string, message: string): never {
  throw new Error(`sources file: ${where} ${message}`);
}

function stringList(value: unknown, where: string, pattern: RegExp): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(where, 'must be a list');
  return value.map((v, i) => {
    if (typeof v !== 'string' || !pattern.test(v)) fail(`${where}[${i}]`, `is not valid: ${JSON.stringify(v)}`);
    return v as string;
  });
}

function checkUrl(value: unknown, where: string): string {
  if (typeof value !== 'string') fail(where, 'must be a URL');
  const template = (value as string).replace(/\/+$/, '');
  for (const m of template.matchAll(/\{([^}]*)\}/g)) {
    if (!(PLACEHOLDERS as readonly string[]).includes(m[1]!)) {
      fail(where, `uses an unknown placeholder {${m[1]}} (known: ${PLACEHOLDERS.join(', ')})`);
    }
  }
  const sample = expandUrl(template, { version: '25.12.0', target: 'x86/64', arch: 'x86_64' });
  if (!URL_RE.test(sample)) fail(where, `is not a plain http(s) URL: ${JSON.stringify(value)}`);
  try {
    new URL(sample);
  } catch {
    fail(where, `is not a valid URL: ${JSON.stringify(value)}`);
  }
  return template;
}

function parseFeatured(value: unknown, where: string): FeaturedPackage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(where, 'must be a list');
  return value.map((entry, i) => {
    const at = `${where}[${i}]`;
    if (typeof entry === 'string') entry = { name: entry };
    if (typeof entry !== 'object' || entry === null) fail(at, 'must be a package name or an object');
    const { name, title } = entry as { name?: unknown; title?: unknown };
    if (typeof name !== 'string' || !PACKAGE_NAME_RE.test(name)) fail(`${at}.name`, 'is not a package name');
    const pick = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
    let zh = name as string;
    let en = name as string;
    if (typeof title === 'string') {
      zh = en = pick(title) ?? zh;
    } else if (typeof title === 'object' && title !== null) {
      const t = title as { zh?: unknown; en?: unknown };
      zh = pick(t.zh) ?? pick(t.en) ?? zh;
      en = pick(t.en) ?? pick(t.zh) ?? en;
    } else if (title !== undefined) {
      fail(`${at}.title`, 'must be text or {"zh": …, "en": …}');
    }
    if (zh.length > 80 || en.length > 80) fail(`${at}.title`, 'is longer than 80 characters');
    return { name: name as string, title: { zh, en } };
  });
}

/** Validates the content of a sources file. */
export function parseSources(raw: unknown): Source[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('the file', 'must contain a JSON object');
  const list = (raw as { sources?: unknown }).sources;
  if (!Array.isArray(list)) fail('"sources"', 'must be a list');
  const seen = new Set<string>();
  return (list as unknown[]).map((entry, i) => {
    const at = `sources[${i}]`;
    if (typeof entry !== 'object' || entry === null) fail(at, 'must be an object');
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== 'string' || !ID_RE.test(e.id)) {
      fail(`${at}.id`, 'must be lowercase letters, digits and underscores, starting with a letter');
    }
    const id = e.id as string;
    if (seen.has(id)) fail(`${at}.id`, `is used twice: ${id}`);
    seen.add(id);
    if (e.format !== 'apk' && e.format !== 'ipk') fail(`${at}.format`, 'must be "apk" or "ipk"');
    const common: SourceCommon = {
      id,
      format: e.format as PackageFormat,
      series: stringList(e.series, `${at}.series`, SERIES_RE),
      architectures: stringList(e.architectures, `${at}.architectures`, ARCH_RE),
      featured: parseFeatured(e.featured, `${at}.featured`),
    };
    if (e.type === 'feed') {
      const url = checkUrl(e.url, `${at}.url`).replace(/\/(packages\.adb|Packages(\.gz)?)$/, '');
      if (typeof e.key !== 'string' || e.key.trim() === '') {
        fail(`${at}.key`, 'is required: feeds must be signed (use a "files" source for unsigned packages)');
      }
      let key: FeedKey;
      try {
        key =
          common.format === 'apk'
            ? pemKey(e.key as string, `fwgen-${id}.pem`)
            : usignKey(e.key as string, `fwgen source ${id}`);
      } catch (err) {
        fail(`${at}.key`, `is ${errorMessage(err)}`);
      }
      return { ...common, type: 'feed', url, key };
    }
    if (e.type === 'files') {
      if (!Array.isArray(e.files) || e.files.length === 0) fail(`${at}.files`, 'must be a non-empty list');
      const files = (e.files as unknown[]).map((f, j) => {
        const fat = `${at}.files[${j}]`;
        if (typeof f === 'string') f = { url: f };
        if (typeof f !== 'object' || f === null) fail(fat, 'must be a URL or an object');
        const file = f as Record<string, unknown>;
        const url = checkUrl(file.url, `${fat}.url`);
        if (file.sha256 !== undefined && (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256))) {
          fail(`${fat}.sha256`, 'must be 64 lowercase hex digits');
        }
        if (file.unpack !== undefined && typeof file.unpack !== 'boolean') fail(`${fat}.unpack`, 'must be true or false');
        return { url, sha256: file.sha256 as string | undefined, unpack: file.unpack === true };
      });
      return { ...common, type: 'files', files };
    }
    return fail(`${at}.type`, 'must be "feed" or "files"');
  });
}

/** Loads a sources file; an empty path means no extra sources. */
export function loadSourcesFile(file: string): Source[] {
  if (file === '') return [];
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`FWGEN_SOURCES_FILE: cannot read ${file}: ${errorMessage(err)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`FWGEN_SOURCES_FILE: ${file} is not valid JSON: ${errorMessage(err)}`);
  }
  return parseSources(json);
}

interface CachedDownload {
  url: string;
  sha256: string;
  fetched_at: number;
  packages: { file: string; sha256: string; name: string; version: string }[];
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export class Sources {
  private sources: Source[];
  private root: string;
  private fetchImpl: typeof fetch;
  private log: Logger;
  private downloads = new Map<string, { task: Promise<CachedDownload>; users: number; stop: AbortController }>();
  private disk: DiskBudget;
  private indexes = new Map<string, { value: Promise<ExtraIndex>; expires: number }>();
  private detailSets = new Map<string, { value: Promise<PackageDetails[]>; expires: number }>();

  constructor(dataDir: string, sources: Source[], fetchImpl: typeof fetch, log: Logger, disk: DiskBudget) {
    this.disk = disk;
    this.sources = sources;
    this.root = path.join(dataDir, 'sources');
    this.fetchImpl = fetchImpl;
    this.log = log;
  }

  get configured(): boolean {
    return this.sources.length > 0;
  }

  summary(): { id: string; type: string; format: string }[] {
    return this.sources.map((s) => ({ id: s.id, type: s.type, format: s.format }));
  }

  /** Drops cached downloads of sources that are no longer configured. */
  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const wanted = new Map<string, Set<string>>();
    for (const source of this.sources) {
      if (source.type === 'files') wanted.set(source.id, new Set(source.files.map((f) => this.fileKey(f))));
    }
    for (const id of await readdir(this.root)) {
      const dir = path.join(this.root, id);
      const keep = wanted.get(id);
      if (!keep) {
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      for (const name of await readdir(dir)) {
        const sub = path.join(dir, name);
        if (!keep.has(name)) {
          await rm(sub, { recursive: true, force: true });
          continue;
        }
        for (const inner of await readdir(sub)) {
          if (inner.includes('.tmp-')) await rm(path.join(sub, inner), { recursive: true, force: true });
        }
      }
    }
  }

  private applicable(ctx: SourceContext): Source[] {
    const format = formatFor(ctx.version);
    const series = seriesOf(ctx.version);
    return this.sources.filter(
      (s) =>
        s.format === format &&
        (s.series.length === 0 || s.series.includes(series)) &&
        (s.architectures.length === 0 || s.architectures.includes(ctx.arch)),
    );
  }

  private fileKey(file: SourceFile): string {
    return createHash('sha256').update(file.url).digest('hex').slice(0, 24);
  }

  /**
   * Package names (and featured entries) the extra sources add for a target.
   * Never fails and never waits long: a source that is slow or down is left
   * out for now and asked again a few minutes later.
   */
  index(ctx: SourceContext): Promise<ExtraIndex> {
    const key = `${ctx.version}|${ctx.target}|${ctx.arch}`;
    const hit = this.indexes.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const entry = { value: Promise.resolve<ExtraIndex>({ packages: {}, featured: [] }), expires: Date.now() + INDEX_TTL_MS };
    entry.value = this.buildIndex(ctx).then(({ index, complete }) => {
      if (!complete) entry.expires = Date.now() + INDEX_RETRY_MS;
      return index;
    });
    this.indexes.set(key, entry);
    if (this.indexes.size > 256) {
      const oldest = this.indexes.keys().next().value;
      if (oldest !== undefined) this.indexes.delete(oldest);
    }
    return entry.value;
  }

  private async buildIndex(ctx: SourceContext): Promise<{ index: ExtraIndex; complete: boolean }> {
    const sources = this.applicable(ctx);
    const loaded = await Promise.all(
      sources.map(async (source) => {
        try {
          const work = source.type === 'feed' ? this.feedIndex(source, ctx) : this.filesIndex(source, ctx);
          return await withTimeout(work, INDEX_WAIT_MS);
        } catch (err) {
          this.log.warn({ source: source.id, err: errorMessage(err) }, 'extra package source is unavailable');
          return undefined;
        }
      }),
    );
    const index: ExtraIndex = { packages: {}, featured: [] };
    sources.forEach((source, i) => {
      const packages = loaded[i];
      if (packages === undefined) return;
      // A feed that publishes no readable index is taken to hold what it features.
      const known = packages ?? Object.fromEntries(source.featured.map((f) => [f.name, '']));
      Object.assign(index.packages, known);
      for (const f of source.featured) {
        if (f.name in known && !index.featured.some((x) => x.name === f.name)) {
          index.featured.push({ ...f, source: source.id });
        }
      }
    });
    return { index, complete: loaded.every((l) => l !== undefined) };
  }

  private async fetchBody(url: string, maxBytes: number, timeoutMs: number): Promise<Buffer | null> {
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'fwgen' } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > maxBytes) throw new Error(`${url} is too large`);
    return body;
  }

  private async feedIndex(source: FeedSource, ctx: SourceContext): Promise<Record<string, string> | null> {
    const base = expandUrl(source.url, ctx);
    if (source.format === 'ipk') {
      const plain = await this.fetchBody(`${base}/Packages`, MAX_INDEX_BYTES, INDEX_TIMEOUT_MS);
      if (plain) return parseOpkgIndex(plain.toString('utf8'));
      const gz = await this.fetchBody(`${base}/Packages.gz`, MAX_INDEX_BYTES, INDEX_TIMEOUT_MS);
      if (!gz) throw new Error(`no package index at ${base}`);
      return parseOpkgIndex(gunzipSync(gz, { maxOutputLength: MAX_INDEX_BYTES }).toString('utf8'));
    }
    const body = await this.fetchBody(`${base}/index.json`, MAX_INDEX_BYTES, INDEX_TIMEOUT_MS);
    if (!body) return null;
    const parsed = JSON.parse(body.toString('utf8')) as { packages?: Record<string, unknown> };
    const packages: Record<string, string> = {};
    for (const [name, version] of Object.entries(parsed.packages ?? {})) {
      if (PACKAGE_NAME_RE.test(name)) packages[name] = typeof version === 'string' ? version : '';
    }
    return packages;
  }

  /**
   * Size and dependencies of the packages the extra sources add, one set per
   * source. For estimates in the page only: like `index`, it never fails, and
   * leaves out a source that is slow or down.
   */
  details(ctx: SourceContext): Promise<PackageDetails[]> {
    const key = `${ctx.version}|${ctx.target}|${ctx.arch}`;
    const hit = this.detailSets.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const entry = { value: Promise.resolve<PackageDetails[]>([]), expires: Date.now() + INDEX_TTL_MS };
    entry.value = Promise.all(
      this.applicable(ctx).map(async (source) => {
        try {
          const work = source.type === 'feed' ? this.feedDetails(source, ctx) : this.filesDetails(source, ctx);
          return await withTimeout(work, INDEX_WAIT_MS);
        } catch {
          entry.expires = Date.now() + INDEX_RETRY_MS;
          return {};
        }
      }),
    );
    this.detailSets.set(key, entry);
    if (this.detailSets.size > 64) {
      const oldest = this.detailSets.keys().next().value;
      if (oldest !== undefined) this.detailSets.delete(oldest);
    }
    return entry.value;
  }

  private async feedDetails(source: FeedSource, ctx: SourceContext): Promise<PackageDetails> {
    const base = expandUrl(source.url, ctx);
    if (source.format === 'apk') {
      const adb = await this.fetchBody(`${base}/packages.adb`, MAX_INDEX_BYTES, INDEX_TIMEOUT_MS);
      return adb ? parseApkDetails(adb) : {};
    }
    const plain = await this.fetchBody(`${base}/Packages`, MAX_INDEX_BYTES, INDEX_TIMEOUT_MS);
    if (plain) return parseOpkgDetails(plain.toString('utf8'));
    const gz = await this.fetchBody(`${base}/Packages.gz`, MAX_INDEX_BYTES, INDEX_TIMEOUT_MS);
    return gz ? parseOpkgDetails(gunzipSync(gz, { maxOutputLength: MAX_INDEX_BYTES }).toString('utf8')) : {};
  }

  /** Package files have no index: their size is the file's, and what they depend on is not known. */
  private async filesDetails(source: FilesSource, ctx: SourceContext): Promise<PackageDetails> {
    const details: PackageDetails = {};
    for (const file of source.files) {
      const cached = await this.download(source, file, ctx);
      const dir = path.join(this.downloadDir(source, file, ctx), 'pkgs');
      for (const p of cached.packages) {
        const info = await lstat(path.join(dir, p.file));
        if (info.isFile()) details[p.name] = { size: info.size, depends: [], provides: [] };
      }
    }
    return details;
  }

  private async filesIndex(source: FilesSource, ctx: SourceContext): Promise<Record<string, string>> {
    const packages: Record<string, string> = {};
    for (const file of source.files) {
      const cached = await this.download(source, file, ctx);
      for (const p of cached.packages) packages[p.name] = p.version;
    }
    return packages;
  }

  /** Resolves everything a build for `ctx` takes from the extra sources. */
  async prepare(ctx: SourceContext, signal: AbortSignal): Promise<ExtraSet> {
    const set: ExtraSet = { format: formatFor(ctx.version), repositories: [], keys: [], files: [], notes: [] };
    for (const source of this.applicable(ctx)) {
      if (source.type === 'feed') {
        const url = expandUrl(source.url, ctx);
        set.repositories.push(source.format === 'apk' ? `${url}/packages.adb` : `src/gz fwgen_${source.id} ${url}`);
        set.keys.push(source.key);
        set.notes.push(`Extra package feed "${source.id}": ${url}`);
        continue;
      }
      for (const file of source.files) {
        try {
          signal.throwIfAborted();
          const cached = await this.download(source, file, ctx, AbortSignal.any([signal, AbortSignal.timeout(PREPARE_WAIT_MS)]));
          const dir = path.join(this.downloadDir(source, file, ctx), 'pkgs');
          for (const p of cached.packages) {
            if (set.files.some((f) => f.name === p.file)) continue;
            set.files.push({ name: p.file, path: path.join(dir, p.file), sha256: p.sha256 });
          }
          set.notes.push(`Extra packages from "${source.id}": ${cached.packages.map((p) => p.name).join(' ')}`);
        } catch (err) {
          signal.throwIfAborted();
          this.log.warn({ source: source.id, err: errorMessage(err) }, 'extra package source is unavailable');
          set.notes.push(`Extra package source "${source.id}" is unavailable; its packages cannot be installed`);
        }
      }
    }
    return set;
  }

  /** Where a download is cached. Placeholders make one configured file stand for several downloads. */
  private downloadDir(source: FilesSource, file: SourceFile, ctx: SourceContext): string {
    const url = expandUrl(file.url, ctx);
    return path.join(this.root, source.id, this.fileKey(file), createHash('sha256').update(url).digest('hex').slice(0, 16));
  }

  /** Returns the cached copy of a download, fetching or refreshing it when needed. */
  private async download(source: FilesSource, file: SourceFile, ctx: SourceContext, signal?: AbortSignal): Promise<CachedDownload> {
    const url = expandUrl(file.url, ctx);
    const dir = this.downloadDir(source, file, ctx);
    let pending = this.downloads.get(dir);
    if (pending?.stop.signal.aborted) {
      await pending.task.catch(() => {});
      pending = this.downloads.get(dir);
    }
    signal?.throwIfAborted();
    if (!pending) {
      const stop = new AbortController();
      const task = this.downloadInto(dir, url, source.format, file, stop.signal).finally(() => this.downloads.delete(dir));
      pending = { task, users: 0, stop };
      this.downloads.set(dir, pending);
    }
    pending.users++;
    try {
      return await (signal ? interruptible(pending.task, signal) : pending.task);
    } finally {
      if (--pending.users === 0 && signal?.aborted) pending.stop.abort(signal.reason);
    }
  }

  private async downloadInto(dir: string, url: string, format: PackageFormat, file: SourceFile, stop: AbortSignal): Promise<CachedDownload> {
    const metaFile = path.join(dir, 'meta.json');
    let cached: CachedDownload | undefined;
    try {
      cached = JSON.parse(await readFile(metaFile, 'utf8')) as CachedDownload;
    } catch {
      // not downloaded yet
    }
    if (cached) {
      if (file.sha256 ? cached.sha256 === file.sha256 : Date.now() - cached.fetched_at < REFRESH_MS) return cached;
    }

    const tmp = `${dir}.tmp-${randomBytes(6).toString('hex')}`;
    const release = await this.disk.reserve(file.unpack ? 1536 : 256);
    const monitor = this.disk.monitor(DOWNLOAD_TIMEOUT_MS + EXTRACT_TIMEOUT_MS);
    const signal = AbortSignal.any([stop, monitor.signal]);
    try {
      await mkdir(path.join(tmp, 'pkgs'), { recursive: true });
      const archive = path.join(tmp, 'download');
      const sha256 = await this.fetchToFile(url, archive, signal);
      if (file.sha256 && sha256 !== file.sha256) {
        throw new Error(`checksum mismatch for ${url} (expected ${file.sha256}, got ${sha256})`);
      }
      const found: string[] = [];
      if (file.unpack) {
        const unpacked = path.join(tmp, 'unpacked');
        await mkdir(unpacked);
        await this.unpack(archive, unpacked, tmp, signal);
        await this.collect(unpacked, path.join(tmp, 'pkgs'), format, found, signal);
        await rm(unpacked, { recursive: true, force: true });
      } else {
        const name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
        if (!PACKAGE_FILE_RE.test(name) || !name.endsWith(`.${format}`)) {
          throw new Error(`${url} does not name a .${format} package (set "unpack": true for archives)`);
        }
        await rename(archive, path.join(tmp, 'pkgs', name));
        found.push(name);
      }
      await rm(archive, { force: true });

      const packages: CachedDownload['packages'] = [];
      for (const name of found.sort()) {
        signal.throwIfAborted();
        const parsed = parsePackageFileName(name);
        if (!parsed) continue;
        packages.push({ file: name, sha256: await sha256File(path.join(tmp, 'pkgs', name)), ...parsed });
      }
      if (packages.length === 0) throw new Error(`${url} contains no .${format} packages`);
      const meta: CachedDownload = { url, sha256, fetched_at: Date.now(), packages };
      await writeFile(path.join(tmp, 'meta.json'), JSON.stringify(meta));
      await rm(dir, { recursive: true, force: true });
      await mkdir(path.dirname(dir), { recursive: true });
      await rename(tmp, dir);
      return meta;
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      // An unpinned download that could not be refreshed keeps serving its last good copy.
      if (cached && !file.sha256) return cached;
      throw err;
    } finally {
      monitor.close();
      release();
    }
  }

  private async fetchToFile(url: string, dest: string, signal: AbortSignal): Promise<string> {
    const res = await this.fetchImpl(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
      headers: { 'user-agent': 'fwgen' },
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
    const hash = createHash('sha256');
    let size = 0;
    const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      hash.update(chunk);
      if (size > MAX_DOWNLOAD_BYTES) body.destroy(new Error(`${url} exceeds the size limit`));
    });
    await pipeline(body, createWriteStream(dest), { signal });
    return hash.digest('hex');
  }

  /** Unpacks a tar.gz, zip or makeself archive. Nothing from the archive is executed. */
  private async unpack(archive: string, into: string, scratch: string, signal: AbortSignal): Promise<void> {
    const handle = await open(archive, 'r');
    let head: Buffer;
    let size: number;
    try {
      size = (await handle.stat()).size;
      head = Buffer.alloc(Math.min(size, 64 * 1024));
      await handle.read(head, 0, head.length, 0);
    } finally {
      await handle.close();
    }

    let tarball = archive;
    let kind: 'tar' | 'zip';
    if (head[0] === 0x1f && head[1] === 0x8b) {
      kind = 'tar';
    } else if (head[0] === 0x50 && head[1] === 0x4b) {
      kind = 'zip';
    } else {
      const offset = makeselfPayloadOffset(head, size);
      if (offset < 0) throw new Error('unsupported archive (expected tar.gz, zip or a makeself .run file)');
      tarball = path.join(scratch, 'payload');
      await pipeline(createReadStream(archive, { start: offset }), createWriteStream(tarball), { signal });
      kind = 'tar';
    }
    if (!(await checkArchive(tarball, kind, MAX_UNPACKED_FILE_BYTES, MAX_ARCHIVE_ENTRIES, signal))) {
      throw new Error('archive is invalid or exceeds the unpacked size or entry limit');
    }
    const command =
      kind === 'zip'
        ? ['unzip', '-q', '-o', tarball, '-d', into]
        : ['tar', '-xzf', tarball, '-C', into, '--no-same-owner', '--no-same-permissions'];
    const result = await run('prlimit', [`--fsize=${MAX_UNPACKED_FILE_BYTES}`, '--', ...command], {
      cwd: scratch,
      env: { PATH: CLEAN_PATH, LC_ALL: 'C' },
      timeoutMs: EXTRACT_TIMEOUT_MS,
      signal,
    });
    if (result.code !== 0) throw new Error('the archive could not be unpacked');
  }

  /** Copies the package files found anywhere under `dir` into `dest`. */
  private async collect(dir: string, dest: string, format: PackageFormat, found: string[], signal: AbortSignal, seen = { n: 0 }): Promise<void> {
    for (const name of await readdir(dir)) {
      signal.throwIfAborted();
      if (++seen.n > MAX_ARCHIVE_ENTRIES) throw new Error('the archive has too many entries');
      const full = path.join(dir, name);
      const info = await lstat(full);
      if (info.isDirectory()) {
        await this.collect(full, dest, format, found, signal, seen);
      } else if (info.isFile() && PACKAGE_FILE_RE.test(name) && name.endsWith(`.${format}`) && !found.includes(name)) {
        await copyFile(full, path.join(dest, name));
        found.push(name);
      }
    }
  }

}
