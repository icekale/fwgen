import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Usage counters, kept in one small JSON file so they survive restarts.
 * Nothing here identifies a visitor: only what was built, when, and how it went.
 */

export type Outcome = 'built' | 'failed' | 'cached' | 'rejected';

interface Day {
  built: number;
  failed: number;
  cached: number;
  rejected: number;
  /** Total seconds spent on builds that finished that day. */
  seconds: number;
}

interface Data {
  since: string;
  totals: Day;
  days: Record<string, Day>;
  /** Builds started, by "version target profile". */
  devices: Record<string, number>;
}

const KEEP_DAYS = 90;
const MAX_DEVICES = 2000;
const SAVE_DELAY_MS = 10_000;

const emptyDay = (): Day => ({ built: 0, failed: 0, cached: 0, rejected: 0, seconds: 0 });

export class Stats {
  private file: string;
  private data: Data = { since: new Date().toISOString(), totals: emptyDay(), days: {}, devices: {} };
  private timer: NodeJS.Timeout | undefined;
  private dirty = false;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'stats.json');
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<Data>;
      if (raw && typeof raw.since === 'string' && raw.totals && raw.days && raw.devices) {
        this.data = {
          since: raw.since,
          totals: { ...emptyDay(), ...raw.totals },
          days: raw.days,
          devices: raw.devices,
        };
      }
    } catch {
      // no statistics yet, or an unreadable file: start afresh
    }
  }

  private day(now: Date): Day {
    const key = now.toISOString().slice(0, 10);
    return (this.data.days[key] ??= emptyDay());
  }

  /** Counts one request to build, by how it ended. */
  count(outcome: Outcome, now = new Date()): void {
    this.data.totals[outcome]++;
    this.day(now)[outcome]++;
    this.touch();
  }

  /** Counts a build that ran to the end. */
  finished(ok: boolean, device: string, seconds: number, now = new Date()): void {
    const outcome = ok ? 'built' : 'failed';
    this.data.totals[outcome]++;
    this.data.totals.seconds += seconds;
    const day = this.day(now);
    day[outcome]++;
    day.seconds += seconds;
    this.data.devices[device] = (this.data.devices[device] ?? 0) + 1;
    this.touch();
  }

  private touch(): void {
    this.dirty = true;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.save();
    }, SAVE_DELAY_MS);
    this.timer.unref();
  }

  private trim(): void {
    const days = Object.keys(this.data.days).sort();
    for (const key of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete this.data.days[key];
    const devices = Object.entries(this.data.devices);
    if (devices.length > MAX_DEVICES) {
      devices.sort((a, b) => b[1] - a[1]);
      this.data.devices = Object.fromEntries(devices.slice(0, MAX_DEVICES / 2));
    }
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    this.trim();
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.data));
      await rename(tmp, this.file);
    } catch {
      this.dirty = true;
    }
  }

  /** The numbers for the statistics endpoint. */
  report(topDevices = 30): Record<string, unknown> {
    const { totals } = this.data;
    const finished = totals.built + totals.failed;
    return {
      since: this.data.since,
      totals: {
        ...totals,
        average_build_seconds: finished > 0 ? Math.round(totals.seconds / finished) : 0,
        failure_rate: finished > 0 ? Math.round((totals.failed / finished) * 1000) / 1000 : 0,
      },
      days: Object.fromEntries(Object.entries(this.data.days).sort().slice(-30)),
      top_devices: Object.entries(this.data.devices)
        .sort((a, b) => b[1] - a[1])
        .slice(0, topDevices)
        .map(([device, builds]) => ({ device, builds })),
    };
  }
}
