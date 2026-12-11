// 用用户自己的 GitHub Actions 构建：浏览器直接调 GitHub 的接口，令牌不经过本站服务器。
//
// 一次构建 = 用户仓库里构建流程的一次运行。页面生成一个标识，触发运行时带上它；
// 流程用它给运行命名，并把结果发布成标签为 fwgen-<标识> 的 Release，说明里带着结果数据。
import { ApiError, isRecord, raw, type RawResponse } from '../http';
import type { BuildRequest, BuildResponse, ImagebuilderStatus } from '../types';
import {
  RUN_NAME_PREFIX,
  STEP_IMAGE,
  STEP_MANIFEST,
  STEP_PREPARE,
  STEP_PUBLISH,
  WORKFLOW_FILE,
  WORKFLOW_PATH,
  workflowYaml,
} from './workflow';

export const GITHUB_API = 'https://api.github.com';
export const DEFAULT_REPO = 'fwgen-builder';
/** workflow_dispatch 的输入总长上限是 65535 个字符，留一点余量。 */
export const MAX_REQUEST_LENGTH = 60_000;
/** 触发之后，运行要过一会儿才出现在列表里；这段时间内找不到不算丢失。 */
const RUN_GRACE_MS = 90_000;
const DISPATCH_ATTEMPTS = 6;
const DISPATCH_RETRY_MS = 2500;

export interface GithubTarget {
  token: string;
  owner: string;
  repo: string;
  /** 默认分支：流程文件在这上面，运行也从这里触发。 */
  branch: string;
}

export interface GithubConnection {
  login: string;
  owner: string;
  repo: string;
  branch: string;
  private: boolean;
  /** 这次连接时新建了仓库。 */
  created: boolean;
}

/** 连接失败的原因，界面按它给出对应的说明。 */
export type ConnectProblem = 'token' | 'repoName' | 'repoMissing' | 'createDenied' | 'workflowDenied' | 'archived';

export class ConnectError extends Error {
  readonly problem: ConnectProblem;

  constructor(problem: ConnectProblem, detail = '') {
    super(detail || problem);
    this.name = 'ConnectError';
    this.problem = problem;
  }
}

function message(res: RawResponse): string {
  return isRecord(res.json) && typeof res.json.message === 'string' ? res.json.message : `HTTP ${res.status}`;
}

function toError(res: RawResponse): ApiError {
  const retry = Number(res.headers.get('Retry-After'));
  return new ApiError(res.status, `GitHub: ${message(res)}`, Number.isFinite(retry) && retry > 0 ? retry : undefined);
}

