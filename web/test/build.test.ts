import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASU_URL,
  installFetch,
  installLocation,
  installMeta,
  installStorage,
  type FakeServer,
} from './helpers';
import type { BuildRequest } from '../src/types';

type State = typeof import('../src/state');
type Build = typeof import('../src/build');

const HASH = 'abcdef0123456789';

const request: BuildRequest = {
  version: '25.12.2',
  target: 'x86/64',
  profile: 'generic',
  packages: ['luci-app-ttyd'],
  diff_packages: false,
  client: 'fwgen-web/0.1.0',
  image: { filesystems: ['squashfs'], boot: ['efi'], formats: [] },
};

const queued = { status: 202, detail: 'queued', imagebuilder_status: 'queued', queue_position: 2, request_hash: HASH };
const building = { status: 202, detail: 'started', imagebuilder_status: 'building_image', request_hash: HASH };
const done = {
  status: 200,
  detail: 'done',
  imagebuilder_status: 'done',
  request_hash: HASH,
  bin_dir: HASH,
  images: [{ name: 'fw.img.gz', type: 'combined-efi', filesystem: 'squashfs', sha256: 'a'.repeat(64), size: 1 }],
  manifest: { 'base-files': '1' },
};

let server: FakeServer;
let location: { hash: string };
let state: State;
let build: Build;

/** 依次返回给定的响应，用完后重复最后一个。 */
function sequence(responses: { status?: number; body: unknown }[]) {
  let index = 0;
  return () => responses[Math.min(index++, responses.length - 1)];
}

function logRoute(chunks: { text: string; done: boolean }[]): void {
  let offset = 0;
  for (const chunk of chunks) {
    const start = offset;
    offset += chunk.text.length;
    const next = offset;
    server.on('GET', `/api/v1/build/${HASH}/log?offset=${start}`, () => ({
      body: { status: 200, offset: start, next_offset: next, text: chunk.text, done: chunk.done },
    }));
  }
  // 读到末尾之后：没有新内容。
  const end = offset;
  server.on('GET', `/api/v1/build/${HASH}/log?offset=${end}`, () => ({
    body: { status: 200, offset: end, next_offset: end, text: '', done: chunks.at(-1)?.done ?? false },
  }));
}

