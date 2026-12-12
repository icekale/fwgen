import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HttpError, errorMessage } from './errors.ts';

/** What a valid access token entitles its holder to. */
export interface Grant {
  /** Shown in logs and statistics; never the token itself. */
  name: string;
  /** New builds per hour; undefined means unlimited. */
  buildsPerHour?: number;
  /** May upload file packages (if the server has them enabled). */
  files: boolean;
}

interface Entry extends Grant {
  digest: Buffer;
  expires?: number;
}

interface Logger {
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const RECHECK_MS = 5_000;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,63}$/;
const MAX_MANAGED_TOKENS = 500;
export const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** Validates the content of a tokens file. */
export function parseTokens(raw: unknown): Entry[] {
  const fail = (where: string, message: string): never => {
    throw new Error(`tokens file: ${where} ${message}`);
  };
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { tokens?: unknown }).tokens)) {
    fail('the file', 'must contain {"tokens": [...]}');
  }
  const names = new Set<string>();
  return ((raw as { tokens: unknown[] }).tokens).map((entry, i) => {
    const at = `tokens[${i}]`;
    if (typeof entry !== 'object' || entry === null) fail(at, 'must be an object');
    const e = entry as Record<string, unknown>;
    if (typeof e.name !== 'string' || !NAME_RE.test(e.name)) {
      fail(`${at}.name`, 'is required: letters, digits, spaces and . _ @ -');
    }
    const name = e.name as string;
    if (names.has(name)) fail(`${at}.name`, `is used twice: ${name}`);
    names.add(name);

    let digest: Buffer;
    if (typeof e.sha256 === 'string' && e.token === undefined) {
      if (!/^[0-9a-f]{64}$/.test(e.sha256)) fail(`${at}.sha256`, 'must be 64 lowercase hex digits');
      digest = Buffer.from(e.sha256, 'hex');
    } else if (typeof e.token === 'string' && e.sha256 === undefined) {
      if (e.token.length < 16 || /\s/.test(e.token)) fail(`${at}.token`, 'must be at least 16 characters, without spaces');
      digest = sha256(e.token);
    } else {
      return fail(at, 'needs exactly one of "token" and "sha256"');
    }

    const grant: Entry = { name, digest, files: e.files === true };
    if (e.files !== undefined && typeof e.files !== 'boolean') fail(`${at}.files`, 'must be true or false');
    if (e.builds_per_hour !== undefined) {
      const n = e.builds_per_hour;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) fail(`${at}.builds_per_hour`, 'must be a positive whole number');
      grant.buildsPerHour = n as number;
    }
    if (e.expires !== undefined) {
      const t = typeof e.expires === 'string' ? expiryOf(e.expires) : NaN;
      if (Number.isNaN(t)) fail(`${at}.expires`, 'must be a date such as 2027-01-31');
      grant.expires = t;
    }
    return grant;
  });
}

/**
 * When a token with this "expires" value stops working. A bare date means the
 * whole of that day (UTC) still counts; a full timestamp is taken as it is.
 */
export function expiryOf(value: string): number {
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const start = Date.parse(`${text}T00:00:00Z`);
    return Number.isNaN(start) ? NaN : start + 24 * 3_600_000;
  }
  return Date.parse(text);
}

/** What the administrator asks for when creating a token. */
export interface TokenSpec {
  name: string;
  buildsPerHour?: number;
  /** When the token stops working, in milliseconds since the epoch. */
  expires?: number;
  files: boolean;
}

/** Validates the body of a request to create a token. */
export function parseTokenSpec(body: unknown, now = Date.now()): TokenSpec {
  const bad = (message: string): never => {
    throw new HttpError(400, message);
  };
  if (typeof body !== 'object' || body === null || Array.isArray(body)) bad('Expected a JSON object');
  const b = body as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!NAME_RE.test(name)) bad('name: 1 to 64 characters: letters, digits, spaces and . _ @ -');
  const spec: TokenSpec = { name, files: b.files === true };
  if (b.files !== undefined && typeof b.files !== 'boolean') bad('files: must be true or false');
  if (b.builds_per_hour !== undefined && b.builds_per_hour !== null) {
    const n = b.builds_per_hour;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 100_000) {
      bad('builds_per_hour: must be a whole number between 1 and 100000');
    }
    spec.buildsPerHour = n as number;
  }
  if (b.expires !== undefined && b.expires !== null) {
    const t = typeof b.expires === 'string' ? expiryOf(b.expires) : NaN;
    if (Number.isNaN(t)) bad('expires: must be a date such as 2027-01-31 or a full timestamp');
    if (t <= now) bad('expires: must be in the future');
    spec.expires = t;
  }
  return spec;
}

