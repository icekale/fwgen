// 构建流程：提交、轮询、实时日志，以及与地址栏 hash 的同步。
import { reactive, ref } from 'vue';
import { ApiError, getBuild, getLog, postBuild, type Backend } from './api';
import { captchaToken, resetCaptcha } from './captcha';
import { t } from './i18n';
import { notifyFinished } from './notify';
import { backend as currentBackend, captchaConfig, form, github, loadOverview, overview, token } from './state';
import type { BackendKind, BuildRequest, BuildResponse } from './types';

export type BuildPhase =
  | 'idle'
  /** 正在提交 POST。 */
  | 'submitting'
  /** 排队或构建中，正在轮询。 */
  | 'running'
  | 'done'
  | 'failed'
  /** request_hash 不存在或已过期。 */
  | 'notfound'
  /** GitHub 上的构建，但现在没有能用的令牌（没连接、过期、被撤销）。 */
  | 'unauthorized';

/** GitHub 上的一次构建所在的仓库。它写在构建的地址里，所以换了连接的仓库之后旧地址还能用。 */
export interface BuildRepo {
  owner: string;
  repo: string;
}

export interface SubmitError {
  status: number;
  detail: string;
  retryAfter?: number;
  /** 服务器要求重新完成人机验证。 */
  captcha?: boolean;
}

/** 提交时记下的、与机密无关的摘要，用于结果页的后台地址提示。 */
export interface BuildSummary {
  lanIp: string;
  passwordSet: boolean;
  deviceTitle: string;
  at: number;
  /** 固件版本，只用于「最近的构建」列表；老记录里没有。 */
  version?: string;
  /** 仅 GitHub：构建所在的仓库，列表里的链接要用。 */
  repo?: BuildRepo;
}

/** 「最近的构建」列表里的一项。 */
export interface RecentBuild {
  kind: BackendKind;
  hash: string;
  /** 这次构建的地址（location.hash 的形式）。 */
  address: string;
  deviceTitle: string;
  version: string;
  at: number;
}

export interface BuildState {
  phase: BuildPhase;
  kind: BackendKind;
  hash: string;
  /** 仅 GitHub：构建所在的仓库；老地址里没有它，那时用当前连接的仓库。 */
  repo: BuildRepo | null;
  response: BuildResponse | null;
  submitError: SubmitError | null;
  /** 轮询遇到网络错误、正在重试。 */
  netError: boolean;
  log: string;
  startedAt: number;
  /** 最近一次提交的请求体；刷新页面后为 null。 */
  lastRequest: BuildRequest | null;
  summary: BuildSummary | null;
}

export const build = reactive<BuildState>({
  phase: 'idle',
  kind: 'self',
  hash: '',
  repo: null,
  response: null,
  submitError: null,
  netError: false,
  log: '',
  startedAt: 0,
  lastRequest: null,
  summary: null,
});

const POLL_MS: Record<BackendKind, number> = { self: 2000, asu: 5000, github: 6000 };
const MAX_RETRY_MS = 30_000;
const SUMMARY_KEY = 'fwgen.builds';
const SUMMARY_LIMIT = 20;
/** 日志最多保留的字符数，超出时丢弃最早的部分。 */
const LOG_LIMIT = 400_000;

// 每次开始/放弃一个构建都会递增；异步回调据此判断自己是否已经过期。
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let logOffset = 0;
let logDone = false;
// 本次会话里见过这个构建处于排队/构建中：只有这样，它结束时才值得通知。
let sawPending = false;
let lastTarget: Backend | null = null;

function stopTimer(): void {
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
}

function readSummaries(): Record<string, BuildSummary> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SUMMARY_KEY) ?? '{}');
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, BuildSummary>) : {};
  } catch {
    return {};
  }
}

function saveSummary(key: string, summary: BuildSummary): void {
  try {
    const all = readSummaries();
    all[key] = summary;
    const keys = Object.keys(all).sort((a, b) => (all[b].at ?? 0) - (all[a].at ?? 0));
    for (const stale of keys.slice(SUMMARY_LIMIT)) delete all[stale];
    localStorage.setItem(SUMMARY_KEY, JSON.stringify(all));
  } catch {
    // 存不了就没有提示而已。
  }
  loadRecentBuilds();
}

