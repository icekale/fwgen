// 测试用的假服务器与浏览器全局对象。
import { vi } from 'vitest';
import type { MetaOverview, Overview, PackagesResponse, TargetProfiles } from '../src/types';

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  /** fetch 的 cache 选项。 */
  cache?: string;
}

/** 返回响应；想模拟网络错误就直接 throw。 */
export type Handler = (call: RecordedCall) => { status?: number; body: unknown; headers?: Record<string, string> };

export interface FakeServer {
  calls: RecordedCall[];
  /** 精确匹配 `METHOD url`；后注册的覆盖先注册的。 */
  on(method: string, url: string, handler: Handler): void;
  /** 返回匹配 url 前缀的调用。 */
  callsTo(prefix: string): RecordedCall[];
}

export function installFetch(): FakeServer {
  const calls: RecordedCall[] = [];
  const routes = new Map<string, Handler>();

  const server: FakeServer = {
    calls,
    on(method, url, handler) {
      routes.set(`${method} ${url}`, handler);
    },
    callsTo(prefix) {
      return calls.filter((call) => call.url.startsWith(prefix));
    },
  };

  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => (headers[key] = value));
    let body: unknown = init.body;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: RecordedCall = { url, method, headers, body, cache: init.cache };
    calls.push(call);

    const handler = routes.get(`${method} ${url}`);
    if (!handler) {
      return new Response(JSON.stringify({ status: 404, detail: `no route for ${method} ${url}` }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const result = await handler(call);
    // 204 不能带响应体。
    if (result.status === 204) return new Response(null, { status: 204 });
    const payload = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    return new Response(payload, { status: result.status ?? 200, headers: result.headers });
  });

  return server;
}

/** 内存版 localStorage。 */
export function installStorage(initial: Record<string, string> = {}): Map<string, string> {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, String(value)),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
  });
  return data;
}

/** 够 build.ts 用的 location / history。 */
export function installLocation(hash = ''): { hash: string; pathname: string; search: string } {
  const location = { hash, pathname: '/', search: '' };
  vi.stubGlobal('location', location);
  const navigate = (_state: unknown, _title: string, url: string): void => {
    const index = url.indexOf('#');
    location.hash = index >= 0 ? url.slice(index) : '';
  };
  vi.stubGlobal('history', { pushState: navigate, replaceState: navigate });
  return location;
}

export const ASU_URL = 'https://asu.example.org';

export function overviewFixture(patch: Partial<Overview['server']> = {}, asu = true): Overview {
  return {
    site: { title: 'Test Site', notice: '' },
    server: {
      name: 'fwgen',
      version: '0.1.0',
      allow_defaults: true,
      max_defaults_length: 20480,
      max_custom_rootfs_size_mb: 2048,
      allow_files: true,
      can_upload: patch.trusted === true,
      max_files_size_mb: 50,
      token_required: false,
      trusted: false,
      result_ttl_hours: 24,
      queue: { pending: 0, running: 0, max_pending: 20 },
      ...patch,
    },
    upstream_url: 'https://downloads.immortalwrt.org',
    versions: ['25.12.2', '24.10.7'],
    default_version: '25.12.2',
    asu: asu ? { url: ASU_URL } : null,
  };
}

export const metaFixture: MetaOverview = {
  release: '25.12.2',
  profiles: [
    { id: 'generic', target: 'x86/64', titles: [{ title: 'Generic x86/64' }] },
    { id: 'xiaomi_ax3600', target: 'qualcommax/ipq807x', titles: [{ vendor: 'Xiaomi', model: 'AX3600' }] },
  ],
};