function call(token: string, method: string, path: string, body?: unknown): Promise<RawResponse> {
  return raw(`${GITHUB_API}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function repoPath(target: { owner: string; repo: string }): string {
  return `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
}

function encodeBase64(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(encoded: string): string {
  const binary = atob(encoded.replace(/\s+/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** `仓库名` 或 `所有者/仓库名`；不合法时为 null。 */
export function parseRepo(input: string, login: string): { owner: string; repo: string } | null {
  const parts = (input.trim() || DEFAULT_REPO).split('/');
  const [owner, repo] = parts.length === 1 ? [login, parts[0]!] : [parts[0]!, parts[1]!];
  if (parts.length > 2 || !NAME_RE.test(owner) || !NAME_RE.test(repo) || /^\.+$/.test(repo)) return null;
  return { owner, repo };
}

/**
 * 核对令牌，准备好用来构建的仓库：没有就新建一个私有仓库，再把构建流程文件放进去
 * （已有且内容一致时不动）。
 */
export async function githubConnect(token: string, repoInput: string): Promise<GithubConnection> {
  const user = await call(token, 'GET', '/user');
  if (user.status === 401) throw new ConnectError('token');
  if (user.status !== 200 || !isRecord(user.json) || typeof user.json.login !== 'string') throw toError(user);
  const login = user.json.login;

  const name = parseRepo(repoInput, login);
  if (!name) throw new ConnectError('repoName');

  let created = false;
  let info = await call(token, 'GET', repoPath(name));
  if (info.status === 404) {
    // 别人名下的仓库不替人创建：多半是名字写错了，或者令牌看不到它。
    if (name.owner.toLowerCase() !== login.toLowerCase()) throw new ConnectError('repoMissing');
    info = await call(token, 'POST', '/user/repos', {
      name: name.repo,
      private: true,
      auto_init: true,
      description: 'Firmware builds started from the ImmortalWrt firmware builder site',
    });
    if (info.status === 403 || info.status === 404) throw new ConnectError('createDenied', message(info));
    if (info.status !== 201) throw toError(info);
    created = true;
  } else if (info.status !== 200) {
    throw toError(info);
  }
  if (!isRecord(info.json)) throw toError(info);
  if (info.json.archived === true || info.json.disabled === true) throw new ConnectError('archived');
  const owner = isRecord(info.json.owner) && typeof info.json.owner.login === 'string' ? info.json.owner.login : name.owner;
  const repo = typeof info.json.name === 'string' ? info.json.name : name.repo;
  const branch = typeof info.json.default_branch === 'string' ? info.json.default_branch : 'main';
  const target = { owner, repo };

  const wanted = workflowYaml();
  const filePath = `${repoPath(target)}/contents/${WORKFLOW_PATH}`;
  const existing = await call(token, 'GET', filePath);
  let sha: string | undefined;
  if (existing.status === 200 && isRecord(existing.json) && typeof existing.json.sha === 'string') {
    sha = existing.json.sha;
    let current = '';
    try {
      current = typeof existing.json.content === 'string' ? decodeBase64(existing.json.content) : '';
    } catch {
      current = '';
    }
    if (current === wanted) sha = 'same';
  } else if (existing.status !== 404) {
    throw toError(existing);
  }
  if (sha !== 'same') {
    const put = await call(token, 'PUT', filePath, {
      message: sha ? 'fwgen: update the build workflow' : 'fwgen: add the build workflow',
      content: encodeBase64(wanted),
      ...(sha ? { sha } : {}),
    });
    // 没有 workflow 权限的令牌写不了 .github/workflows 下的文件，GitHub 对此回 404 或 403。
    if (put.status === 403 || put.status === 404) throw new ConnectError('workflowDenied', message(put));
    if (put.status !== 200 && put.status !== 201) throw toError(put);
  }

  return { login, owner, repo, branch, private: info.json.private === true, created };
}

/** 每次构建的标识：16 位十六进制。 */
export function newBuildId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const BUILD_ID_RE = /^[0-9a-f]{16}$/;

export function releaseTag(id: string): string {
  return `fwgen-${id}`;
}

interface RunEntry {
  /** 第一次问起这个构建的时间。 */
  since: number;
  runId?: number;
}

const runs = new Map<string, RunEntry>();

function entryFor(target: GithubTarget, id: string): RunEntry {
  const key = `${target.owner}/${target.repo}/${id}`.toLowerCase();
  let entry = runs.get(key);
  if (!entry) {
    entry = { since: Date.now() };
    runs.set(key, entry);
  }
  return entry;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 触发一次构建。返回的 request_hash 就是这次构建的标识。 */
export async function githubDispatch(
  target: GithubTarget,
  request: BuildRequest,
  retryMs = DISPATCH_RETRY_MS,
): Promise<BuildResponse> {
  if (!target.token) throw new ApiError(401, 'GitHub is not connected');
  const payload = JSON.stringify(request);
  if (payload.length > MAX_REQUEST_LENGTH) {
    throw new ApiError(400, `The build request is too long for GitHub (${payload.length} characters)`);
  }
  const id = newBuildId();
  const path = `${repoPath(target)}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
  const body = { ref: target.branch, inputs: { request_id: id, request: payload } };
  let res = await call(target.token, 'POST', path, body);
  // 流程文件刚放进去时，GitHub 要过几秒才认得它。
  for (let attempt = 1; attempt < DISPATCH_ATTEMPTS && (res.status === 404 || res.status === 422); attempt++) {
    await wait(retryMs);
    res = await call(target.token, 'POST', path, body);
  }
  if (res.status !== 204 && res.status !== 200) throw toError(res);
  entryFor(target, id);
  return { status: 202, detail: 'queued', imagebuilder_status: 'queued', request_hash: id };
}

const STEP_STAGE: Record<string, ImagebuilderStatus> = {
  [STEP_PREPARE]: 'download_imagebuilder',
  [STEP_MANIFEST]: 'validate_manifest',
  [STEP_IMAGE]: 'building_image',
  [STEP_PUBLISH]: 'building_image',
};

interface Step {
  name: string;
  status: string;
  conclusion: string | null;
}

interface Job {
  id: number;
  steps: Step[];
}

async function firstJob(target: GithubTarget, runId: number): Promise<Job | null> {
  const res = await call(target.token, 'GET', `${repoPath(target)}/actions/runs/${runId}/jobs?per_page=5`);
  if (res.status !== 200 || !isRecord(res.json) || !Array.isArray(res.json.jobs)) return null;
  const job: unknown = res.json.jobs[0];
  if (!isRecord(job) || typeof job.id !== 'number') return null;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  return {
    id: job.id,
    steps: steps.filter(isRecord).map((step) => ({
      name: String(step.name ?? ''),
      status: String(step.status ?? ''),
      conclusion: typeof step.conclusion === 'string' ? step.conclusion : null,
    })),
  };
}

/**
 * 一次失败的原因：流程里用 `::error title=fwgen::` 报出的说明；没有的话，用 GitHub 自己给这个作业
 * 标的错误（比如账号额度用完、作业没能启动）。拿不到（令牌没有权限等）时为空串。
 */
async function failureReason(target: GithubTarget, jobId: number): Promise<string> {
  const res = await call(target.token, 'GET', `${repoPath(target)}/check-runs/${jobId}/annotations`);
  if (res.status !== 200 || !Array.isArray(res.json)) return '';
  const notes = res.json.filter(isRecord).filter((note) => typeof note.message === 'string' && note.message);
  const own = notes.filter((note) => note.title === 'fwgen');
  if (own.length) return own.map((note) => String(note.message)).join('\n');
  return notes
    .filter((note) => note.annotation_level === 'failure')
    .map((note) => String(note.message))
    // 每个失败的步骤都会带上这一句，它什么也没说明。
    .filter((text) => !/^Process completed with exit code \d+\.?$/.test(text))
    .map((text) => `GitHub: ${text}`)
    .join('\n');
}

/** 从 Release 的说明里取出流程写进去的结果数据。 */
export function parseResult(body: string): Record<string, unknown> | null {
  const match = /<!-- fwgen-result ([A-Za-z0-9+/=]+) -->/.exec(body);
  if (!match) return null;
  try {
    const parsed: unknown = JSON.parse(decodeBase64(match[1]!));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function releaseResult(target: GithubTarget, id: string): Promise<BuildResponse | null> {
  const tag = releaseTag(id);
  const res = await call(target.token, 'GET', `${repoPath(target)}/releases/tags/${tag}`);
  if (res.status === 404) return null;
  if (res.status !== 200 || !isRecord(res.json)) throw toError(res);
  const result = parseResult(typeof res.json.body === 'string' ? res.json.body : '');
  if (!result) return null;
  return { ...(result as Partial<BuildResponse>), status: 200, detail: 'done', request_hash: id, bin_dir: tag };
}

/** 一次构建现在的状态，形状和自建后端的轮询结果一样。找不到时抛 404。 */
export async function githubBuildStatus(target: GithubTarget, id: string): Promise<BuildResponse> {
  if (!target.token || !BUILD_ID_RE.test(id)) throw new ApiError(404, 'Unknown build');
  const entry = entryFor(target, id);
  const base = repoPath(target);

  if (entry.runId === undefined) {
    const list = await call(
      target.token,
      'GET',
      `${base}/actions/workflows/${WORKFLOW_FILE}/runs?event=workflow_dispatch&per_page=30`,
    );
    if (list.status !== 200 || !isRecord(list.json) || !Array.isArray(list.json.workflow_runs)) throw toError(list);
    const title = `${RUN_NAME_PREFIX}${id}`;
    const found = list.json.workflow_runs.filter(isRecord).find((run) => run.display_title === title);
    if (!found || typeof found.id !== 'number') {
      // 比较早的构建可能已经不在最近的运行里了，但它的 Release 还在。
      const published = await releaseResult(target, id);
      if (published) return published;
      if (Date.now() - entry.since < RUN_GRACE_MS) {
        return { status: 202, detail: 'queued', imagebuilder_status: 'queued', request_hash: id };
      }
      throw new ApiError(404, 'Unknown build');
    }
    entry.runId = found.id;
  }

  const res = await call(target.token, 'GET', `${base}/actions/runs/${entry.runId}`);
  if (res.status !== 200 || !isRecord(res.json)) throw toError(res);
  const run = res.json;
  const logUrl = typeof run.html_url === 'string' ? run.html_url : undefined;
  const common = { request_hash: id, log_url: logUrl };

  if (run.status !== 'completed') {
    let stage: ImagebuilderStatus = 'queued';
    if (run.status === 'in_progress') {
      const job = await firstJob(target, entry.runId);
      const current = job?.steps.find((step) => step.status === 'in_progress');
      stage = (current && STEP_STAGE[current.name]) || 'init';
    }
    return { ...common, status: 202, detail: String(run.status), imagebuilder_status: stage };
  }

  if (run.conclusion === 'success') {
    const published = await releaseResult(target, id);
    if (published) return { ...published, log_url: published.log_url ?? logUrl };
    return { ...common, status: 500, detail: 'The release of this build no longer exists', imagebuilder_status: 'failed' };
  }

  const job = await firstJob(target, entry.runId);
  const failed = job?.steps.find((step) => step.conclusion === 'failure');
  const reason = job ? await failureReason(target, job.id) : '';
  const [headline, ...rest] = reason.split('\n');
  const detail =
    headline ||
    (run.conclusion === 'cancelled'
      ? 'The run was cancelled'
      : run.conclusion === 'timed_out'
        ? 'The build timed out'
        : failed
          ? `The step "${failed.name}" failed`
          : `The run ended with "${String(run.conclusion)}"`);
  return { ...common, status: 500, detail, stderr: rest.join('\n') || undefined, imagebuilder_status: 'failed' };
}

/** Release 里一个文件的下载地址。私有仓库要在浏览器里登录了 GitHub 才能下载。 */
export function githubImageUrl(target: { owner: string; repo: string }, tag: string, name: string): string {
  return `https://github.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

/** 仅供测试：忘掉记下的运行。 */
export function resetGithubRuns(): void {
  runs.clear();
}