const statusCalls = () => server.calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/api/v1/build/${HASH}`));

beforeEach(async () => {
  vi.useFakeTimers();
  server = installFetch();
  installStorage();
  location = installLocation();
  installMeta(server);
  vi.resetModules();
  state = await import('../src/state');
  build = await import('../src/build');
  state.setToken('secret-token');
  await state.loadOverview();
});

afterEach(() => {
  build.leaveBuild();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('recognises the address of a build on GitHub Actions', async () => {
  const { parseLocationHash } = await import('../src/build');
  expect(parseLocationHash('#/build/github/0123456789abcdef')).toEqual({ kind: 'github', hash: '0123456789abcdef' });
  expect(parseLocationHash('#/build/gitlab/0123456789abcdef')).toBeNull();
  // 新地址带着仓库。
  expect(parseLocationHash('#/build/github/alice/fw.builds/0123456789abcdef')).toEqual({
    kind: 'github',
    hash: '0123456789abcdef',
    repo: { owner: 'alice', repo: 'fw.builds' },
  });
  for (const bad of ['#/build/github/alice/0123456789abcdef', '#/build/github/a/b/c/0123456789abcdef', '#/build/github/a/b/xyz', '#/build/github/a/../0123456789abcdef']) {
    expect(parseLocationHash(bad), bad).toBeNull();
  }
});

describe('builds on GitHub Actions', () => {
  const ID = '0123456789abcdef';
  const API = 'https://api.github.com/repos/alice/fw';
  const runsUrl = `${API}/actions/workflows/fwgen-build.yml/runs?event=workflow_dispatch&per_page=30`;
  const githubCalls = () => server.calls.filter((call) => call.url.startsWith('https://api.github.com/'));

  function connect(repo = 'fw'): void {
    state.setGithub({ token: 't', login: 'alice', owner: 'alice', repo, branch: 'main', private: true, created: false });
  }

  function running(): void {
    server.on('GET', runsUrl, () => ({ body: { workflow_runs: [{ id: 7, display_title: `fwgen ${ID}` }] } }));
    server.on('GET', `${API}/actions/runs/7`, () => ({ body: { status: 'queued', html_url: 'https://github.com/alice/fw/actions/runs/7' } }));
  }

  it('puts the repository into the address of a new build', async () => {
    const { workflowYaml } = await import('../src/github/workflow');
    const { overviewFixture } = await import('./helpers');
    state.overview.value = { ...overviewFixture(), github: { enabled: true } };
    state.form.backend = 'github';
    connect();
    server.on('GET', API, () => ({ body: { private: true, default_branch: 'main' } }));
    server.on('GET', `${API}/contents/.github/workflows/fwgen-build.yml`, () => ({
      body: { sha: 'abc', content: btoa(String.fromCharCode(...new TextEncoder().encode(workflowYaml()))) },
    }));
    server.on('POST', `${API}/actions/workflows/fwgen-build.yml/dispatches`, () => ({ status: 204, body: null }));
    server.on('GET', runsUrl, () => ({ body: { workflow_runs: [] } }));
    await build.submitBuild(request);
    expect(build.build.submitError).toBeNull();
    expect(build.build.phase).toBe('running');
    expect(build.build.repo).toEqual({ owner: 'alice', repo: 'fw' });
    expect(location.hash).toBe(`#/build/github/alice/fw/${build.build.hash}`);
    // 运行还没出现在列表里：刚触发的，接着等。
    await vi.advanceTimersByTimeAsync(6000);
    expect(build.build.phase).toBe('running');
  });

  it('keeps following a build in its own repository after another one is connected', async () => {
    connect('other');
    running();
    location.hash = `#/build/github/alice/fw/${ID}`;
    build.syncFromLocation();
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('running');
    expect(build.build.response?.log_url).toBe('https://github.com/alice/fw/actions/runs/7');
    expect(githubCalls().length).toBeGreaterThan(0);
    expect(githubCalls().every((call) => call.url.startsWith(`${API}/`))).toBe(true);
  });

  it('asks for the token instead of retrying when GitHub does not accept it', async () => {
    connect();
    server.on('GET', runsUrl, () => ({ status: 401, body: { message: 'Bad credentials' } }));
    build.resumeBuild('github', ID, { owner: 'alice', repo: 'fw' });
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('unauthorized');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(githubCalls()).toHaveLength(1);

    // 换好令牌之后接着看这次构建。
    running();
    build.recheckBuild();
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('running');
    expect(build.build.repo).toEqual({ owner: 'alice', repo: 'fw' });
  });

  it('says a connection is needed when there is none, without asking GitHub anything', async () => {
    build.resumeBuild('github', ID, { owner: 'alice', repo: 'fw' });
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('unauthorized');
    expect(githubCalls()).toHaveLength(0);
  });

  it('keeps polling through a rate limit', async () => {
    connect();
    server.on('GET', runsUrl, () => ({ status: 403, body: { message: 'API rate limit exceeded' } }));
    build.resumeBuild('github', ID, { owner: 'alice', repo: 'fw' });
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('running');
    expect(build.build.netError).toBe(true);
    running();
    await vi.advanceTimersByTimeAsync(6000);
    expect(build.build.netError).toBe(false);
  });
});

describe('parseLocationHash', () => {
  it('parses build links and rejects everything else', () => {
    expect(build.parseLocationHash(`#/build/self/${HASH}`)).toEqual({ kind: 'self', hash: HASH });
    expect(build.parseLocationHash(`#/build/asu/${HASH}`)).toEqual({ kind: 'asu', hash: HASH });
    expect(build.parseLocationHash('')).toBeNull();
    expect(build.parseLocationHash('#/build/other/abcdef')).toBeNull();
    expect(build.parseLocationHash('#/build/self/../../etc')).toBeNull();
    expect(build.parseLocationHash('#/build/self/abc')).toBeNull();
  });
});

