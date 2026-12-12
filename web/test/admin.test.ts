// 管理页面：登录、创建、停用、删除令牌。服务器用假的 fetch 代替。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFetch, installLocation, installStorage, type FakeServer } from './helpers';

type Admin = typeof import('../src/admin');

const PASSWORD = 'admin-password-0123456789';
const TOKENS = '/api/v1/admin/tokens';
const alice = { id: 'a'.repeat(16), name: 'alice', files: false, created: '2026-12-11T10:00:00.000Z', disabled: false };

let server: FakeServer;
let session: Map<string, string>;
let location: { hash: string };
let admin: Admin;

function installSession(initial: Record<string, string> = {}): Map<string, string> {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, String(value)),
    removeItem: (key: string) => void data.delete(key),
  });
  return data;
}

/** 密码对了才回列表，和服务器一样。 */
function listing(tokens: unknown[] = [alice]): void {
  server.on('GET', TOKENS, (call) =>
    call.headers.authorization === `Bearer ${PASSWORD}`
      ? { body: { status: 200, tokens, configured: [{ name: 'env-1', source: 'env', files: true }], token_required: false, allow_files: true } }
      : { status: 401, body: { status: 401, detail: 'Wrong administrator password' } },
  );
}

async function load(sessionData: Record<string, string> = {}): Promise<void> {
  session = installSession(sessionData);
  vi.resetModules();
  admin = await import('../src/admin');
}

