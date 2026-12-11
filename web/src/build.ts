// 构建流程：提交、轮询、实时日志，以及与地址栏 hash 的同步。
import { reactive } from 'vue';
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
  const at = build.kind === 'github' && build.repo ? `${build.repo.owner}/${build.repo.repo}/` : '';
  return `#/build/${build.kind}/${at}${build.hash}`;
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
      return;
    }
    // GitHub 不认这个令牌：重试也没用，要用户重新连接。（访问太频繁是 429，不在此列。）
    if (build.kind === 'github' && error instanceof ApiError && (error.status === 401 || error.status === 403)) {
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
export async function submitBuild(request: BuildRequest): Promise<void> {
  const target = currentBackend.value;
  const gen = begin(target.kind, '', target.kind === 'github' ? { owner: target.owner, repo: target.repo } : null);
  build.phase = 'submitting';
  build.lastRequest = request;
  build.summary = {
    lanIp: form.lanIp.trim(),
    passwordSet: !!form.password,
    deviceTitle: form.device?.title ?? '',
    at: Date.now(),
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
  build.hash = '';
  build.repo = null;
  build.response = null;
  build.netError = false;
  build.log = '';
  setLocationHash('');
}

/** 用上一次的请求体重新提交（仅当本次会话里提交过）。 */
export async function retryBuild(): Promise<void> {
  if (build.lastRequest) await submitBuild(build.lastRequest);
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