describe('self-hosted build', () => {
  it('retries on the original backend, even if the form changed during submission', async () => {
    server.on('POST', '/api/v1/build', sequence([
      { status: 500, body: { ...done, status: 500, detail: 'failed' } }, { body: done },
    ]));
    const first = build.submitBuild({ ...request, defaults: '# private' });
    state.form.backend = 'asu';
    await first;
    await build.retryBuild();
    expect(server.calls.filter(call => call.method === 'POST').map(call => call.url))
      .toEqual(['/api/v1/build', '/api/v1/build']);
  });

  it('submits, polls every 2 seconds, follows the log and stops when done', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 202, body: queued }));
    server.on('GET', `/api/v1/build/${HASH}`, sequence([{ status: 202, body: building }, { status: 200, body: done }]));
    logRoute([
      { text: 'line 1\n', done: false },
      { text: 'line 2\n', done: true },
    ]);

    await build.submitBuild(request);
    expect(build.build.phase).toBe('running');
    expect(build.build.hash).toBe(HASH);
    expect(build.build.response?.queue_position).toBe(2);
    expect(location.hash).toBe(`#/build/self/${HASH}`);
    expect(statusCalls()).toHaveLength(0);

    const post = server.calls.find((c) => c.method === 'POST')!;
    expect(post.headers.authorization).toBe('Bearer secret-token');
    expect(post.body).toEqual(request);

    await vi.advanceTimersByTimeAsync(1999);
    expect(statusCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusCalls()).toHaveLength(1);
    expect(build.build.response?.imagebuilder_status).toBe('building_image');

    await vi.advanceTimersByTimeAsync(2000);
    expect(build.build.phase).toBe('done');
    expect(build.build.response?.images).toHaveLength(1);
    expect(build.build.log).toBe('line 1\nline 2\n');

    const count = statusCalls().length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(statusCalls()).toHaveLength(count);
  });

  it('shows a cached result immediately without polling', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 200, body: done }));
    await build.submitBuild(request);
    expect(build.build.phase).toBe('done');
    await vi.advanceTimersByTimeAsync(10000);
    expect(statusCalls()).toHaveLength(0);
  });

  it('treats a 500 with a request hash as a failed build', async () => {
    server.on('POST', '/api/v1/build', () => ({
      status: 500,
      body: { status: 500, detail: 'Impossible package selection', imagebuilder_status: 'failed', request_hash: HASH, stderr: 'boom' },
    }));
    await build.submitBuild(request);
    expect(build.build.phase).toBe('failed');
    expect(build.build.response?.detail).toBe('Impossible package selection');
    expect(build.build.response?.stderr).toBe('boom');
    expect(build.build.lastRequest).toEqual(request);
  });

  it('stays on the form with the error for 429 and reports retry_after', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 429, body: { status: 429, detail: 'rate limited', retry_after: 120 } }));
    await build.submitBuild(request);
    expect(build.build.phase).toBe('idle');
    expect(build.build.submitError).toEqual({ status: 429, detail: 'rate limited', retryAfter: 120 });
    expect(location.hash).toBe('');
  });

  it.each([
    [400, 'Unsupported profile'],
    [401, 'token required'],
    [403, 'files_id needs a trusted token'],
    [529, 'queue full'],
  ])('reports HTTP %i from the server', async (status, detail) => {
    server.on('POST', '/api/v1/build', () => ({ status, body: { status, detail } }));
    await build.submitBuild(request);
    expect(build.build.phase).toBe('idle');
    expect(build.build.submitError).toMatchObject({ status, detail });
  });

  it('reports a network failure on submit as status 0', async () => {
    server.on('POST', '/api/v1/build', () => {
      throw new TypeError('Failed to fetch');
    });
    await build.submitBuild(request);
    expect(build.build.phase).toBe('idle');
    expect(build.build.submitError).toEqual({ status: 0, detail: 'Failed to fetch', retryAfter: undefined });
  });

  it('keeps polling through network errors with backoff', async () => {
    let fail = true;
    server.on('GET', `/api/v1/build/${HASH}`, () => {
      if (fail) throw new TypeError('Failed to fetch');
      return { status: 202, body: building };
    });
    build.resumeBuild('self', HASH);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('running');
    expect(build.build.netError).toBe(true);
    expect(statusCalls()).toHaveLength(1);

    // 第一次重试在 2 秒后，第二次在再 4 秒后。
    await vi.advanceTimersByTimeAsync(2000);
    expect(statusCalls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(statusCalls()).toHaveLength(2);
    fail = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(statusCalls()).toHaveLength(3);
    expect(build.build.netError).toBe(false);
    expect(build.build.response?.imagebuilder_status).toBe('building_image');
  });

  it('retries after a gateway error that is not JSON', async () => {
    server.on('GET', `/api/v1/build/${HASH}`, sequence([{ status: 502, body: '<html>Bad Gateway</html>' }, { status: 200, body: done }]));
    build.resumeBuild('self', HASH);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.netError).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(build.build.phase).toBe('done');
  });

  it('reports an unknown or expired build', async () => {
    build.resumeBuild('self', HASH);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('notfound');
    await vi.advanceTimersByTimeAsync(10000);
    expect(statusCalls()).toHaveLength(1);
  });

  it('stops polling and clears the address when leaving', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 202, body: queued }));
    server.on('GET', `/api/v1/build/${HASH}`, () => ({ status: 202, body: building }));
    await build.submitBuild(request);
    build.leaveBuild();
    expect(build.build.phase).toBe('idle');
    expect(location.hash).toBe('');
    await vi.advanceTimersByTimeAsync(10000);
    expect(statusCalls()).toHaveLength(0);
  });

  it('resumes from the address bar and returns to the form when the hash is removed', async () => {
    server.on('GET', `/api/v1/build/${HASH}`, () => ({ status: 200, body: done }));
    location.hash = `#/build/self/${HASH}`;
    build.syncFromLocation();
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('done');
    expect(build.build.lastRequest).toBeNull();

    location.hash = '';
    build.syncFromLocation();
    expect(build.build.phase).toBe('idle');
  });

  it('remembers the non-secret summary of a build for the result page', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 200, body: done }));
    Object.assign(state.form, { lanIp: '192.168.5.1', password: 'root-secret' });
    await build.submitBuild(request);
    build.leaveBuild();

    server.on('GET', `/api/v1/build/${HASH}`, () => ({ status: 200, body: done }));
    build.resumeBuild('self', HASH);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.summary).toMatchObject({ lanIp: '192.168.5.1', passwordSet: true });
    expect(localStorage.getItem('fwgen.builds')).not.toContain('root-secret');
  });
});

