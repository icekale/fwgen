// 用 GitHub Actions 构建：流程文件、连接仓库、触发和查询。GitHub 的接口用假的 fetch 代替。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, buildPayload } from '../src/api';
import {
  ConnectError,
  GITHUB_API,
  githubBuildStatus,
  githubConnect,
  githubDispatch,
  githubImageUrl,
  parseRepo,
  parseResult,
  resetGithubRuns,
} from '../src/github/client';
import { WORKFLOW_PATH, workflowYaml } from '../src/github/workflow';
import type { BuildRequest } from '../src/types';
import { installFetch, type FakeServer } from './helpers';

const TOKEN = 'ghp_test_token';
const REPO = `${GITHUB_API}/repos/alice/fwgen-builder`;
const TARGET = { token: TOKEN, owner: 'alice', repo: 'fwgen-builder', branch: 'main' };
const REQUEST: BuildRequest = {
  version: '25.12.2',
  target: 'x86/64',
  profile: 'generic',
  packages: ['luci', '-ppp'],
  diff_packages: false,
  defaults: '#!/bin/sh\necho "密码"\n',
};

function base64(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}

function unbase64(encoded: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)));
}

let server: FakeServer;

beforeEach(() => {
  server = installFetch();
  resetGithubRuns();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('workflow file', () => {
  const yaml = workflowYaml();

  it('names each run after the build, and reads the request from the event, not the environment', () => {
    expect(yaml).toContain('run-name: fwgen ${{ inputs.request_id }}');
    expect(yaml).toContain("jq -er '.inputs.request' \"$GITHUB_EVENT_PATH\"");
    // 运行日志会打印环境变量，请求里可能有密码。
    expect(yaml).not.toMatch(/\$\{\{\s*inputs\.request\s*\}\}/);
  });

  it('embeds the build script as one indented block that ends where it should', () => {
    const lines = yaml.split('\n');
    const start = lines.findIndex((line) => line.includes("<<'FWGEN_SCRIPT_END'"));
    const end = lines.findIndex((line) => line.trim() === 'FWGEN_SCRIPT_END');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start + 100);
    for (const line of lines.slice(start + 1, end + 1)) {
      expect(line === '' || line.startsWith(' '.repeat(10)), line).toBe(true);
    }
    const script = lines.slice(start + 1, end).join('\n');
    expect(script).toContain('#!/usr/bin/env bash');
    // 脚本里不能有会被 Actions 当成表达式的写法，也不能有制表符（YAML 缩进不认）。
    expect(script).not.toContain('${{');
    expect(script).not.toContain('\t');
    expect(yaml).not.toContain('\r');
  });

  it('runs the four steps the progress display knows about, and may publish releases', () => {
    for (const step of ['Prepare ImageBuilder', 'Check packages', 'Build image', 'Publish']) {
      expect(yaml).toContain(`- name: ${step}\n`);
    }
    expect(yaml).toMatch(/permissions:\n {2}contents: write\n/);
  });

  it('only cleans up the releases it made itself, and never becomes the latest release', () => {
    // 用户连的可能是一个已有的仓库，里面有他自己的 fwgen-1.0 之类的发布。
    expect(yaml).toContain('select(.tagName | test("^fwgen-[0-9a-f]{16}$"))');
    expect(yaml).not.toContain('startswith(');
    expect(yaml).toContain('gh release create "$tag" --latest=false ');
  });
});

describe('parseRepo', () => {
  it('accepts a name or owner/name, and falls back to the default', () => {
    expect(parseRepo('', 'alice')).toEqual({ owner: 'alice', repo: 'fwgen-builder' });
    expect(parseRepo(' my-fw ', 'alice')).toEqual({ owner: 'alice', repo: 'my-fw' });
    expect(parseRepo('acme/fw.builds', 'alice')).toEqual({ owner: 'acme', repo: 'fw.builds' });
  });

  it('rejects anything that could reach another path', () => {
    for (const bad of ['a/b/c', '../x', 'a b', 'x/..', '/x', 'x?y']) expect(parseRepo(bad, 'alice'), bad).toBeNull();
  });
});

describe('githubConnect', () => {
  function user(): void {
    server.on('GET', `${GITHUB_API}/user`, () => ({ body: { login: 'alice' } }));
  }

  it('creates a private repository and installs the workflow when neither exists', async () => {
    user();
    server.on('POST', `${GITHUB_API}/user/repos`, () => ({
      status: 201,
      body: { name: 'fwgen-builder', owner: { login: 'alice' }, private: true, default_branch: 'main' },
    }));
    server.on('PUT', `${REPO}/contents/${WORKFLOW_PATH}`, () => ({ status: 201, body: { content: {} } }));

    const connection = await githubConnect(TOKEN, '');
    expect(connection).toEqual({
      login: 'alice',
      owner: 'alice',
      repo: 'fwgen-builder',
      branch: 'main',
      private: true,
      created: true,
    });
    const create = server.calls.find((call) => call.method === 'POST');
    expect(create?.body).toMatchObject({ name: 'fwgen-builder', private: true, auto_init: true });
    const put = server.calls.find((call) => call.method === 'PUT');
    const sent = put?.body as { content: string; sha?: string };
    expect(unbase64(sent.content)).toBe(workflowYaml());
    expect(sent.sha).toBeUndefined();
    // 令牌只发给 GitHub。
    expect(server.calls.every((call) => call.url.startsWith(`${GITHUB_API}/`))).toBe(true);
    expect(server.calls.every((call) => call.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    // GitHub 的响应允许缓存一分钟，浏览器会用缓存应答；每个请求都要绕开它。
    expect(server.calls.every((call) => call.cache === 'no-store')).toBe(true);
  });

  it('leaves an up-to-date workflow alone and replaces an outdated one', async () => {
    user();
    server.on('GET', REPO, () => ({
      body: { name: 'fwgen-builder', owner: { login: 'alice' }, private: false, default_branch: 'trunk' },
    }));
    server.on('GET', `${REPO}/contents/${WORKFLOW_PATH}`, () => ({
      body: { sha: 'abc', content: base64(workflowYaml()).replace(/(.{60})/g, '$1\n') },
    }));
    const connection = await githubConnect(TOKEN, 'fwgen-builder');
    expect(connection).toMatchObject({ private: false, branch: 'trunk', created: false });
    expect(server.calls.some((call) => call.method === 'PUT')).toBe(false);

    server.on('GET', `${REPO}/contents/${WORKFLOW_PATH}`, () => ({ body: { sha: 'old', content: base64('name: old\n') } }));
    server.on('PUT', `${REPO}/contents/${WORKFLOW_PATH}`, () => ({ body: {} }));
    await githubConnect(TOKEN, 'alice/fwgen-builder');
    const put = server.calls.find((call) => call.method === 'PUT');
    expect(put?.body).toMatchObject({ sha: 'old' });
  });

  it('explains what is wrong with the token or the repository', async () => {
    server.on('GET', `${GITHUB_API}/user`, () => ({ status: 401, body: { message: 'Bad credentials' } }));
    await expect(githubConnect(TOKEN, '')).rejects.toMatchObject({ problem: 'token' });

    user();
    await expect(githubConnect(TOKEN, 'a/b/c')).rejects.toMatchObject({ problem: 'repoName' });
    // 别人名下的仓库不存在时不去创建。
    await expect(githubConnect(TOKEN, 'acme/fw')).rejects.toMatchObject({ problem: 'repoMissing' });
    expect(server.calls.some((call) => call.method === 'POST')).toBe(false);

    server.on('POST', `${GITHUB_API}/user/repos`, () => ({ status: 403, body: { message: 'Resource not accessible' } }));
    await expect(githubConnect(TOKEN, '')).rejects.toMatchObject({ problem: 'createDenied' });

    server.on('GET', REPO, () => ({ body: { name: 'fwgen-builder', owner: { login: 'alice' }, private: true, default_branch: 'main' } }));
    server.on('PUT', `${REPO}/contents/${WORKFLOW_PATH}`, () => ({ status: 404, body: { message: 'Not Found' } }));
    const denied = await githubConnect(TOKEN, '').catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(ConnectError);
    expect(denied).toMatchObject({ problem: 'workflowDenied' });

    server.on('GET', REPO, () => ({ body: { name: 'fwgen-builder', archived: true } }));
    await expect(githubConnect(TOKEN, '')).rejects.toMatchObject({ problem: 'archived' });
  });
});

describe('githubDispatch', () => {
  beforeEach(() => {
    server.on('GET', REPO, () => ({ body: { private: true, default_branch: 'main' } }));
  });
  const url = `${REPO}/actions/workflows/fwgen-build.yml/dispatches`;
  const fileUrl = `${REPO}/contents/${WORKFLOW_PATH}`;
  const dispatches = () => server.calls.filter((call) => call.url === url);

  /** 仓库里已经有和本站一致的流程文件。 */
  function installed(): void {
    server.on('GET', fileUrl, () => ({ body: { sha: 'abc', content: base64(workflowYaml()) } }));
  }

  it('checks current visibility and branch before sending the script', async () => {
    installed();
    server.on('GET', REPO, () => ({ body: { private: false, default_branch: 'changed' } }));
    await expect(githubDispatch(TARGET, REQUEST)).rejects.toMatchObject({ status: 403 });
    expect(dispatches()).toHaveLength(0);
    server.on('GET', REPO, () => ({ body: { private: true, default_branch: 'changed' } }));
    server.on('POST', url, () => ({ status: 204, body: null }));
    await githubDispatch(TARGET, REQUEST);
    expect(dispatches()[0]?.body).toMatchObject({ ref: 'changed' });
  });

  it('starts a run on the default branch with the request and a fresh identifier', async () => {
    installed();
    server.on('POST', url, () => ({ status: 204, body: null }));
    const response = await githubDispatch(TARGET, REQUEST);
    expect(response).toMatchObject({ status: 202, imagebuilder_status: 'queued' });
    expect(response.request_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(server.calls.some((call) => call.method === 'PUT')).toBe(false);
    const sent = dispatches()[0]?.body as { ref: string; inputs: { request_id: string; request: string } };
    expect(sent.ref).toBe('main');
    expect(sent.inputs.request_id).toBe(response.request_hash);
    expect(JSON.parse(sent.inputs.request)).toEqual(REQUEST);

    const again = await githubDispatch(TARGET, REQUEST);
    expect(again.request_hash).not.toBe(response.request_hash);
  });

  it('brings the workflow up to date first: an earlier connection left the old one there', async () => {
    server.on('GET', fileUrl, () => ({ body: { sha: 'old', content: base64('name: old\n') } }));
    server.on('PUT', fileUrl, () => ({ body: {} }));
    server.on('POST', url, () => ({ status: 204, body: null }));
    await githubDispatch(TARGET, REQUEST);
    const put = server.calls.find((call) => call.method === 'PUT');
    const sent = put?.body as { content: string; sha: string };
    expect(sent.sha).toBe('old');
    expect(unbase64(sent.content)).toBe(workflowYaml());
    // 先放好流程文件，再触发。
    expect(server.calls.indexOf(put!)).toBeLessThan(server.calls.indexOf(dispatches()[0]!));
  });

  it('waits for GitHub to notice a workflow that was only just added', async () => {
    let attempts = 0;
    server.on('PUT', fileUrl, () => ({ status: 201, body: {} }));
    server.on('POST', url, () => (++attempts < 3 ? { status: 404, body: { message: 'Not Found' } } : { status: 204, body: null }));
    await githubDispatch(TARGET, REQUEST, 1);
    expect(attempts).toBe(3);
  });

  it('does not wait when the workflow was there all along: the error is real', async () => {
    installed();
    server.on('POST', url, () => ({ status: 404, body: { message: 'Not Found' } }));
    await expect(githubDispatch(TARGET, REQUEST, 1)).rejects.toMatchObject({ status: 404, detail: 'GitHub: Not Found' });
    expect(dispatches()).toHaveLength(1);
  });

  it('says so when the workflow cannot be updated', async () => {
    // 没有路由：读流程文件得到 404，写也得到 404（令牌没有 workflow 权限，或者仓库没了）。
    const error = await githubDispatch(TARGET, REQUEST, 1).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403 });
    expect((error as ApiError).detail).toContain('alice/fwgen-builder could not be updated');
    expect(dispatches()).toHaveLength(0);
  });

  it('gives up with GitHub’s own message, and refuses what GitHub would not accept', async () => {
    installed();
    server.on('POST', url, () => ({ status: 403, body: { message: 'Resource not accessible by personal access token' } }));
    await expect(githubDispatch(TARGET, REQUEST, 1)).rejects.toMatchObject({
      status: 403,
      detail: 'GitHub: Resource not accessible by personal access token',
    });
    await expect(githubDispatch(TARGET, { ...REQUEST, defaults: 'x'.repeat(61_000) })).rejects.toMatchObject({ status: 400 });
    await expect(githubDispatch({ ...TARGET, token: '' }, REQUEST)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('githubBuildStatus', () => {
  const ID = '0123456789abcdef';
  const runsUrl = `${REPO}/actions/workflows/fwgen-build.yml/runs?event=workflow_dispatch&per_page=30`;
  const runUrl = `${REPO}/actions/runs/77`;
  const result = {
    build_at: '2026-12-11T10:00:00Z',
    id: 'generic',
    target: 'x86/64',
    version_number: '25.12.2',
    version_code: 'r1',
    titles: [{ title: 'Generic x86/64 — 通用' }],
    images: [{ name: 'fw-combined-efi.img.gz', type: 'combined-efi', sha256: 'a'.repeat(64), size: 123 }],
    manifest: { luci: '1.0' },
    log_url: 'https://github.com/alice/fwgen-builder/actions/runs/77',
  };

  function listed(): void {
    server.on('GET', runsUrl, () => ({
      body: { workflow_runs: [{ id: 5, display_title: 'fwgen ffffffffffffffff' }, { id: 77, display_title: `fwgen ${ID}` }] },
    }));
  }

  function jobs(steps: { name: string; status: string; conclusion: string | null }[]): void {
    server.on('GET', `${runUrl}/jobs?per_page=5`, () => ({ body: { jobs: [{ id: 900, steps }] } }));
  }

  it('waits for a run that was just started to show up, but not for one it never started', async () => {
    server.on('GET', REPO, () => ({ body: { private: true, default_branch: 'main' } }));
    vi.useFakeTimers({ toFake: ['Date'] });
    server.on('GET', runsUrl, () => ({ body: { workflow_runs: [] } }));
    // 没触发过的标识（写错的、早就清掉的）：直接说找不到。
    await expect(githubBuildStatus(TARGET, ID)).rejects.toMatchObject({ status: 404 });
    await expect(githubBuildStatus(TARGET, 'not-an-id')).rejects.toMatchObject({ status: 404 });
    // 页面记得一分钟前触发过（刷新之后）：还在等。
    expect(await githubBuildStatus(TARGET, ID, Date.now() - 60_000)).toMatchObject({ status: 202, imagebuilder_status: 'queued' });
    await expect(githubBuildStatus(TARGET, ID, Date.now() - 6 * 60_000)).rejects.toMatchObject({ status: 404 });

    // 本次会话里触发的：从触发算起等五分钟。
    server.on('GET', `${REPO}/contents/${WORKFLOW_PATH}`, () => ({ body: { sha: 'abc', content: base64(workflowYaml()) } }));
    server.on('POST', `${REPO}/actions/workflows/fwgen-build.yml/dispatches`, () => ({ status: 204, body: null }));
    const started = (await githubDispatch(TARGET, REQUEST)).request_hash!;
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect(await githubBuildStatus(TARGET, started)).toMatchObject({ status: 202, imagebuilder_status: 'queued' });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await expect(githubBuildStatus(TARGET, started)).rejects.toMatchObject({ status: 404 });
  });

  it('follows the run through its steps', async () => {
    listed();
    server.on('GET', runUrl, () => ({ body: { status: 'queued', html_url: result.log_url } }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({
      status: 202,
      imagebuilder_status: 'queued',
      log_url: result.log_url,
    });

    server.on('GET', runUrl, () => ({ body: { status: 'in_progress', html_url: result.log_url } }));
    jobs([
      { name: 'Set up job', status: 'completed', conclusion: 'success' },
      { name: 'Prepare ImageBuilder', status: 'completed', conclusion: 'success' },
      { name: 'Check packages', status: 'in_progress', conclusion: null },
    ]);
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ status: 202, imagebuilder_status: 'validate_manifest' });
    // 找到运行之后不再去翻列表。
    expect(server.callsTo(runsUrl)).toHaveLength(1);

    // 两个步骤之间（上一步完了，下一步还没开始）进度不退回去。
    jobs([
      { name: 'Prepare ImageBuilder', status: 'completed', conclusion: 'success' },
      { name: 'Check packages', status: 'completed', conclusion: 'success' },
      { name: 'Build image', status: 'queued', conclusion: null },
    ]);
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ imagebuilder_status: 'validate_manifest' });
    // 收尾的步骤里也一样。
    jobs([
      { name: 'Build image', status: 'completed', conclusion: 'success' },
      { name: 'Publish', status: 'completed', conclusion: 'success' },
      { name: 'Complete job', status: 'in_progress', conclusion: null },
    ]);
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ imagebuilder_status: 'building_image' });
    // 一次没读到步骤，也不退。
    server.on('GET', `${runUrl}/jobs?per_page=5`, () => ({ status: 502, body: 'Bad Gateway' }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ status: 202, imagebuilder_status: 'building_image' });
  });

  it('returns the published result when the run succeeds', async () => {
    listed();
    server.on('GET', runUrl, () => ({ body: { status: 'completed', conclusion: 'success', html_url: result.log_url } }));
    server.on('GET', `${REPO}/releases/tags/fwgen-${ID}`, () => ({
      body: { body: `ImmortalWrt 25.12.2\n\n<!-- fwgen-result ${base64(JSON.stringify(result))} -->\n` },
    }));
    const response = await githubBuildStatus(TARGET, ID);
    expect(response).toMatchObject({ ...result, status: 200, request_hash: ID, bin_dir: `fwgen-${ID}` });
    expect(githubImageUrl(TARGET, response.bin_dir!, 'fw combined.img.gz')).toBe(
      `https://github.com/alice/fwgen-builder/releases/download/fwgen-${ID}/fw%20combined.img.gz`,
    );
  });

  it('finds an older build by its release when the run is no longer listed', async () => {
    server.on('GET', runsUrl, () => ({ body: { workflow_runs: [] } }));
    server.on('GET', `${REPO}/releases/tags/fwgen-${ID}`, () => ({
      body: { body: `<!-- fwgen-result ${base64(JSON.stringify(result))} -->` },
    }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ status: 200, images: result.images });
  });

  it('explains a failed run with the reason the workflow reported', async () => {
    listed();
    server.on('GET', runUrl, () => ({ body: { status: 'completed', conclusion: 'failure', html_url: result.log_url } }));
    jobs([
      { name: 'Prepare ImageBuilder', status: 'completed', conclusion: 'success' },
      { name: 'Check packages', status: 'completed', conclusion: 'failure' },
    ]);
    server.on('GET', `${REPO}/check-runs/900/annotations`, () => ({
      body: [
        { title: 'Process completed with exit code 1.', message: 'x' },
        { title: 'fwgen', message: 'The package selection could not be resolved\nERROR: unable to select packages:\n  foo (no such package)' },
      ],
    }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({
      status: 500,
      detail: 'The package selection could not be resolved',
      stderr: 'ERROR: unable to select packages:\n  foo (no such package)',
      log_url: result.log_url,
    });

    // 作业没能启动时（比如账号的 Actions 额度用完），用 GitHub 自己给的原因。
    jobs([]);
    server.on('GET', `${REPO}/check-runs/900/annotations`, () => ({
      body: [{ title: '', annotation_level: 'failure', message: 'The job was not started because your spending limit needs to be increased.' }],
    }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({
      status: 500,
      detail: 'GitHub: The job was not started because your spending limit needs to be increased.',
    });
    jobs([
      { name: 'Prepare ImageBuilder', status: 'completed', conclusion: 'success' },
      { name: 'Check packages', status: 'completed', conclusion: 'failure' },
    ]);
    server.on('GET', `${REPO}/check-runs/900/annotations`, () => ({
      body: [{ title: '', annotation_level: 'failure', message: 'Process completed with exit code 1.' }],
    }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ status: 500, detail: 'The step "Check packages" failed' });

    // 拿不到说明时（令牌没有这项权限），至少说出是哪一步。
    server.on('GET', `${REPO}/check-runs/900/annotations`, () => ({ status: 403, body: { message: 'no' } }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ status: 500, detail: 'The step "Check packages" failed' });

    server.on('GET', runUrl, () => ({ body: { status: 'completed', conclusion: 'cancelled' } }));
    jobs([]);
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ status: 500, detail: 'The run was cancelled' });
  });

  it('says so when a finished build has lost its release', async () => {
    listed();
    server.on('GET', runUrl, () => ({ body: { status: 'completed', conclusion: 'success' } }));
    server.on('GET', `${REPO}/releases/tags/fwgen-${ID}`, () => ({ status: 404, body: { message: 'Not Found' } }));
    expect(await githubBuildStatus(TARGET, ID)).toMatchObject({ status: 500, detail: 'The release of this build no longer exists' });
  });

  it('tells a rate limit, which passes, from a token that is not accepted', async () => {
    // 两种情况 GitHub 都回 403。
    server.on('GET', runsUrl, () => ({ status: 403, body: { message: 'API rate limit exceeded' } }));
    await expect(githubBuildStatus(TARGET, ID)).rejects.toMatchObject({ status: 429, detail: 'GitHub: API rate limit exceeded' });
    server.on('GET', runsUrl, () => ({ status: 403, body: { message: 'Slow down' }, headers: { 'Retry-After': '30' } }));
    await expect(githubBuildStatus(TARGET, ID)).rejects.toMatchObject({ status: 429, retryAfter: 30 });
    server.on('GET', runsUrl, () => ({ status: 403, body: { message: 'Forbidden' }, headers: { 'X-RateLimit-Remaining': '0' } }));
    await expect(githubBuildStatus(TARGET, ID)).rejects.toMatchObject({ status: 429 });

    server.on('GET', runsUrl, () => ({ status: 403, body: { message: 'Resource not accessible by personal access token' } }));
    await expect(githubBuildStatus(TARGET, ID)).rejects.toMatchObject({ status: 403 });
    server.on('GET', runsUrl, () => ({ status: 401, body: { message: 'Bad credentials' } }));
    await expect(githubBuildStatus(TARGET, ID)).rejects.toMatchObject({ status: 401, detail: 'GitHub: Bad credentials' });
  });
});

describe('result data and request payload', () => {
  it('reads the result out of the release notes, and ignores notes without one', () => {
    const data = { titles: [{ title: '路由器' }], images: [] };
    expect(parseResult(`text\n<!-- fwgen-result ${base64(JSON.stringify(data))} -->`)).toEqual(data);
    expect(parseResult('just notes')).toBeNull();
    expect(parseResult(`<!-- fwgen-result ${base64('not json')} -->`)).toBeNull();
    expect(parseResult(`<!-- fwgen-result ${base64('[1]')} -->`)).toBeNull();
  });

  it('keeps the image options for GitHub but never the file package', () => {
    const request: BuildRequest = { ...REQUEST, image: { formats: ['qcow2'] }, files_id: 'abc' };
    expect(buildPayload({ kind: 'github', ...TARGET }, request)).toEqual({ ...REQUEST, image: { formats: ['qcow2'] } });
    expect(buildPayload({ kind: 'asu', url: 'https://asu.example' }, request)).toEqual(REQUEST);
    expect(buildPayload({ kind: 'self', token: '' }, request)).toBe(request);
  });
});
