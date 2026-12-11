import { createHash } from 'node:crypto';
import path from 'node:path';

export const SERVER_VERSION = '0.1.0';

/** The download server ImageBuilders are built to fetch packages from. */
export const OFFICIAL_UPSTREAM_URL = 'https://downloads.immortalwrt.org';

export const FILESYSTEMS = ['squashfs', 'ext4', 'targz'] as const;
export const BOOT_MODES = ['bios', 'efi'] as const;
export const VM_FORMATS = ['qcow2', 'vdi', 'vmdk', 'vhdx', 'iso'] as const;

export interface Config {
  host: string;
  port: number;
  /**
   * Addresses or CIDR ranges of reverse proxies whose X-Forwarded-For is
   * believed (also accepts the names loopback, linklocal and uniquelocal).
   * Empty means the socket address is the client.
   */
  trustProxy: string[];
  dataDir: string;
  /** Built frontend to serve at `/`; empty string disables static hosting. */
  webDir: string;

  siteTitle: string;
  /** Title shown when the page is in English. */
  siteTitleEn: string;
  siteNotice: string;

  /**
   * Download servers to take metadata, ImageBuilders and packages from. With
   * more than one, the server measures them and uses the fastest that works.
   */
  upstreamUrls: string[];
  /** JSON file declaring extra (third-party) package sources; empty for none. */
  sourcesFile: string;
  /** Check the signature on upstream's checksum lists before trusting them. */
  verifySignatures: boolean;
  /** usign public keys accepted in addition to the built-in ImmortalWrt release keys. */
  upstreamKeys: string[];
  /** Offer development snapshots next to the releases. */
  snapshots: boolean;
  /** Targets built once at startup so that visitors find packages already downloaded: "target/subtarget[:profile]". */
  prewarm: { target: string; profile?: string }[];

  /** Run builds inside a bubblewrap sandbox. */
  sandbox: boolean;
  bwrapPath: string;
  /** Oldest release offered; older ones lack the metadata this server relies on. */
  minVersion: string;
  feeds: string[];
  /** Official ASU server offered to the frontend as an alternative backend; empty disables. */
  asuUrl: string;
  /** Offer builds on the visitor's own GitHub Actions. Done entirely in the browser. */
  githubActions: boolean;

  tokens: string[];
  /** JSON file with further tokens; read again whenever it changes. Empty for none. */
  tokensFile: string;
  tokenRequired: boolean;
  /**
   * SHA-256 of the administrator password. With it set, the administration page
   * (creating and revoking tokens) is available; null switches it off.
   */
  adminDigest: Buffer | null;
  /** Cloudflare Turnstile keys; visitors without a token must pass the check before a new build. */
  turnstile?: { siteKey: string; secret: string };
  allowFiles: boolean;
  maxFilesSizeMb: number;

  maxDefaultsLength: number;
  maxRootfsSizeMb: number;
  maxPackages: number;
  /** VM image formats built when a request does not say which it wants. */
  defaultFormats: string[];

  concurrency: number;
  maxPending: number;
  maxPendingPerClient: number;
  buildsPerHour: number;
  /** Flood guard: requests of any kind allowed per client per minute. */
  requestsPerMinute: number;
  jobTimeoutSec: number;

  resultTtlHours: number;
  failureTtlMinutes: number;
  maxStoreGb: number;
  maxImagebuilders: number;
  /** Megabytes that must stay free on the data disk: no build starts below it, and one that takes the disk below half of it is stopped. */
  minFreeMb: number;
}

function str(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const v = env[name];
  return v === undefined || v === '' ? fallback : v;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return n;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

function list(env: NodeJS.ProcessEnv, name: string, fallback: string[]): string[] {
  const raw = env[name];
  if (raw === undefined) return fallback;
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function checkUrl(name: string, raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} is not a valid URL: "${raw}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${name} must be an http(s) URL: "${raw}"`);
  }
  return raw.replace(/\/+$/, '');
}

function url(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = str(env, name, fallback);
  return raw === '' ? '' : checkUrl(name, raw);
}

/**
 * The addresses Cloudflare's edge connects from (https://www.cloudflare.com/ips/, as of
 * December 2026), for "cloudflare" in FWGEN_TRUST_PROXY. With Cloudflare in front, the
 * address just before the reverse proxy in X-Forwarded-For is Cloudflare's, and the
 * visitor's is the one before that. A range missing here only means visitors arriving
 * through it share one allowance.
 *
 * 2a06:98c0::/29 is on Cloudflare's list and deliberately not on this one: requests
 * made by Cloudflare Workers arrive with an address from it (2a06:98c0:3600::103) as
 * their visitor address, after whatever X-Forwarded-For the Worker chose to send.
 * Trusting the range would let anyone with a Worker pick their own address.
 */