describe('recent builds', () => {
  const HOUR = 3_600_000;
  const store = (entries: Record<string, unknown>): void => localStorage.setItem('fwgen.builds', JSON.stringify(entries));
  const entry = (at: number, extra: Record<string, unknown> = {}) => ({ lanIp: '', passwordSet: false, deviceTitle: 'Router', at, ...extra });

  it('lists a build once it is submitted, with its address', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 200, body: done }));
    state.form.device = { id: 'generic', target: 'x86/64', title: 'Generic x86/64' };
    await build.submitBuild(request);
    expect(build.recentBuilds.value).toHaveLength(1);
    expect(build.recentBuilds.value[0]).toMatchObject({
      kind: 'self',
      hash: HASH,
      address: `#/build/self/${HASH}`,
      deviceTitle: 'Generic x86/64',
      version: state.form.version,
    });
  });

  it('shows the newest first, at most five, and only while the result is likely still there', () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 7; i++) entries[`self:${String(i).repeat(16)}`] = entry(now - i * HOUR);
    // 站点保留 24 小时：一天半以前的自建构建不列；GitHub 上的留一周。
    entries['self:' + 'a'.repeat(16)] = entry(now - 36 * HOUR);
    entries['asu:' + 'b'.repeat(16)] = entry(now - 36 * HOUR);
    entries['github:' + 'c'.repeat(16)] = entry(now - 0.5 * HOUR, { repo: { owner: 'alice', repo: 'fw' }, version: '25.12.2' });
    entries['github:' + 'd'.repeat(16)] = entry(now - 8 * 24 * HOUR, { repo: { owner: 'alice', repo: 'fw' } });
    store(entries);
    build.loadRecentBuilds(now);
    const list = build.recentBuilds.value;
    expect(list.map((item) => item.hash[0])).toEqual(['0', 'c', '1', '2', '3']);
    expect(list[1]).toMatchObject({ kind: 'github', address: `#/build/github/alice/fw/${'c'.repeat(16)}`, version: '25.12.2' });
  });

  it('ignores stored entries that do not make a valid address', () => {
    const now = Date.now();
    store({
      ['self:' + 'a'.repeat(16)]: entry(now),
      'self:<script>': entry(now),
      'ftp:abcdef0123456789': entry(now),
      ['github:' + 'e'.repeat(16)]: entry(now, { repo: { owner: '../x', repo: 'y' } }),
      ['self:' + 'f'.repeat(16)]: 'not an object',
      ['self:' + '9'.repeat(16)]: entry(now + 10 * HOUR),
    });
    build.loadRecentBuilds(now);
    expect(build.recentBuilds.value.map((item) => item.hash)).toEqual(['a'.repeat(16)]);
  });

  it('drops a build that the server no longer has', async () => {
    store({ [`self:${HASH}`]: entry(Date.now()) });
    build.loadRecentBuilds();
    expect(build.recentBuilds.value).toHaveLength(1);
    build.resumeBuild('self', HASH);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('notfound');
    expect(build.recentBuilds.value).toEqual([]);
    expect(localStorage.getItem('fwgen.builds')).toBe('{}');
  });

  it('can be cleared', () => {
    store({ [`self:${HASH}`]: entry(Date.now()) });
    build.loadRecentBuilds();
    build.clearRecentBuilds();
    expect(build.recentBuilds.value).toEqual([]);
    expect(localStorage.getItem('fwgen.builds')).toBeNull();
  });
});