/** A token as the administration page sees it. The token itself is never stored, only its hash. */
export interface ManagedToken {
  id: string;
  name: string;
  sha256: string;
  builds_per_hour?: number;
  expires?: string;
  files: boolean;
  created: string;
  disabled: boolean;
  last_used?: string;
}

/**
 * Tokens created on the administration page. They live in a file in the data
 * directory that only the server writes; what is kept of each token is its
 * SHA-256, so the file does not let anyone sign in.
 */
export class ManagedTokens {
  private file: string;
  private tokens: ManagedToken[] = [];
  private entries: (Entry & { id: string })[] = [];
  private dirty = false;

  constructor(file: string) {
    this.file = file;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error(`${file}: ${errorMessage(err)}`);
    }
    // Starting without them would silently revoke every token: better not to start.
    try {
      const raw = JSON.parse(text) as { tokens?: unknown };
      if (!Array.isArray(raw.tokens)) throw new Error('must contain {"tokens": [...]}');
      this.tokens = raw.tokens.map((entry, i) => {
        const e = entry as Partial<ManagedToken>;
        const ok =
          typeof e === 'object' && e !== null &&
          typeof e.id === 'string' && /^[0-9a-f]{16}$/.test(e.id) &&
          typeof e.name === 'string' && NAME_RE.test(e.name) &&
          typeof e.sha256 === 'string' && /^[0-9a-f]{64}$/.test(e.sha256) &&
          typeof e.created === 'string' &&
          (e.builds_per_hour === undefined || (Number.isInteger(e.builds_per_hour) && e.builds_per_hour >= 1)) &&
          (e.expires === undefined || !Number.isNaN(Date.parse(e.expires))) &&
          (e.last_used === undefined || typeof e.last_used === 'string');
        if (!ok) throw new Error(`tokens[${i}] is not a valid entry`);
        return { ...(e as ManagedToken), files: e.files === true, disabled: e.disabled === true };
      });
    } catch (err) {
      throw new Error(`${file} (the tokens created on the administration page) cannot be read: ${errorMessage(err)}`);
    }
    this.index();
  }

  private index(): void {
    this.entries = this.tokens
      .filter((t) => !t.disabled)
      .map((t) => ({
        id: t.id,
        name: t.name,
        digest: Buffer.from(t.sha256, 'hex'),
        files: t.files,
        buildsPerHour: t.builds_per_hour,
        expires: t.expires === undefined ? undefined : Date.parse(t.expires),
      }));
  }

  private save(next = this.tokens): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ tokens: next }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    this.tokens = next;
    this.index();
    this.dirty = false;
  }

  /** The tokens that are switched on, for checking a presented token against. */
  active(): readonly (Entry & { id: string })[] {
    return this.entries;
  }

  list(): ManagedToken[] {
    return this.tokens.map((t) => ({ ...t }));
  }

  /** Creates a token and returns it together with its record. This is the only time the token exists in the clear. */
  create(spec: TokenSpec, taken: ReadonlySet<string>, now = Date.now()): { token: string; entry: ManagedToken } {
    if (this.tokens.length >= MAX_MANAGED_TOKENS) throw new HttpError(400, 'Too many tokens; delete some first');
    if (taken.has(spec.name) || this.tokens.some((t) => t.name === spec.name)) {
      throw new HttpError(409, `A token named "${spec.name}" already exists`);
    }
    const token = randomBytes(24).toString('hex');
    const entry: ManagedToken = {
      id: randomBytes(8).toString('hex'),
      name: spec.name,
      sha256: sha256(token).toString('hex'),
      ...(spec.buildsPerHour === undefined ? {} : { builds_per_hour: spec.buildsPerHour }),
      ...(spec.expires === undefined ? {} : { expires: new Date(spec.expires).toISOString() }),
      files: spec.files,
      created: new Date(now).toISOString(),
      disabled: false,
    };
    this.save([...this.tokens, entry]);
    return { token, entry: { ...entry } };
  }

  setDisabled(id: string, disabled: boolean): ManagedToken | undefined {
    const entry = this.tokens.find((t) => t.id === id);
    if (!entry) return undefined;
    const changed = { ...entry, disabled };
    this.save(this.tokens.map((item) => item === entry ? changed : item));
    return { ...changed };
  }

  remove(id: string): ManagedToken | undefined {
    const at = this.tokens.findIndex((t) => t.id === id);
    if (at < 0) return undefined;
    const entry = this.tokens[at];
    this.save(this.tokens.filter((item) => item !== entry));
    return entry;
  }

  /** Notes that a token was just used. Written out with the next flush, not at once. */
  touch(id: string, now = Date.now()): void {
    const entry = this.tokens.find((t) => t.id === id);
    if (!entry) return;
    // To the minute: finer would only mean more writes.
    const stamp = new Date(Math.floor(now / 60_000) * 60_000).toISOString();
    if (entry.last_used === stamp) return;
    entry.last_used = stamp;
    this.dirty = true;
  }

  flush(): void {
    if (!this.dirty) return;
    try {
      this.save();
    } catch {
      // only the "last used" times are at stake
    }
  }
}