export const x86Profiles: TargetProfiles = {
  arch_packages: 'x86_64',
  default_packages: ['base-files', 'dnsmasq-full', 'firewall4', 'kmod-igc'],
  linux_kernel: { version: '6.12.103', release: '1', vermagic: 'abc' },
  target: 'x86/64',
  version_number: '25.12.2',
  version_code: 'r38135-0c4cd0f9920a',
  profiles: {
    generic: {
      device_packages: ['kmod-e1000', 'kmod-igc'],
      image_prefix: 'immortalwrt-25.12.2-x86-64-generic',
      titles: [{ title: 'Generic x86/64' }],
      images: [
        { name: 'fw-squashfs-combined-efi.img.gz', type: 'combined-efi', filesystem: 'squashfs', sha256: 'a'.repeat(64) },
        { name: 'fw-ext4-combined.img.gz', type: 'combined', filesystem: 'ext4', sha256: 'b'.repeat(64) },
      ],
    },
  },
};

export const ipqProfiles: TargetProfiles = {
  arch_packages: 'aarch64_cortex-a53',
  default_packages: ['base-files', 'dnsmasq-full'],
  linux_kernel: { version: '6.12.103', release: '1', vermagic: 'def' },
  target: 'qualcommax/ipq807x',
  version_number: '25.12.2',
  version_code: 'r38135-0c4cd0f9920a',
  profiles: {
    xiaomi_ax3600: {
      device_packages: ['ipq-wifi-xiaomi_ax3600'],
      titles: [{ vendor: 'Xiaomi', model: 'AX3600' }],
      images: [
        { name: 'fw-squashfs-factory.ubi', type: 'factory', filesystem: 'squashfs', sha256: 'c'.repeat(64) },
        { name: 'fw-squashfs-sysupgrade.bin', type: 'sysupgrade', filesystem: 'squashfs', sha256: 'd'.repeat(64) },
      ],
    },
  },
};

export const packagesFixture: PackagesResponse = {
  architecture: 'x86_64',
  packages: {
    'luci-app-ttyd': '1',
    'luci-i18n-ttyd-zh-cn': '1',
    'luci-app-upnp': '1',
    'luci-app-passwall': '1',
    'luci-i18n-passwall-zh-cn': '1',
    'luci-theme-argon': '1',
    'luci-theme-bootstrap': '1',
    'luci-ssl': '1',
    vim: '9.1',
  },
};

export const asuOverviewFixture = {
  latest: ['25.12.2'],
  branches: {
    '25.12': { enabled: true, versions: ['25.12.2', '25.12.1', '25.12-SNAPSHOT'] },
    '23.05': { enabled: false, versions: ['23.05.7'] },
  },
  server: { allow_defaults: true, max_custom_rootfs_size_mb: 4096, max_defaults_length: 20480 },
};

/** 注册一套完整的元数据路由。 */
export function installMeta(server: FakeServer, overview: Overview = overviewFixture()): void {
  server.on('GET', '/api/v1/overview', () => ({ body: overview }));
  server.on('GET', `${ASU_URL}/api/v1/overview`, () => ({ body: asuOverviewFixture }));
  for (const version of ['25.12.2', '24.10.7']) {
    server.on('GET', `/api/v1/meta/${version}/overview`, () => ({
      body: {
        release: version,
        // 24.10.7 里没有 AX3600，用来测试「机型在新版本里不存在」。
        profiles: version === '25.12.2' ? metaFixture.profiles : metaFixture.profiles.slice(0, 1),
      },
    }));
    server.on('GET', `/api/v1/meta/${version}/x86/64/profiles`, () => ({
      body: { ...x86Profiles, version_number: version },
    }));
    server.on('GET', `/api/v1/meta/${version}/x86/64/packages`, () => ({ body: packagesFixture }));
  }
  server.on('GET', '/api/v1/meta/25.12.2/qualcommax/ipq807x/profiles', () => ({ body: ipqProfiles }));
  server.on('GET', '/api/v1/meta/25.12.2/qualcommax/ipq807x/packages', () => ({
    body: { architecture: 'aarch64_cortex-a53', packages: { 'luci-app-upnp': '1', vim: '9.1' } },
  }));
}