describe('official ASU build', () => {
  beforeEach(async () => {
    state.form.backend = 'asu';
    await vi.advanceTimersByTimeAsync(0);
  });

  it('posts to the ASU without token or extensions and polls every 5 seconds', async () => {
    server.on('POST', `${ASU_URL}/api/v1/build`, () => ({ status: 202, body: queued }));
    server.on('GET', `${ASU_URL}/api/v1/build/${HASH}`, sequence([{ status: 202, body: building }, { status: 200, body: done }]));

    await build.submitBuild(request);
    expect(build.build.kind).toBe('asu');
    expect(location.hash).toBe(`#/build/asu/${HASH}`);

    const post = server.calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`${ASU_URL}/api/v1/build`);
    expect(post.headers).not.toHaveProperty('authorization');
    expect(post.body).not.toHaveProperty('image');
    expect(post.body).not.toHaveProperty('files_id');
    expect(post.body).toMatchObject({ version: '25.12.2', target: 'x86/64', profile: 'generic' });

    await vi.advanceTimersByTimeAsync(4999);
    expect(statusCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(build.build.phase).toBe('done');

    // 轮询也不带令牌，也不请求实时日志。
    for (const call of server.callsTo(ASU_URL)) {
      expect(call.headers).not.toHaveProperty('authorization');
      expect(call.url).not.toContain('/log');
    }
    expect(server.calls.some((c) => c.url.includes('/log'))).toBe(false);
  });

  it('surfaces FastAPI validation errors', async () => {
    server.on('POST', `${ASU_URL}/api/v1/build`, () => ({
      status: 422,
      body: { detail: [{ loc: ['body', 'rootfs_size_mb'], msg: 'Input should be less than or equal to 4096' }] },
    }));
    await build.submitBuild(request);
    expect(build.build.phase).toBe('idle');
    expect(build.build.submitError).toMatchObject({
      status: 422,
      detail: 'rootfs_size_mb: Input should be less than or equal to 4096',
    });
  });
});