export const CLOUDFLARE_RANGES: readonly string[] = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2c0f:f248::/32',
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(str(env, 'FWGEN_DATA_DIR', './data'));
  // The data directory ends up inside make variables, which cannot represent
  // paths containing whitespace or shell metacharacters.
  if (!/^[A-Za-z0-9_./-]+$/.test(dataDir)) {
    throw new Error(`FWGEN_DATA_DIR resolves to "${dataDir}", which contains characters make cannot handle`);
  }

  const tokens = list(env, 'FWGEN_TOKENS', []);
  for (const t of tokens) {
    if (t.length < 16) throw new Error('FWGEN_TOKENS: every token must be at least 16 characters long');
  }
  const tokensFile = str(env, 'FWGEN_TOKENS_FILE', '');
  const tokenRequired = bool(env, 'FWGEN_TOKEN_REQUIRED', false);

  // Either the password itself or, to keep it out of the environment, "sha256:<hex>".
  const adminRaw = str(env, 'FWGEN_ADMIN_PASSWORD', '');
  let adminDigest: Buffer | null = null;
  if (adminRaw !== '') {
    const hashed = /^sha256:([0-9a-f]{64})$/i.exec(adminRaw);
    if (hashed) {
      adminDigest = Buffer.from(hashed[1]!.toLowerCase(), 'hex');
    } else {
      if (adminRaw.length < 12) throw new Error('FWGEN_ADMIN_PASSWORD must be at least 12 characters long');
      // It travels in an HTTP header, which carries neither spaces nor anything beyond ASCII.
      if (!/^[\x21-\x7e]+$/.test(adminRaw)) {
        throw new Error('FWGEN_ADMIN_PASSWORD may only contain letters, digits and punctuation: no spaces, no non-ASCII characters');
      }
      if (tokens.includes(adminRaw)) throw new Error('FWGEN_ADMIN_PASSWORD must not be one of FWGEN_TOKENS');
      adminDigest = createHash('sha256').update(adminRaw).digest();
    }
  }
  // With the administration page, tokens can be created after the server has started.
  if (tokenRequired && tokens.length === 0 && tokensFile === '' && !adminDigest) {
    throw new Error('FWGEN_TOKEN_REQUIRED is set but FWGEN_TOKENS is empty');
  }

  const siteKey = str(env, 'FWGEN_TURNSTILE_SITE_KEY', '');
  const secret = str(env, 'FWGEN_TURNSTILE_SECRET', '');
  if ((siteKey === '') !== (secret === '')) {
    throw new Error('FWGEN_TURNSTILE_SITE_KEY and FWGEN_TURNSTILE_SECRET must be set together');
  }
  if (siteKey !== '' && !/^[A-Za-z0-9_-]+$/.test(siteKey)) throw new Error('FWGEN_TURNSTILE_SITE_KEY is not a valid site key');

  const prewarm = list(env, 'FWGEN_PREWARM', []).map((entry) => {
    const m = /^([a-z0-9_]+\/[a-z0-9_]+)(?::([A-Za-z0-9][A-Za-z0-9._-]*))?$/.exec(entry);
    if (!m) throw new Error(`FWGEN_PREWARM: "${entry}" should look like x86/64 or mediatek/filogic:glinet_gl-mt6000`);
    return { target: m[1]!, profile: m[2] };
  });

  const upstreamKeys = list(env, 'FWGEN_UPSTREAM_KEYS', []);
  for (const k of upstreamKeys) {
    if (!/^[A-Za-z0-9+/]{56}$/.test(k)) throw new Error('FWGEN_UPSTREAM_KEYS: every entry must be a usign public key (the line starting with RW)');
  }

  const defaultFormats = list(env, 'FWGEN_DEFAULT_FORMATS', []);
  for (const f of defaultFormats) {
    if (!(VM_FORMATS as readonly string[]).includes(f)) {
      throw new Error(`FWGEN_DEFAULT_FORMATS: unknown format "${f}" (allowed: ${VM_FORMATS.join(', ')})`);
    }
  }

  const feeds = list(env, 'FWGEN_FEEDS', ['base', 'luci', 'packages', 'routing', 'telephony']);
  for (const f of feeds) {
    if (!/^[a-z0-9_-]+$/.test(f)) throw new Error(`FWGEN_FEEDS: invalid feed name "${f}"`);
  }

  const trustProxy: string[] = [];
  for (const p of list(env, 'FWGEN_TRUST_PROXY', [])) {
    if (p === 'cloudflare') {
      trustProxy.push(...CLOUDFLARE_RANGES);
      continue;
    }
    // A bare number (a hop count) is not accepted: the server would silently trust nobody.
    const ipv4 = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
    const ipv6 = /^[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(\/\d{1,3})?$/;
    if (!/^(loopback|linklocal|uniquelocal)$/.test(p) && !ipv4.test(p) && !ipv6.test(p)) {
      throw new Error(
        `FWGEN_TRUST_PROXY: "${p}" is not an address, CIDR range, or one of loopback/linklocal/uniquelocal/cloudflare`,
      );
    }
    trustProxy.push(p);
  }

  const minVersion = str(env, 'FWGEN_MIN_VERSION', '24.10.0');
  if (!/^\d+\.\d+\.\d+$/.test(minVersion)) throw new Error(`FWGEN_MIN_VERSION must look like 24.10.0`);

  const webDir = str(env, 'FWGEN_WEB_DIR', '');
  const sourcesFile = str(env, 'FWGEN_SOURCES_FILE', '');

  const upstreamUrls = [
    ...new Set(list(env, 'FWGEN_UPSTREAM_URL', []).map((u) => checkUrl('FWGEN_UPSTREAM_URL', u))),
  ];
  if (upstreamUrls.length === 0) upstreamUrls.push(OFFICIAL_UPSTREAM_URL);

  return {
    host: str(env, 'FWGEN_HOST', '127.0.0.1'),
    port: int(env, 'FWGEN_PORT', 8787, 1, 65535),
    trustProxy,
    dataDir,
    webDir: webDir === '' ? '' : path.resolve(webDir),

    siteTitle: str(env, 'FWGEN_SITE_TITLE', 'ImmortalWrt 固件在线定制'),
    siteTitleEn: str(env, 'FWGEN_SITE_TITLE_EN', 'ImmortalWrt Firmware Builder'),
    siteNotice: str(env, 'FWGEN_SITE_NOTICE', ''),

    upstreamUrls,
    sourcesFile: sourcesFile === '' ? '' : path.resolve(sourcesFile),
    verifySignatures: bool(env, 'FWGEN_VERIFY_SIGNATURES', true),
    upstreamKeys,
    snapshots: bool(env, 'FWGEN_SNAPSHOTS', false),
    prewarm,

    sandbox: bool(env, 'FWGEN_SANDBOX', true),
    bwrapPath: str(env, 'FWGEN_BWRAP', 'bwrap'),
    minVersion,
    feeds,
    asuUrl: env.FWGEN_ASU_URL === '' ? '' : url(env, 'FWGEN_ASU_URL', 'https://sysupgrade.immortalwrt.org'),
    githubActions: bool(env, 'FWGEN_GITHUB_ACTIONS', true),

    tokens,
    tokensFile: tokensFile === '' ? '' : path.resolve(tokensFile),
    tokenRequired,
    adminDigest,
    turnstile: siteKey === '' ? undefined : { siteKey, secret },
    allowFiles: bool(env, 'FWGEN_ALLOW_FILES', false),
    maxFilesSizeMb: int(env, 'FWGEN_MAX_FILES_SIZE_MB', 50, 1, 1024),

    maxDefaultsLength: int(env, 'FWGEN_MAX_DEFAULTS_LENGTH', 20480, 0, 1_000_000),
    maxRootfsSizeMb: int(env, 'FWGEN_MAX_ROOTFS_SIZE_MB', 2048, 16, 65536),
    maxPackages: int(env, 'FWGEN_MAX_PACKAGES', 400, 1, 5000),
    defaultFormats,

    concurrency: int(env, 'FWGEN_CONCURRENCY', 2, 1, 64),
    maxPending: int(env, 'FWGEN_MAX_PENDING', 20, 1, 10000),
    maxPendingPerClient: int(env, 'FWGEN_MAX_PENDING_PER_CLIENT', 2, 1, 1000),
    buildsPerHour: int(env, 'FWGEN_BUILDS_PER_HOUR', 6, 1, 100000),
    requestsPerMinute: int(env, 'FWGEN_REQUESTS_PER_MINUTE', 600, 10, 10_000_000),
    jobTimeoutSec: int(env, 'FWGEN_JOB_TIMEOUT_SEC', 1200, 30, 86400),

    resultTtlHours: int(env, 'FWGEN_RESULT_TTL_HOURS', 24, 1, 24 * 365),
    failureTtlMinutes: int(env, 'FWGEN_FAILURE_TTL_MINUTES', 30, 1, 24 * 60),
    maxStoreGb: int(env, 'FWGEN_MAX_STORE_GB', 20, 1, 100000),
    maxImagebuilders: int(env, 'FWGEN_MAX_IMAGEBUILDERS', 8, 1, 1000),
    minFreeMb: int(env, 'FWGEN_MIN_FREE_MB', 2048, 256, 100_000_000),
  };
}
