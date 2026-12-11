import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const HOUR_MS = 3_600_000;

/**
 * Reduces an address to the identity limits are applied to. IPv6 clients are
 * grouped by /64, since a single subscriber controls a whole /64; `groups` = 3
 * groups them by /48 instead, the largest block usually handed to one customer.
 */
export function clientId(ip: string, groups: 3 | 4 = 4): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.split('::') as [string, string | undefined];
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const all = tail === undefined ? left : [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${all.slice(0, groups).map((g) => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/${groups * 16}`;
}

/**
 * Limits how many new builds each client may start per hour (sliding window).
 * The record can be kept in a file, so that restarting the server does not
 * hand everyone a fresh allowance.
 */
export class BuildQuota {
  private perHour: number;
  private starts = new Map<string, number[]>();
  private file: string | undefined;

  constructor(perHour: number, file?: string) {
    this.perHour = perHour;
    this.file = file;
  }

  /**
   * Seconds until the client may start another build; 0 if it may start one now.
   * `limit` replaces the default allowance, for clients that have one of their own.
   */
  retryAfter(client: string, now = Date.now(), limit = this.perHour): number {
    const recent = (this.starts.get(client) ?? []).filter((t) => now - t < HOUR_MS);
    if (recent.length === 0) this.starts.delete(client);
    else this.starts.set(client, recent);
    if (recent.length < limit) return 0;
    return Math.max(1, Math.ceil((recent[recent.length - limit]! + HOUR_MS - now) / 1000));
  }

  record(client: string, now = Date.now()): void {
    const recent = this.starts.get(client) ?? [];
    recent.push(now);
    this.starts.set(client, recent);
  }

  /** Forgets clients with no recent builds so the table cannot grow without bound. */
  sweep(now = Date.now()): void {
    for (const [client, times] of this.starts) {
      if (times.every((t) => now - t >= HOUR_MS)) this.starts.delete(client);
    }
  }

  async load(now = Date.now()): Promise<void> {
    if (!this.file) return;
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Record<string, unknown>;
      for (const [client, times] of Object.entries(raw)) {
        if (!Array.isArray(times)) continue;
        const recent = times.filter((t): t is number => typeof t === 'number' && now - t < HOUR_MS && t <= now);
        if (recent.length > 0) this.starts.set(client, recent);
      }
    } catch {
      // nothing recorded yet
    }
  }

  async save(now = Date.now()): Promise<void> {
    if (!this.file) return;
    this.sweep(now);
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(Object.fromEntries(this.starts)), { mode: 0o600 });
      await rename(tmp, this.file);
    } catch {
      // best effort: losing the record only resets allowances
    }
  }
}

/**
 * Slows down guessing: after `max` failures within the window, a client has
 * to wait until the oldest of them has left it.
 */
export class FailureLimiter {
  private max: number;
  private windowMs: number;
  private failures = new Map<string, number[]>();
  private sweptAt = 0;

  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** Seconds until the client may try again; 0 if it may try now. */
  retryAfter(client: string, now = Date.now()): number {
    const recent = (this.failures.get(client) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length === 0) this.failures.delete(client);
    else this.failures.set(client, recent);
    if (recent.length < this.max) return 0;
    return Math.max(1, Math.ceil((recent[recent.length - this.max]! + this.windowMs - now) / 1000));
  }

  fail(client: string, now = Date.now()): void {
    const recent = this.failures.get(client) ?? [];
    recent.push(now);
    this.failures.set(client, recent);
    // A flood of addresses must not grow the table forever, nor make every failure
    // walk all of it: expired entries are dropped at most once a minute.
    if (now - this.sweptAt >= 60_000) {
      this.sweptAt = now;
      for (const [key, times] of this.failures) {
        if (times.every((t) => now - t >= this.windowMs)) this.failures.delete(key);
      }
    }
  }
}