beforeEach(async () => {
  server = installFetch();
  installStorage();
  location = installLocation();
  await load();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('signing in', () => {
  it('does not restore the password when statistics arrive after sign-out', async () => {
    listing();
    let resolveStats!: (response: Response) => void;
    const stats = new Promise<Response>((resolve) => { resolveStats = resolve; });
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      url.endsWith('/stats') ? stats : original(url, init));
    expect(await admin.adminSignIn(PASSWORD)).toBe(true);
    expect(admin.admin.busy).toBe(false);
    admin.adminSignOut();
    resolveStats(Response.json({ totals: {}, days: {}, disk: {} }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.size).toBe(0);
    expect(admin.admin.stats).toBeNull();
  });

  it('rejects a wrong password and keeps nothing', async () => {
    listing();
    expect(await admin.adminSignIn('not-the-password')).toBe(false);
    expect(admin.admin.signedIn).toBe(false);
    expect(admin.admin.error).toBe('管理员密码不对。');
    expect(session.size).toBe(0);
    expect(admin.hasAdminPassword()).toBe(false);
  });

  it('does not send a password that could not travel in a header', async () => {
    listing();
    for (const unusable of ['correct horse battery', '一个很长的中文密码']) {
      expect(await admin.adminSignIn(unusable)).toBe(false);
      expect(admin.admin.error).toBe('管理员密码不对。');
    }
    expect(server.calls).toHaveLength(0);
    expect(session.size).toBe(0);
  });

  it('loads the tokens with the right password, and keeps it for this tab only', async () => {
    listing();
    expect(await admin.adminSignIn(`  ${PASSWORD} `)).toBe(true);
    expect(admin.admin.signedIn).toBe(true);
    expect(admin.admin.tokens).toEqual([alice]);
    expect(admin.admin.configured).toHaveLength(1);
    expect(admin.admin.allowFiles).toBe(true);
    // 放在 sessionStorage 里，不进 localStorage。
    expect(session.get('fwgen.admin')).toBe(PASSWORD);
    expect(localStorage.getItem('fwgen.admin')).toBeNull();
    // 只发给本站的管理接口，而且不走缓存。
    expect(server.calls.every((call) => call.url.startsWith('/api/v1/admin/'))).toBe(true);
    expect(server.calls.every((call) => call.cache === 'no-store')).toBe(true);
  });

  it('says how long to wait after too many wrong passwords', async () => {
    server.on('GET', TOKENS, () => ({ status: 429, body: { status: 429, detail: 'Too many failed sign-in attempts', retry_after: 840 } }));
    expect(await admin.adminSignIn(PASSWORD)).toBe(false);
    expect(admin.admin.error).toBe('密码输错次数太多，请在 14 分钟后再试。');
  });

  it('says so when the site has no administration page', async () => {
    expect(await admin.adminSignIn(PASSWORD)).toBe(false);
    expect(admin.admin.error).toContain('没有开启管理页面');
  });

  it('picks up the password again after a reload of the tab, and forgets it on sign-out', async () => {
    await load({ 'fwgen.admin': PASSWORD });
    listing();
    expect(admin.hasAdminPassword()).toBe(true);
    await admin.adminResume();
    expect(admin.admin.signedIn).toBe(true);

    admin.adminSignOut();
    expect(admin.admin.signedIn).toBe(false);
    expect(admin.admin.tokens).toEqual([]);
    expect(session.size).toBe(0);
  });
});

describe('managing tokens', () => {
  beforeEach(async () => {
    listing();
    await admin.adminSignIn(PASSWORD);
    server.calls.length = 0;
  });

  it('creates a token and shows it once', async () => {
    const bob = { ...alice, id: 'b'.repeat(16), name: 'bob', builds_per_hour: 5 };
    server.on('POST', TOKENS, () => ({ status: 201, body: { status: 201, token: 'f'.repeat(48), entry: bob } }));
    expect(await admin.adminCreate({ name: 'bob', builds_per_hour: 5, files: false })).toBe(true);
    expect(admin.admin.created).toEqual({ name: 'bob', token: 'f'.repeat(48) });
    expect(admin.admin.tokens.map((token) => token.name)).toEqual(['alice', 'bob']);
    expect(server.calls[0]?.body).toEqual({ name: 'bob', builds_per_hour: 5, files: false });
    expect(server.calls[0]?.headers.authorization).toBe(`Bearer ${PASSWORD}`);
    // 令牌不落到任何存储里。
    expect([...session.values()].join()).not.toContain('f'.repeat(48));
  });

  it('reports why a token could not be created', async () => {
    server.on('POST', TOKENS, () => ({ status: 409, body: { status: 409, detail: 'A token named "alice" already exists' } }));
    expect(await admin.adminCreate({ name: 'alice', files: false })).toBe(false);
    expect(admin.admin.error).toBe('已经有同名的令牌了，换一个名称。');
    expect(admin.admin.signedIn).toBe(true);
  });

  it('disables, enables and deletes', async () => {
    const url = `${TOKENS}/${alice.id}`;
    server.on('PATCH', url, (call) => ({ body: { status: 200, entry: { ...alice, disabled: (call.body as { disabled: boolean }).disabled } } }));
    expect(await admin.adminSetDisabled(alice.id, true)).toBe(true);
    expect(admin.admin.tokens[0]?.disabled).toBe(true);
    expect(admin.tokenStatus(admin.admin.tokens[0]!)).toBe('disabled');
    await admin.adminSetDisabled(alice.id, false);
    expect(admin.admin.tokens[0]?.disabled).toBe(false);

    server.on('DELETE', url, () => ({ body: { status: 200 } }));
    expect(await admin.adminRemove(alice.id)).toBe(true);
    expect(admin.admin.tokens).toEqual([]);
    // 删除请求没有请求体，也就不带 Content-Type。
    const sent = server.calls.find((call) => call.method === 'DELETE');
    expect(sent?.headers['content-type']).toBeUndefined();
  });

  it('goes back to the sign-in form when the password stops being accepted', async () => {
    server.on('GET', TOKENS, () => ({ status: 401, body: { status: 401, detail: 'Wrong administrator password' } }));
    expect(await admin.adminRefresh()).toBe(false);
    expect(admin.admin.signedIn).toBe(false);
    expect(session.size).toBe(0);
    expect(admin.admin.error).toBe('管理员密码不对。');
  });
});

describe('form and status helpers', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');

  it('turns the form into a request', () => {
    expect(admin.toSpec({ name: ' alice ', buildsPerHour: '', days: 0, files: false }, now)).toEqual({ name: 'alice', files: false });
    expect(admin.toSpec({ name: 'bob', buildsPerHour: ' 20 ', days: 30, files: true }, now)).toEqual({
      name: 'bob',
      builds_per_hour: 20,
      files: true,
      expires: '2027-01-10T00:00:00.000Z',
    });
    expect(admin.toSpec({ name: '', buildsPerHour: '', days: 0, files: false }, now)).toBeNull();
    for (const bad of ['0', '-1', '1.5', 'many', '100001']) {
      expect(admin.toSpec({ name: 'x', buildsPerHour: bad, days: 0, files: false }, now), bad).toBeNull();
    }
  });

  it('tells active, disabled and expired tokens apart', () => {
    expect(admin.tokenStatus({}, now)).toBe('active');
    expect(admin.tokenStatus({ expires: '2027-01-01T00:00:00Z' }, now)).toBe('active');
    expect(admin.tokenStatus({ expires: '2026-12-10T00:00:00Z' }, now)).toBe('expired');
    expect(admin.tokenStatus({ disabled: true, expires: '2026-12-10T00:00:00Z' }, now)).toBe('disabled');
  });

  it('follows the address bar', () => {
    location.hash = '#/admin';
    expect(admin.syncAdminFromLocation()).toBe(true);
    expect(admin.adminOpen.value).toBe(true);
    admin.admin.created = { name: 'x', token: 'f'.repeat(48) };
    admin.closeAdmin();
    expect(admin.adminOpen.value).toBe(false);
    expect(location.hash).toBe('');
    // 离开管理页面，刚创建的令牌就不再留着。
    expect(admin.admin.created).toBeNull();
    location.hash = '#/build/self/abcdef0123456789';
    expect(admin.syncAdminFromLocation()).toBe(false);
  });
});
