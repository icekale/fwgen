// HTTP 访问层。自建后端与官方 ASU 共用一套提交/轮询函数。
import type {
  AdminToken,
  AdminStats,
  AdminTokens,
  AsuOverview,
  BuildRequest,
  BuildResponse,
  FilesUploadResponse,
  LogChunk,
  MetaOverview,
  NewTokenSpec,
  Overview,
  PackagesResponse,
  TargetProfiles,
} from './types';
import { githubBuildStatus, githubDispatch, githubImageUrl } from './github/client';
import { ApiError, isRecord, raw, type RawResponse } from './http';

export { ApiError };

/**
 * 构建后端。本站的令牌只存在于 `self` 分支上，GitHub 的令牌只存在于 `github` 分支上，
 * 类型上就保证了它们不可能被带到别处的请求里。
 */
export type Backend =
  | { kind: 'self'; token: string }
  | { kind: 'asu'; url: string }
  /** 在用户自己的 GitHub 仓库里用 Actions 构建。还没连接时 token 为空。 */
  | { kind: 'github'; token: string; owner: string; repo: string; branch: string };

const UPLOAD_TIMEOUT_MS = 300_000;

/** 从错误响应里取出可读的说明。兼容 FastAPI 校验错误的数组形式。 */
export function extractDetail(json: unknown, fallback: string): string {
  if (isRecord(json)) {
    const detail = json.detail;
    if (typeof detail === 'string' && detail) return detail;
    if (Array.isArray(detail)) {
      const parts = detail.map((entry) => {
        if (isRecord(entry)) {
          const loc = Array.isArray(entry.loc) ? entry.loc.filter((p) => p !== 'body').join('.') : '';
          const msg = typeof entry.msg === 'string' ? entry.msg : JSON.stringify(entry);
          return loc ? `${loc}: ${msg}` : msg;
        }
        return String(entry);
      });
      if (parts.length) return parts.join('; ');
    }
    if (typeof json.message === 'string' && json.message) return json.message;
  }
  return fallback;
}

function toApiError(res: RawResponse): ApiError {
  const fallback = res.json === null && res.text ? res.text.slice(0, 200).trim() : `HTTP ${res.status}`;
  const detail = extractDetail(res.json, fallback || `HTTP ${res.status}`);
  let retryAfter: number | undefined;
  if (isRecord(res.json) && typeof res.json.retry_after === 'number') {
    retryAfter = res.json.retry_after;
  } else {
    const header = Number(res.headers.get('Retry-After'));
    if (Number.isFinite(header) && header > 0) retryAfter = header;
  }
  const captchaRequired = isRecord(res.json) && res.json.captcha_required === true;
  return new ApiError(res.status, detail, retryAfter, captchaRequired);
}

async function getJson<T>(url: string, headers?: Record<string, string>): Promise<T> {
  const res = await raw(url, { headers });
  if (res.status !== 200 || res.json === null) throw toApiError(res);
  return res.json as T;
}

function authHeaders(token: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

type ServerBackend = Exclude<Backend, { kind: 'github' }>;

function backendHeaders(backend: ServerBackend): Record<string, string> {
  return backend.kind === 'self' ? authHeaders(backend.token) : {};
}

function backendBase(backend: ServerBackend): string {
  return backend.kind === 'self' ? '' : backend.url.replace(/\/+$/, '');
}

function seg(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/');
}

export function fetchOverview(token: string): Promise<Overview> {
  return getJson<Overview>('/api/v1/overview', authHeaders(token));
}

export function fetchAsuOverview(asuUrl: string): Promise<AsuOverview> {
  return getJson<AsuOverview>(`${asuUrl.replace(/\/+$/, '')}/api/v1/overview`);
}

export function fetchMetaOverview(version: string): Promise<MetaOverview> {
  return getJson<MetaOverview>(`/api/v1/meta/${seg(version)}/overview`);
}

export function fetchProfiles(version: string, target: string): Promise<TargetProfiles> {
  return getJson<TargetProfiles>(`/api/v1/meta/${seg(version)}/${seg(target)}/profiles`);
}

export function fetchPackages(version: string, target: string): Promise<PackagesResponse> {
  return getJson<PackagesResponse>(`/api/v1/meta/${seg(version)}/${seg(target)}/packages`);
}

/** [扩展] 软件包大小和依赖，用来估算固件体积。 */
export function fetchSizes(version: string, target: string): Promise<unknown> {
  return getJson<unknown>(`/api/v1/meta/${seg(version)}/${seg(target)}/sizes`);
}

/**
 * 把一次构建请求/轮询的响应归一成 BuildResponse。
 * 200（完成）、202（排队/构建中）和带 JSON 说明的 500（构建失败）都是正常结果，
 * 其余状态码抛 ApiError。
 */
function toBuildResponse(res: RawResponse): BuildResponse {
  const ok = res.status === 200 || res.status === 202 || res.status === 500;
  if (!ok || !isRecord(res.json)) throw toApiError(res);
  const body = res.json as unknown as BuildResponse;
  const detail = extractDetail(res.json, '');
  return { ...body, status: res.status, detail };
}

/** 去掉所选后端不认识的扩展字段：文件包只有自建后端有，镜像选项官方 ASU 没有。 */
export function buildPayload(backend: Backend, request: BuildRequest): BuildRequest {
  if (backend.kind === 'self') return request;
  const { image, files_id: _filesId, ...rest } = request;
  return backend.kind === 'github' && image ? { ...rest, image } : rest;
}

/**
 * 提交构建。`captchaToken` 是人机验证的一次性令牌，只会发给自建后端。
 */
export async function postBuild(
  backend: Backend,
  request: BuildRequest,
  captchaToken = '',
): Promise<BuildResponse> {
  if (backend.kind === 'github') return githubDispatch(backend, buildPayload(backend, request));
  const captcha: Record<string, string> =
    backend.kind === 'self' && captchaToken ? { 'X-Captcha-Token': captchaToken } : {};
  const res = await raw(`${backendBase(backend)}/api/v1/build`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...backendHeaders(backend), ...captcha },
    body: JSON.stringify(buildPayload(backend, request)),
  });
  return toBuildResponse(res);
}

