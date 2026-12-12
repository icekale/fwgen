// 管理页面（#/admin）：站长用管理员密码登录，创建、停用、删除本站令牌。
import { reactive, ref } from 'vue';
import {
  ApiError,
  adminCreateToken,
  adminDeleteToken,
  adminFetchStats,
  adminListTokens,
  adminSetTokenDisabled,
} from './api';
import { t } from './i18n';
import type { AdminStats, AdminToken, ConfiguredToken, NewTokenSpec, StatsDay } from './types';

export const ADMIN_HASH = '#/admin';
const PASSWORD_KEY = 'fwgen.admin';

/** 当前是否在管理页面。 */
export const adminOpen = ref(false);

/** 按地址栏决定是否显示管理页面；返回是否在管理页面。 */
export function syncAdminFromLocation(): boolean {
  const open = location.hash === ADMIN_HASH;
  // 离开管理页面时，刚创建的令牌不再留在页面上。
  if (!open) admin.created = null;
  adminOpen.value = open;
  return open;
}

/** 离开管理页面，回到定制页。 */
export function closeAdmin(): void {
  adminOpen.value = false;
  admin.created = null;
  if (location.hash === ADMIN_HASH) location.hash = '';
}

// 管理员密码只放在 sessionStorage 里：关掉这个标签页就没有了，也不会被别的标签页读到。
function sessionGet(): string {
  try {
    return sessionStorage.getItem(PASSWORD_KEY) ?? '';
  } catch {
    return '';
  }
}

function sessionSet(value: string): void {
  try {
    if (value) sessionStorage.setItem(PASSWORD_KEY, value);
    else sessionStorage.removeItem(PASSWORD_KEY);
  } catch {
    // 存不了就每次重新输入。
  }
}

export interface AdminState {
  /** 已经用密码取到过令牌列表。 */
  signedIn: boolean;
  /** 正在请求。 */
  busy: boolean;
  error: string;
  tokens: AdminToken[];
  configured: ConfiguredToken[];
  tokenRequired: boolean;
  allowFiles: boolean;
  /** 刚创建的令牌。令牌本身只在这里出现一次，服务器不保存它。 */
  created: { name: string; token: string } | null;
  /** 统计；旧版服务器没有这个接口时为 null。 */
  stats: AdminStats | null;
}

export const admin = reactive<AdminState>({
  signedIn: false,
  busy: false,
  error: '',
  tokens: [],
  configured: [],
  tokenRequired: false,
  allowFiles: false,
  created: null,
  stats: null,
});

let password = sessionGet();
let sessionGeneration = 0;
let statsGeneration = 0;

export function hasAdminPassword(): boolean {
  return password !== '';
}

function forget(): void {
  sessionGeneration++;
  password = '';
  sessionSet('');
  admin.signedIn = false;
  admin.tokens = [];
  admin.configured = [];
  admin.created = null;
  admin.stats = null;
}

function explain(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : String(error);
  if (error.status === 401) return t('admin.wrongPassword');
  if (error.status === 429) {
    return error.retryAfter
      ? t('admin.tooMany', { minutes: Math.ceil(error.retryAfter / 60) })
      : t('admin.tooManyNoTime');
  }
  if (error.status === 404) return t('admin.notEnabled');
  if (error.status === 409) return t('admin.nameTaken');
  if (error.status === 0) return t('build.errorNetwork', { detail: error.detail });
  return error.detail;
}

/** 执行一次管理请求；密码不对时退回登录。返回是否成功。 */
async function run(action: (password: string) => Promise<void>): Promise<boolean> {
  if (admin.busy) return false;
  const generation = sessionGeneration;
  admin.busy = true;
  admin.error = '';
  try {
    await action(password);
    return generation === sessionGeneration;
  } catch (error) {
    if (generation !== sessionGeneration) return false;
    // 密码不对（或者服务器换了密码）：不再留着它。
    if (error instanceof ApiError && error.status === 401) forget();
    admin.error = explain(error);
    return false;
  } finally {
    admin.busy = false;
  }
}

async function load(pass: string): Promise<void> {
  const generation = sessionGeneration;
  const data = await adminListTokens(pass);
  if (generation !== sessionGeneration) return;
  admin.tokens = data.tokens;
  admin.configured = data.configured;
  admin.tokenRequired = data.token_required;
  admin.allowFiles = data.allow_files;
  admin.signedIn = true;
  // 统计拿不到不影响管理令牌。
  const request = ++statsGeneration;
  void adminFetchStats(pass).catch(() => null).then((stats) => {
    if (generation === sessionGeneration && request === statsGeneration) admin.stats = stats;
  });
}

