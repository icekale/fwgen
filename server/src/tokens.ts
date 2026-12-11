import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { errorMessage } from './errors.ts';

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
const sha256 = (s: string) => createHash('sha256').update(s).digest();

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
    if (typeof e.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,63}$/.test(e.name)) {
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
      const t = typeof e.expires === 'string' ? Date.parse(e.expires) : NaN;
      if (Number.isNaN(t)) fail(`${at}.expires`, 'must be a date such as 2027-01-31');
      grant.expires = t;
    }
    return grant;
  });
}

/**
 * The access tokens the server accepts: those from the environment, which
 * are unrestricted, and those from an optional file, which is read again
 * whenever it changes so tokens can be added and revoked without a restart.
 */
export class TokenStore {
  private fixed: Entry[];
  private file: string;
  private fromFile: Entry[] = [];
  private mtime = -1;
  private checkedAt = 0;
  private log: Logger;

  constructor(tokens: string[], file: string, log: Logger) {
    this.fixed = tokens.map((t, i) => ({ name: `env-${i + 1}`, digest: sha256(t), files: true }));
    this.file = file;
    this.log = log;
    // A broken file at startup is an error; a file that breaks later keeps the last good content.
    if (file !== '') this.reload(true);
  }

  get empty(): boolean {
    this.refresh();
    return this.fixed.length === 0 && this.fromFile.length === 0;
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
    this.refresh();
    const given = sha256(token);
    const now = Date.now();
    let match: Entry | undefined;
    // Compare against every token so timing does not reveal which one matched.
    for (const entry of [...this.fixed, ...this.fromFile]) {
      if (timingSafeEqual(given, entry.digest) && (entry.expires === undefined || entry.expires > now)) match ??= entry;
    }
    return match && { name: match.name, buildsPerHour: match.buildsPerHour, files: match.files };
  }
}