function forgetSummary(key: string): void {
  try {
    const all = readSummaries();
    if (!(key in all)) return;
    delete all[key];
    localStorage.setItem(SUMMARY_KEY, JSON.stringify(all));
  } catch {
    // 同上。
  }
  loadRecentBuilds();
}

// ---------------------------------------------------------------- 最近的构建

const HOUR_MS = 3_600_000;
/** 列表里最多显示几项。 */
const RECENT_LIMIT = 5;

/**
 * 一次构建在列表里留多久：留到结果大概还在的时候为止。自建后端按站点的保留时间
 * （从提交算起，所以多留一小时给构建本身）；官方 ASU 没有公布保留多久，按一天算；
 * GitHub 上的结果是仓库里的 Release，留一周。
 */
function recentWindowMs(kind: BackendKind): number {
  if (kind === 'self') return ((overview.value?.server.result_ttl_hours ?? 24) + 1) * HOUR_MS;
  return kind === 'github' ? 7 * 24 * HOUR_MS : 24 * HOUR_MS;
}

function addressOf(kind: BackendKind, hash: string, repo: BuildRepo | null | undefined): string {
  const at = kind === 'github' && repo ? `${repo.owner}/${repo.repo}/` : '';
  return `#/build/${kind}/${at}${hash}`;
}

/** 本浏览器发起过、结果大概还在的构建，最近的在前。 */
export const recentBuilds = ref<RecentBuild[]>([]);

export function loadRecentBuilds(now: number = Date.now()): void {
  const list: RecentBuild[] = [];
  for (const [key, summary] of Object.entries(readSummaries())) {
    const cut = key.indexOf(':');
    const kind = key.slice(0, cut) as BackendKind;
    const hash = key.slice(cut + 1);
    if (!summary || typeof summary.at !== 'number' || typeof summary.deviceTitle !== 'string') continue;
    const address = addressOf(kind, hash, summary.repo);
    // 存下来的东西可能被别的版本或别人改过：拼出的地址得是本页认得的。
    if (!parseLocationHash(address)) continue;
    if (summary.at > now || now - summary.at > recentWindowMs(kind)) continue;
    list.push({
      kind,
      hash,
      address,
      deviceTitle: summary.deviceTitle,
      version: typeof summary.version === 'string' ? summary.version : '',
      at: summary.at,
    });
  }
  recentBuilds.value = list.sort((a, b) => b.at - a.at).slice(0, RECENT_LIMIT);
}

/** 清掉本浏览器里的构建记录。服务器上的结果不受影响，到期自己会删。 */
export function clearRecentBuilds(): void {
  try {
    localStorage.removeItem(SUMMARY_KEY);
  } catch {
    // 存储不可用时本来也没有记录。
  }
  recentBuilds.value = [];
}

function summaryKey(kind: BackendKind, hash: string): string {
  return `${kind}:${hash}`;
}

function backendFor(kind: BackendKind): Backend | null {
  if (kind === 'self') return { kind: 'self', token: token.value };
  if (kind === 'github') {
    const g = github.value;
    if (!g) return null;
    const at = build.repo ?? g;
    return { kind: 'github', token: g.token, owner: at.owner, repo: at.repo, branch: g.branch };
  }
  const url = overview.value?.asu?.url;
  return url ? { kind: 'asu', url } : null;
}

// ---------------------------------------------------------------- 地址栏

const HASH_RE = /^#\/build\/(self|asu)\/([A-Za-z0-9_-]{6,128})$/;
const GITHUB_NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,99}';
const GITHUB_HASH_RE = new RegExp(`^#/build/github/(?:(${GITHUB_NAME})/(${GITHUB_NAME})/)?([0-9a-f]{16})$`);

export function parseLocationHash(hash: string): { kind: BackendKind; hash: string; repo?: BuildRepo } | null {
  const m = HASH_RE.exec(hash);
  if (m) return { kind: m[1] as BackendKind, hash: m[2] };
  const g = GITHUB_HASH_RE.exec(hash);
  if (!g) return null;
  return g[1] && g[2] ? { kind: 'github', hash: g[3], repo: { owner: g[1], repo: g[2] } } : { kind: 'github', hash: g[3] };
}

function buildAddress(): string {
  return addressOf(build.kind, build.hash, build.repo);
}