export async function adminSignIn(value: string): Promise<boolean> {
  if (admin.busy) return false;
  const candidate = value.trim();
  if (!candidate) return false;
  // 密码放在请求头里发出去，里面带不了空格和 ASCII 以外的字符；服务器也不接受这样的密码，
  // 所以它一定不对，不用发（浏览器也发不出去）。
  if (!/^[\x21-\x7e]+$/.test(candidate)) {
    admin.error = t('admin.wrongPassword');
    return false;
  }
  password = candidate;
  const generation = ++sessionGeneration;
  const ok = await run(load);
  if (generation !== sessionGeneration) return false;
  if (ok) sessionSet(candidate);
  else if (!admin.signedIn) password = '';
  return ok;
}

/** 刷新页面之后：标签页里还留着密码的话，直接取列表。 */
export async function adminResume(): Promise<void> {
  if (password && !admin.signedIn) await run(load);
}

export function adminRefresh(): Promise<boolean> {
  return run(load);
}

export function adminSignOut(): void {
  forget();
  admin.error = '';
}

export function adminCreate(spec: NewTokenSpec): Promise<boolean> {
  const generation = sessionGeneration;
  const opened = adminOpen.value;
  return run(async (pass) => {
    const made = await adminCreateToken(pass, spec);
    if (generation !== sessionGeneration) return;
    if (opened === adminOpen.value) admin.created = { name: made.entry.name, token: made.token };
    admin.tokens = [...admin.tokens, made.entry];
  });
}

export function adminSetDisabled(id: string, disabled: boolean): Promise<boolean> {
  const generation = sessionGeneration;
  return run(async (pass) => {
    const entry = await adminSetTokenDisabled(pass, id, disabled);
    if (generation !== sessionGeneration) return;
    admin.tokens = admin.tokens.map((token) => (token.id === id ? entry : token));
  });
}

export function adminRemove(id: string): Promise<boolean> {
  const generation = sessionGeneration;
  return run(async (pass) => {
    await adminDeleteToken(pass, id);
    if (generation !== sessionGeneration) return;
    admin.tokens = admin.tokens.filter((token) => token.id !== id);
  });
}

export interface DayBar {
  /** UTC 日期，YYYY-MM-DD。 */
  date: string;
  /** 真正跑完的构建（成功 + 失败）。 */
  builds: number;
  failed: number;
}

/** 最近 `count` 天（含今天，UTC）每天的构建数，没有记录的日子补 0。 */
export function dailyBars(days: Record<string, StatsDay>, count = 30, now = Date.now()): DayBar[] {
  const bars: DayBar[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const date = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
    const day = days[date];
    bars.push({ date, builds: day ? day.built + day.failed : 0, failed: day?.failed ?? 0 });
  }
  return bars;
}

/** 秒数写成「3 分 20 秒」这类。 */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  return m > 0 ? t('admin.stats.minSec', { m, s: s % 60 }) : t('admin.stats.sec', { s });
}

export type TokenStatus = 'active' | 'disabled' | 'expired';

export function tokenStatus(token: { disabled?: boolean; expires?: string }, now = Date.now()): TokenStatus {
  if (token.disabled) return 'disabled';
  if (token.expires && Date.parse(token.expires) <= now) return 'expired';
  return 'active';
}

/** 有效期的几个选项，单位是天；0 表示不过期。 */
export const LIFETIME_DAYS = [0, 7, 30, 90, 365] as const;

/** 把表单里填的东西变成创建请求；次数填得不对时返回 null。 */
export function toSpec(
  draft: { name: string; buildsPerHour: string; days: number; files: boolean },
  now = Date.now(),
): NewTokenSpec | null {
  const spec: NewTokenSpec = { name: draft.name.trim(), files: draft.files };
  if (!spec.name) return null;
  const limit = draft.buildsPerHour.trim();
  if (limit) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 100_000) return null;
    spec.builds_per_hour = n;
  }
  if (draft.days > 0) spec.expires = new Date(now + draft.days * 86_400_000).toISOString();
  return spec;
}

/** 仅供测试。 */
export function resetAdmin(): void {
  forget();
  admin.error = '';
  admin.busy = false;
  password = sessionGet();
}