describe('captcha token', () => {
  it('is sent once to the self-hosted backend and then discarded', async () => {
    const captcha = await import('../src/captcha');
    captcha.captchaToken.value = 'captcha-token-1';
    server.on('POST', '/api/v1/build', () => ({ status: 202, body: queued }));
    logRoute([{ text: '', done: false }]);
    await build.submitBuild(request);
    const post = server.calls.find((c) => c.method === 'POST')!;
    expect(post.headers['x-captcha-token']).toBe('captcha-token-1');
    expect(captcha.captchaToken.value).toBe('');
  });

  it('is omitted when there is none', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 202, body: queued }));
    logRoute([{ text: '', done: false }]);
    await build.submitBuild(request);
    expect(server.calls.find((c) => c.method === 'POST')!.headers).not.toHaveProperty('x-captcha-token');
  });

  it('is never sent to the official ASU', async () => {
    const captcha = await import('../src/captcha');
    captcha.captchaToken.value = 'captcha-token-1';
    state.form.backend = 'asu';
    server.on('POST', `${ASU_URL}/api/v1/build`, () => ({ status: 202, body: queued }));
    await build.submitBuild(request);
    const post = server.calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`${ASU_URL}/api/v1/build`);
    expect(post.headers).not.toHaveProperty('x-captcha-token');
    // 没有用掉，令牌还在。
    expect(captcha.captchaToken.value).toBe('captcha-token-1');
  });

  it('is discarded after a rejected submission too', async () => {
    const captcha = await import('../src/captcha');
    captcha.captchaToken.value = 'captcha-token-1';
    server.on('POST', '/api/v1/build', () => ({ status: 429, body: { status: 429, detail: 'rate limited' } }));
    await build.submitBuild(request);
    expect(captcha.captchaToken.value).toBe('');
    expect(build.build.submitError).toMatchObject({ status: 429 });
    expect(build.build.submitError?.captcha).toBeUndefined();
  });

  it('flags a failed verification and refreshes the server info when no widget was shown', async () => {
    server.on('POST', '/api/v1/build', () => ({
      status: 403,
      body: { status: 403, detail: 'Verification required', captcha_required: true },
    }));
    const before = server.callsTo('/api/v1/overview').length;
    await build.submitBuild(request);
    expect(build.build.phase).toBe('idle');
    expect(build.build.submitError).toEqual({
      status: 403,
      detail: 'Verification required',
      retryAfter: undefined,
      captcha: true,
    });
    await vi.waitFor(() => expect(server.callsTo('/api/v1/overview').length).toBe(before + 1));
  });
});

describe('finish notification', () => {
  let shown: { title: string; body?: string }[];

  beforeEach(async () => {
    shown = [];
    class FakeNotification {
      static permission = 'granted';
      static requestPermission = (): Promise<string> => Promise.resolve('granted');
      onclick: (() => void) | null = null;
      constructor(title: string, options?: { body?: string }) {
        shown.push({ title, body: options?.body });
      }
      close(): void {}
    }
    vi.stubGlobal('Notification', FakeNotification);
    vi.stubGlobal('document', { visibilityState: 'hidden', hasFocus: () => false });
    const notify = await import('../src/notify');
    notify.notifyWanted.value = true;
    state.form.device = { target: 'x86/64', id: 'generic', title: 'Generic x86/64' };
  });

  it('fires once when a build that was seen running finishes', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 202, body: queued }));
    server.on('GET', `/api/v1/build/${HASH}`, sequence([{ status: 202, body: building }, { status: 200, body: done }]));
    logRoute([{ text: 'x\n', done: true }]);
    await build.submitBuild(request);
    expect(shown).toEqual([]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(build.build.phase).toBe('done');
    expect(shown).toEqual([{ title: '固件构建完成', body: 'Generic x86/64' }]);
    await vi.advanceTimersByTimeAsync(20000);
    expect(shown).toHaveLength(1);
  });

  it('reports a failed build as such', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 202, body: queued }));
    server.on('GET', `/api/v1/build/${HASH}`, () => ({
      status: 500,
      body: { status: 500, detail: 'boom', imagebuilder_status: 'failed', request_hash: HASH },
    }));
    logRoute([{ text: '', done: true }]);
    await build.submitBuild(request);
    await vi.advanceTimersByTimeAsync(2000);
    expect(build.build.phase).toBe('failed');
    expect(shown.map((n) => n.title)).toEqual(['固件构建失败']);
  });

  it('stays quiet for a cached result and for reopening a finished build', async () => {
    server.on('POST', '/api/v1/build', () => ({ status: 200, body: done }));
    await build.submitBuild(request);
    expect(build.build.phase).toBe('done');
    build.leaveBuild();

    server.on('GET', `/api/v1/build/${HASH}`, () => ({ status: 200, body: done }));
    logRoute([{ text: '', done: true }]);
    build.resumeBuild('self', HASH);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.build.phase).toBe('done');
    expect(shown).toEqual([]);
  });

  it('stays quiet while the page is in front', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
    server.on('POST', '/api/v1/build', () => ({ status: 202, body: queued }));
    server.on('GET', `/api/v1/build/${HASH}`, () => ({ status: 200, body: done }));
    logRoute([{ text: '', done: true }]);
    await build.submitBuild(request);
    await vi.advanceTimersByTimeAsync(2000);
    expect(build.build.phase).toBe('done');
    expect(shown).toEqual([]);
  });
});