/** startedAt：页面记下的提交时间，GitHub 后端用它判断「刚触发、运行还没出现」。 */
export async function getBuild(backend: Backend, hash: string, startedAt?: number): Promise<BuildResponse> {
  if (backend.kind === 'github') return githubBuildStatus(backend, hash, startedAt);
  const res = await raw(`${backendBase(backend)}/api/v1/build/${encodeURIComponent(hash)}`, {
    headers: backendHeaders(backend),
  });
  return toBuildResponse(res);
}

export function getLog(hash: string, offset: number, token: string): Promise<LogChunk> {
  return getJson<LogChunk>(
    `/api/v1/build/${encodeURIComponent(hash)}/log?offset=${offset}`,
    authHeaders(token),
  );
}

export async function uploadFiles(file: File, token: string): Promise<FilesUploadResponse> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await raw(
    '/api/v1/files',
    { method: 'POST', headers: authHeaders(token), body: form },
    UPLOAD_TIMEOUT_MS,
  );
  if (res.status !== 200 || !isRecord(res.json) || typeof res.json.files_id !== 'string') {
    throw toApiError(res);
  }
  return res.json as unknown as FilesUploadResponse;
}

export function imageUrl(backend: Backend, binDir: string, name: string): string {
  if (backend.kind === 'github') return githubImageUrl(backend, binDir, name);
  return `${backendBase(backend)}/store/${seg(binDir)}/${encodeURIComponent(name)}`;
}

export async function authorizeDownload(hash: string, token: string): Promise<void> {
  const res = await raw(`/api/v1/build/${encodeURIComponent(hash)}/download-session`, {
    method: 'POST', headers: authHeaders(token), cache: 'no-store',
  });
  if (res.status !== 200) throw toApiError(res);
}

export async function shareDownload(hash: string, name: string, token: string): Promise<string> {
  const res = await raw(`/api/v1/build/${encodeURIComponent(hash)}/download-session`, {
    method: 'POST', headers: { ...authHeaders(token), 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
  });
  if (res.status !== 200 || !isRecord(res.json) || typeof res.json.share !== 'string') throw toApiError(res);
  return `${location.origin}${location.pathname}#/download/${res.json.share}`;
}

export async function revokeDownloads(hash: string, token: string): Promise<void> {
  const res = await raw(`/api/v1/build/${encodeURIComponent(hash)}/download-session`, {
    method: 'DELETE', headers: authHeaders(token),
  });
  if (res.status !== 200) throw toApiError(res);
}

export async function redeemDownload(share: string): Promise<{ name: string; url: string }> {
  const res = await raw('/api/v1/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ share }),
  });
  if (res.status !== 200 || !isRecord(res.json) || typeof res.json.hash !== 'string' || typeof res.json.name !== 'string') {
    throw toApiError(res);
  }
  return { name: res.json.name, url: imageUrl({ kind: 'self', token: '' }, res.json.hash, res.json.name) };
}

// ---------------------------------------------------------------- 管理页面

async function adminCall(password: string, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await raw(`/api/v1/admin${path}`, {
    method,
    cache: 'no-store',
    headers: { ...authHeaders(password), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if ((res.status !== 200 && res.status !== 201) || !isRecord(res.json)) throw toApiError(res);
  return res.json;
}

export async function adminListTokens(password: string): Promise<AdminTokens> {
  const json = await adminCall(password, 'GET', '/tokens');
  if (!Array.isArray(json.tokens) || !Array.isArray(json.configured)) throw new ApiError(502, 'Unexpected response');
  return json as unknown as AdminTokens;
}

/** 创建一个令牌。返回的 token 是它唯一一次以明文出现。 */
export async function adminCreateToken(password: string, spec: NewTokenSpec): Promise<{ token: string; entry: AdminToken }> {
  const json = await adminCall(password, 'POST', '/tokens', spec);
  if (typeof json.token !== 'string' || !isRecord(json.entry)) throw new ApiError(502, 'Unexpected response');
  return { token: json.token, entry: json.entry as unknown as AdminToken };
}

export async function adminSetTokenDisabled(password: string, id: string, disabled: boolean): Promise<AdminToken> {
  const json = await adminCall(password, 'PATCH', `/tokens/${encodeURIComponent(id)}`, { disabled });
  if (!isRecord(json.entry)) throw new ApiError(502, 'Unexpected response');
  return json.entry as unknown as AdminToken;
}

export async function adminFetchStats(password: string): Promise<AdminStats> {
  const json = await adminCall(password, 'GET', '/stats');
  if (!isRecord(json.totals) || !isRecord(json.days) || !isRecord(json.disk)) throw new ApiError(502, 'Unexpected response');
  return json as unknown as AdminStats;
}

export async function adminDeleteToken(password: string, id: string): Promise<void> {
  await adminCall(password, 'DELETE', `/tokens/${encodeURIComponent(id)}`);
}