/** A token that comes from the configuration, as shown (read-only) on the administration page. */
export interface FixedToken {
  name: string;
  source: 'env' | 'file';
  builds_per_hour?: number;
  expires?: string;
  files: boolean;
}

/**
 * The access tokens the server accepts: those from the environment, which
 * are unrestricted; those from an optional file, which is read again whenever
 * it changes so tokens can be added and revoked without a restart; and those
 * created on the administration page.
 */
export class TokenStore {
  private fixed: Entry[];
  private file: string;
  private fromFile: Entry[] = [];
  private mtime = -1;
  private checkedAt = 0;
  private log: Logger;
  private managed: ManagedTokens | undefined;

  constructor(tokens: string[], file: string, log: Logger, managed?: ManagedTokens) {
    this.fixed = tokens.map((t, i) => ({ name: `env-${i + 1}`, digest: sha256(t), files: true }));
    this.file = file;
    this.log = log;
    this.managed = managed;
    // A broken file at startup is an error; a file that breaks later keeps the last good content.
    if (file !== '') this.reload(true);
  }

  get empty(): boolean {
    this.refresh();
    return this.fixed.length === 0 && this.fromFile.length === 0 && (this.managed?.active().length ?? 0) === 0;
  }

  /** The tokens that come from the configuration rather than the administration page. */
  configured(): FixedToken[] {
    this.refresh();
    const describe = (source: 'env' | 'file') => (e: Entry): FixedToken => ({
      name: e.name,
      source,
      ...(e.buildsPerHour === undefined ? {} : { builds_per_hour: e.buildsPerHour }),
      ...(e.expires === undefined ? {} : { expires: new Date(e.expires).toISOString() }),
      files: e.files,
    });
    return [...this.fixed.map(describe('env')), ...this.fromFile.map(describe('file'))];
  }

  private reload(strict: boolean): void {
    try {
      const mtime = statSync(this.file).mtimeMs;
      if (mtime === this.mtime) return;
      const entries = parseTokens(JSON.parse(readFileSync(this.file, 'utf8')));
      this.fromFile = entries;
      if (this.mtime !== -1) this.log.info({ tokens: entries.length }, 'tokens file reloaded');
      this.mtime = mtime;
    } catch (err) {
      if (strict) throw new Error(`FWGEN_TOKENS_FILE: ${errorMessage(err)}`);
      // A file that is gone takes its tokens with it; one that is merely broken (half
      // written, a typo) keeps the previous ones.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.fromFile.length > 0) this.log.error({}, 'tokens file is gone; its tokens no longer work');
        this.fromFile = [];
        this.mtime = 0;
        return;
      }
      this.log.error({ err: errorMessage(err) }, 'tokens file could not be read; keeping the previous tokens');
    }
  }

  private refresh(): void {
    if (this.file === '' || Date.now() - this.checkedAt < RECHECK_MS) return;
    this.checkedAt = Date.now();
    this.reload(false);
  }

  /** The grant of a presented token, or undefined if it is not valid. */
  lookup(token: string): Grant | undefined {
    return this.lookupDigest(sha256(token));
  }

  lookupDigest(given: Buffer): Grant | undefined {
    this.refresh();
    const now = Date.now();
    let match: (Entry & { id?: string }) | undefined;
    // Compare against every token so timing does not reveal which one matched.
    for (const entry of [...this.fixed, ...this.fromFile, ...(this.managed?.active() ?? [])]) {
      if (timingSafeEqual(given, entry.digest) && (entry.expires === undefined || entry.expires > now)) match ??= entry;
    }
    if (match?.id !== undefined) this.managed?.touch(match.id, now);
    return match && { name: match.name, buildsPerHour: match.buildsPerHour, files: match.files };
  }
}
