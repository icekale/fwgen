// HTTP 访问层。自建后端与官方 ASU 共用一套提交/轮询函数。
import type {
  AsuOverview,
  BuildRequest,
  BuildResponse,
  FilesUploadResponse,
  LogChunk,
  MetaOverview,
  Overview,
  PackagesResponse,
  TargetProfiles,
} from './types';

/**
 * 构建后端。令牌只存在于 `self` 分支上，
 * 类型上就保证了它不可能被带到官方 ASU 的请求里。
 */
export type Backend = { kind: 'self'; token: string } | { kind: 'asu'; url: string };

export class ApiError extends Error {
  /** HTTP 状态码；网络错误或超时为 0。 */
  readonly status: number;
  readonly detail: string;
  readonly retryAfter?: number;
  /** 服务器要求（重新）完成人机验证。 */
  readonly captchaRequired: boolean;

  constructor(status: number, detail: string, retryAfter?: number, captchaRequired = false) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    this.retryAfter = retryAfter;
    this.captchaRequired = captchaRequired;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 300_000;

interface RawResponse {
  status: number;
  /** 解析出的 JSON；响应不是 JSON 时为 null。 */
  json: unknown;
  text: string;
  headers: Headers;
}

async function raw(url: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<RawResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { ...init, signal: controller.signal });
    text = await response.text();
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === 'AbortError';
    throw new ApiError(0, aborted ? 'timeout' : error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function backendHeaders(backend: Backend): Record<string, string> {
  return backend.kind === 'self' ? authHeaders(backend.token) : {};
}

function backendBase(backend: Backend): string {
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

/** 发给官方 ASU 时去掉自建后端的扩展字段。 */
export function buildPayload(backend: Backend, request: BuildRequest): BuildRequest {
  if (backend.kind === 'self') return request;
  const { image: _image, files_id: _filesId, ...rest } = request;
  return rest;
}

/**
 * 提交构建。`captchaToken` 是人机验证的一次性令牌，只会发给自建后端。
 */
export async function postBuild(
  backend: Backend,
  request: BuildRequest,
  captchaToken = '',
): Promise<BuildResponse> {
  const captcha: Record<string, string> =
    backend.kind === 'self' && captchaToken ? { 'X-Captcha-Token': captchaToken } : {};
  const res = await raw(`${backendBase(backend)}/api/v1/build`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...backendHeaders(backend), ...captcha },
    body: JSON.stringify(buildPayload(backend, request)),
  });
  return toBuildResponse(res);
}

export async function getBuild(backend: Backend, hash: string): Promise<BuildResponse> {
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
  return `${backendBase(backend)}/store/${seg(binDir)}/${encodeURIComponent(name)}`;
}
