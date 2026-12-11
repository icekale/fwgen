// 最底层的 HTTP 访问：带超时的 fetch，以及统一的错误类型。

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

export const DEFAULT_TIMEOUT_MS = 30_000;

export interface RawResponse {
  status: number;
  /** 解析出的 JSON；响应不是 JSON 时为 null。 */
  json: unknown;
  text: string;
  headers: Headers;
}

export async function raw(url: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<RawResponse> {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