function sameRepo(a: BuildRepo | null, b: BuildRepo | null): boolean {
  if (!a || !b) return a === b;
  return `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase();
}

function setLocationHash(value: string): void {
  if (location.hash === value || (value === '' && location.hash === '')) return;
  if (value) {
    location.hash = value;
  } else {
    history.pushState(null, '', location.pathname + location.search);
  }
}

// ---------------------------------------------------------------- 轮询

function apply(gen: number, response: BuildResponse): void {
  if (gen !== generation) return;
  build.response = response;
  build.netError = false;
  if (response.request_hash && !build.hash) build.hash = response.request_hash;
  if (response.status === 202) {
    build.phase = 'running';
    sawPending = true;
    return;
  }
  build.phase = response.status === 200 ? 'done' : 'failed';
  if (sawPending) {
    sawPending = false;
    const title = t(build.phase === 'done' ? 'notify.doneTitle' : 'notify.failedTitle');
    notifyFinished(title, build.summary?.deviceTitle ?? '');
  }
}

async function pullLog(gen: number): Promise<void> {
  if (build.kind !== 'self' || logDone) return;
  try {
    // 一次轮询里最多连读几块，避免日志落后太多。
    for (let i = 0; i < 5; i++) {
      const chunk = await getLog(build.hash, logOffset, token.value);
      if (gen !== generation) return;
      if (chunk.text) {
        const next = build.log + chunk.text;
        build.log = next.length > LOG_LIMIT ? next.slice(next.length - LOG_LIMIT) : next;
      }
      const advanced = chunk.next_offset > logOffset;
      logOffset = chunk.next_offset;
      if (chunk.done) {
        logDone = true;
        return;
      }
      if (!advanced) return;
    }
  } catch {
    // 日志只是辅助信息，拿不到不影响轮询。
  }
}

function schedule(gen: number, delay: number, failures: number): void {
  stopTimer();
  timer = setTimeout(() => void tick(gen, failures), delay);
}

async function tick(gen: number, failures: number): Promise<void> {
  if (gen !== generation) return;
  const target = backendFor(build.kind);
  if (!target) {
    build.phase = build.kind === 'github' ? 'unauthorized' : 'notfound';
    return;
  }
  try {
    const response = await getBuild(target, build.hash, build.summary?.at);
    if (gen !== generation) return;
    apply(gen, response);
    await pullLog(gen);
    if (gen !== generation) return;
    if (build.phase === 'running') {
      schedule(gen, POLL_MS[build.kind], 0);
    } else if (build.kind === 'self' && !logDone) {
      // 构建结束后再补一次日志的尾巴。
      await pullLog(gen);
    }
  } catch (error) {
    if (gen !== generation) return;
    if (error instanceof ApiError && error.status === 404) {
      build.phase = 'notfound';
      // 结果已经不在了：别再把它列在「最近的构建」里。
      forgetSummary(summaryKey(build.kind, build.hash));
      return;
    }
    // GitHub 不认这个令牌：重试也没用，要用户重新连接。（访问太频繁是 429，不在此列。）
    if (build.kind !== 'asu' && error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      build.phase = 'unauthorized';
      return;
    }
    // 网络错误、超时、网关错误等：退避后继续轮询。
    build.netError = true;
    const delay = Math.min(POLL_MS[build.kind] * 2 ** Math.min(failures, 4), MAX_RETRY_MS);
    schedule(gen, delay, failures + 1);
  }
}

function begin(kind: BackendKind, hash: string, repo: BuildRepo | null = null): number {
  stopTimer();
  generation++;
  logOffset = 0;
  logDone = false;
  sawPending = false;
  build.kind = kind;
  build.hash = hash;
  build.repo = kind === 'github' ? repo : null;
  build.response = null;
  build.submitError = null;
  build.netError = false;
  build.log = '';
  build.startedAt = Date.now();
  return generation;
}

/** 提交构建。出错（400/401/403/429/529/网络）时留在表单页并记录 submitError。 */
export async function submitBuild(request: BuildRequest, target: Backend = currentBackend.value, summary?: BuildSummary): Promise<void> {
  if (build.phase === 'submitting') return;
  lastTarget = target.kind === 'asu' ? { ...target } : { ...target, token: '' };
  const gen = begin(target.kind, '', target.kind === 'github' ? { owner: target.owner, repo: target.repo } : null);
  build.phase = 'submitting';
  build.lastRequest = JSON.parse(JSON.stringify(request)) as BuildRequest;
  build.summary = summary ? { ...summary, at: Date.now() } : {
    lanIp: form.lanIp.trim(),
    passwordSet: !!form.password,
    deviceTitle: form.device?.title ?? '',
    at: Date.now(),
    version: form.version,
    ...(target.kind === 'github' ? { repo: { owner: target.owner, repo: target.repo } } : {}),
  };
  // 人机验证的令牌只能用一次：不管这次提交结果如何，用过就换新的。
  const captcha = target.kind === 'self' ? captchaToken.value : '';
  try {
    const response = await postBuild(target, request, captcha).finally(() => {
      if (captcha) resetCaptcha();
    });
    if (gen !== generation) return;
    if (!response.request_hash) {
      throw new ApiError(response.status, response.detail || 'missing request_hash');
    }
    build.hash = response.request_hash;
    saveSummary(summaryKey(target.kind, build.hash), build.summary);
    apply(gen, response);
    setLocationHash(buildAddress());
    await pullLog(gen);
    if (gen === generation && response.status === 202) schedule(gen, POLL_MS[target.kind], 0);
  } catch (error) {
    if (gen !== generation) return;
    build.phase = 'idle';
    if (error instanceof ApiError && error.captchaRequired) {
      if (!captcha) resetCaptcha();
      // 页面上还没有验证控件，说明服务器是在页面打开之后才开启验证的：重新取一次服务器信息。
      if (!captchaConfig.value) void loadOverview();
    }
    // 从失败页重试时地址栏里还留着旧的构建，回到表单时一并清掉。
    setLocationHash('');
    build.submitError =
      error instanceof ApiError
        ? {
            status: error.status,
            detail: error.detail,
            retryAfter: error.retryAfter,
            captcha: error.captchaRequired || undefined,
          }
        : { status: 0, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** 按地址栏里的 hash 恢复一个已有的构建。 */
export function resumeBuild(kind: BackendKind, hash: string, repo: BuildRepo | null = null): void {
  const active = build.phase === 'running' || build.phase === 'done' || build.phase === 'failed';
  if (active && build.kind === kind && build.hash === hash && (kind !== 'github' || sameRepo(build.repo, repo))) return;
  const gen = begin(kind, hash, repo);
  build.phase = 'running';
  build.lastRequest = null;
  lastTarget = null;
  build.summary = readSummaries()[summaryKey(kind, hash)] ?? null;
  void tick(gen, 0);
}

/** 连接好（或换了）GitHub 令牌之后，接着看刚才因为令牌看不了的那次构建。 */
export function recheckBuild(): void {
  if (build.phase !== 'unauthorized') return;
  const gen = begin(build.kind, build.hash, build.repo);
  build.phase = 'running';
  void tick(gen, 0);
}

/** 放弃当前构建视图，回到表单。 */
export function leaveBuild(): void {
  stopTimer();
  generation++;
  build.phase = 'idle';
  lastTarget = null;
  build.lastRequest = null;
  build.hash = '';
  build.repo = null;
  build.response = null;
  build.netError = false;
  build.log = '';
  setLocationHash('');
}

/** 用上一次的请求体重新提交（仅当本次会话里提交过）。 */
export async function retryBuild(): Promise<void> {
  if (!build.lastRequest || !lastTarget || build.phase !== 'failed') return;
  const target = lastTarget;
  if (target.kind === 'github' && (!github.value || !sameRepo(target, github.value))) return leaveBuild();
  if (target.kind === 'self' && captchaConfig.value) return leaveBuild();
  const retry = target.kind === 'asu' ? target : target.kind === 'github'
    ? { ...target, token: github.value!.token } : { ...target, token: token.value };
  await submitBuild(build.lastRequest, retry, build.summary ?? undefined);
}

/** 响应地址栏变化（包括浏览器的前进/后退）。 */
export function syncFromLocation(): void {
  const parsed = parseLocationHash(location.hash);
  if (parsed) {
    resumeBuild(parsed.kind, parsed.hash, parsed.repo ?? null);
  } else if (build.phase !== 'idle' && build.phase !== 'submitting') {
    leaveBuild();
  }
}
