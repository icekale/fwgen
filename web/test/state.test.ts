import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASU_URL,
  installFetch,
  installMeta,
  installStorage,
  overviewFixture,
  type FakeServer,
} from './helpers';

type State = typeof import('../src/state');

let server: FakeServer;
let storage: Map<string, string>;

/** state.ts 是模块级单例，每个用例重新加载一份。 */
async function loadState(): Promise<State> {
  vi.resetModules();
  return import('../src/state');
}

async function ready(state: State): Promise<void> {
  await state.loadOverview();
  await vi.waitFor(() => expect(state.devices.value.length).toBeGreaterThan(0));
}

async function pickX86(state: State): Promise<void> {
  const entry = state.devices.value.find((d) => d.target === 'x86/64');
  expect(entry).toBeDefined();
  state.selectDevice(entry!);
  await vi.waitFor(() => expect(state.pkgIndex.value).not.toBeNull());
}

beforeEach(() => {
  server = installFetch();
  storage = installStorage();
  installMeta(server);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loading', () => {
  it('picks the default version and loads the device list', async () => {
    const state = await loadState();
    await ready(state);
    expect(state.form.version).toBe('25.12.2');
    expect(state.devices.value.map((d) => d.id).sort()).toEqual(['generic', 'xiaomi_ax3600']);
  });

  it('loads profiles and packages when a device is selected', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    expect(state.profiles.value?.arch_packages).toBe('x86_64');
    expect(state.defaultPackages.value).toEqual(['base-files', 'dnsmasq-full', 'firewall4', 'kmod-e1000', 'kmod-igc']);
    expect(state.availableCatalog.value.map((e) => e.name).sort()).toEqual(['luci-app-ttyd', 'luci-app-upnp']);
    expect(state.availableProxies.value.map((e) => e.name)).toEqual(['luci-app-passwall']);
    expect(state.availableThemes.value).toEqual(['luci-theme-argon', 'luci-theme-bootstrap']);
    expect(state.showRootfs.value).toBe(true);
    expect(state.showImageOptions.value).toBe(true);
  });

  it('hides rootfs size and image options for a NAND router', async () => {
    const state = await loadState();
    await ready(state);
    state.selectDevice(state.devices.value.find((d) => d.id === 'xiaomi_ax3600')!);
    await vi.waitFor(() => expect(state.pkgIndex.value).not.toBeNull());
    expect(state.showRootfs.value).toBe(false);
    expect(state.showImageOptions.value).toBe(false);
    expect(state.buildRequest.value).not.toHaveProperty('image');
  });

  it('drops the device when it does not exist in the newly selected version', async () => {
    const state = await loadState();
    await ready(state);
    state.selectDevice(state.devices.value.find((d) => d.id === 'xiaomi_ax3600')!);
    await vi.waitFor(() => expect(state.pkgIndex.value).not.toBeNull());
    state.form.version = '24.10.7';
    await vi.waitFor(() => expect(state.deviceGone.value).toBe(true));
    expect(state.form.device).toBeNull();
  });

  it('reports a failed overview request', async () => {
    server.on('GET', '/api/v1/overview', () => ({ status: 503, body: 'upstream down' }));
    const state = await loadState();
    await state.loadOverview();
    expect(state.overview.value).toBeNull();
    expect(state.overviewError.value).toBe('upstream down');
  });
});

describe('build request', () => {
  it('applies device exclusions before displaying or removing defaults', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    state.profiles.value = { ...state.profiles.value!, profiles: { generic: {
      ...state.targetProfile.value!, device_packages: ['-base-files', 'demo', '-demo'],
    } } };
    expect(state.defaultPackages.value).toEqual(['dnsmasq-full', 'firewall4', 'kmod-igc']);
  });

  it('requires a usable local gateway and excludes PPPoE in bypass mode', async () => {
    const state = await loadState();
    Object.assign(state.form, { bypass: true, gateway: '192.168.1.1', lanIp: '' });
    expect(state.fieldErrors.value.lanIp?.key).toBe('err.bypassLan');
    Object.assign(state.form, { lanIp: '192.168.2.2', netmask: '255.255.255.0', pppoeUser: 'user', pppoePassword: 'pw' });
    for (const gateway of ['192.168.1.1', '192.168.2.0', '192.168.2.255']) {
      state.form.gateway = gateway;
      expect(state.fieldErrors.value.gateway).toBeDefined();
      expect(state.defaultsInput.value.bypass).toBeUndefined();
    }
    expect(state.fieldErrors.value.pppoe?.key).toBe('err.bypassPppoe');
    expect(state.defaultsInput.value.pppoe).toBeUndefined();
  });

  it('is minimal for an untouched form', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    expect(state.blockers.value).toEqual([]);
    expect(state.buildRequest.value).toEqual({
      version: '25.12.2',
      target: 'x86/64',
      profile: 'generic',
      packages: [],
      diff_packages: false,
      client: 'fwgen-web/0.1.0',
      image: { filesystems: ['squashfs'], boot: ['efi', 'bios'], formats: [] },
    });
  });

  it('combines packages, script, rootfs size and image options', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    const { form } = state;
    form.removedDefaults.push('kmod-e1000');
    form.selected.push('luci-app-ttyd', 'luci-app-passwall', 'luci-app-not-in-index');
    form.themes.push('luci-theme-argon');
    form.defaultTheme = 'luci-theme-argon';
    form.customPackages = 'vim -firewall4';
    form.lanIp = '192.168.5.1';
    form.password = 'my secret pw';
    form.hostname = 'r86s';
    form.https = true;
    form.rootfsSize = 1024;
    form.imgFilesystems = ['squashfs', 'ext4'];
    form.imgFormats = ['vmdk'];
    form.imgTargz = true;
    form.customScript = 'echo custom';

    const request = state.buildRequest.value!;
    expect(state.blockers.value).toEqual([]);
    expect(request.packages).toEqual([
      'luci-app-ttyd',
      'luci-app-passwall',
      'luci-theme-argon',
      'luci-ssl',
      'vim',
      'luci-i18n-ttyd-zh-cn',
      'luci-i18n-passwall-zh-cn',
      '-kmod-e1000',
      '-firewall4',
    ]);
    expect(request.rootfs_size_mb).toBe(1024);
    expect(request.image).toEqual({
      filesystems: ['squashfs', 'ext4', 'targz'],
      boot: ['efi', 'bios'],
      formats: ['vmdk'],
    });

    const script = request.defaults!;
    expect(script).toContain(`uci set network.lan.ipaddr='192.168.5.1'`);
    expect(script).toContain(`uci set network.lan.netmask='255.255.255.0'`);
    expect(script).toContain(`uci set system.@system[0].hostname='r86s'`);
    expect(script).toContain(`uci set luci.main.mediaurlbase='/luci-static/argon'`);
    expect(script).toContain(`uci set uhttpd.main.redirect_https='1'`);
    expect(script).toMatch(/sed -i 's\|\^root:\[\^:\]\*:\|root:\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}:\|' \/etc\/shadow/);
    expect(script).not.toContain('my secret pw');
    expect(script).toContain('echo custom');
    expect(state.generatedScript.value).not.toContain('echo custom');
  });

  it('omits Chinese translations when the option is off', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    state.form.selected.push('luci-app-ttyd');
    state.form.addZhI18n = false;
    expect(state.buildRequest.value!.packages).toEqual(['luci-app-ttyd']);
  });

  it('uses the gateway as DNS in bypass mode when DNS is left empty', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    Object.assign(state.form, { bypass: true, gateway: '192.168.1.1', lanIp: '192.168.1.2' });
    const script = state.buildRequest.value!.defaults!;
    expect(script).toContain(`uci set network.lan.gateway='192.168.1.1'`);
    expect(script).toContain(`uci add_list network.lan.dns='192.168.1.1'`);
    expect(script).toContain(`uci set dhcp.lan.ignore='1'`);
  });

  it('forgets a default theme that is no longer selected', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    state.form.themes.push('luci-theme-argon');
    state.form.defaultTheme = 'luci-theme-argon';
    await vi.waitFor(() => expect(state.generatedScript.value).toContain('/luci-static/argon'));
    state.form.themes.splice(0);
    await vi.waitFor(() => expect(state.form.defaultTheme).toBe(''));
    expect(state.generatedScript.value).toBe('');
  });
});

describe('validation', () => {
  it('blocks submission and keeps invalid values out of the script', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    const { form } = state;
    form.lanIp = '192.168.1.300';
    form.hostname = 'bad host';
    form.wifiSsid = 'Home';
    form.wifiKey = 'short';
    form.pppoeUser = 'user';
    form.rootfsSize = 99999;
    form.customPackages = 'ok $(bad)';
    form.imgBoot = [];

    const errors = state.fieldErrors.value;
    expect(errors.lanIp?.key).toBe('err.ip');
    expect(errors.hostname?.key).toBe('err.hostname');
    expect(errors.wifiKey?.key).toBe('err.wifiKey');
    // 账号在、密码没了（密码不保存）：提示重新填密码。
    expect(errors.pppoe?.key).toBe('err.pppoePasswordMissing');
    form.wifiKey = '';
    form.pppoeUser = '';
    form.pppoePassword = 'secret';
    expect(state.fieldErrors.value.wifiKey?.key).toBe('err.wifiKeyMissing');
    expect(state.fieldErrors.value.pppoe?.key).toBe('err.pppoeBoth');
    expect(errors.rootfs).toEqual({ key: 'err.rootfs', params: { max: 2048 } });
    expect(errors.packages?.key).toBe('err.packages');
    expect(errors.imgBoot?.key).toBe('err.imgBoot');
    expect(state.canSubmit.value).toBe(false);
    expect(state.generatedScript.value).toBe('');
  });

  it('rejects a LAN address on the edge of its subnet and a gateway equal to it', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    state.form.lanIp = '192.168.1.255';
    expect(state.fieldErrors.value.lanIp?.key).toBe('err.ipEdge');
    Object.assign(state.form, { lanIp: '192.168.1.2', bypass: true, gateway: '192.168.1.2', dns: '1.1.1.1 x' });
    expect(state.fieldErrors.value.gateway?.key).toBe('err.gatewaySame');
    expect(state.fieldErrors.value.dns?.key).toBe('err.dns');
    state.form.gateway = '';
    expect(state.fieldErrors.value.gateway?.key).toBe('err.gatewayRequired');
  });

  it('blocks an oversized first-boot script', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    state.form.customScript = `# ${'x'.repeat(20480)}`;
    expect(state.fieldErrors.value.defaults?.key).toBe('err.defaultsTooLong');
    expect(state.canSubmit.value).toBe(false);
  });

  it('requires a token when the server says so', async () => {
    server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({ token_required: true }) }));
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    expect(state.blockers.value.map((b) => b.key)).toEqual(['err.tokenRequired']);
  });
});

describe('official ASU backend', () => {
  it('switches limits, hides extensions and never exposes the token', async () => {
    const state = await loadState();
    state.setToken('secret-token');
    await ready(state);
    await pickX86(state);
    state.form.rootfsSize = 3000;
    expect(state.fieldErrors.value.rootfs).toBeDefined();

    state.form.backend = 'asu';
    await vi.waitFor(() => expect(state.asuOverview.value).not.toBeNull());

    expect(state.backend.value).toEqual({ kind: 'asu', url: ASU_URL });
    expect(state.limits.value.maxRootfs).toBe(4096);
    expect(state.fieldErrors.value.rootfs).toBeUndefined();
    expect(state.showImageOptions.value).toBe(false);
    expect(state.filesAvailable.value).toBe(false);
    expect(state.buildRequest.value).not.toHaveProperty('image');
    expect(state.buildRequest.value).not.toHaveProperty('files_id');
    expect(state.blockers.value).toEqual([]);

    for (const call of server.callsTo(ASU_URL)) {
      expect(call.headers).not.toHaveProperty('authorization');
    }
    expect(server.callsTo('/api/v1/overview')[0].headers.authorization).toBe('Bearer secret-token');
  });

  it('blocks versions the ASU does not build', async () => {
    const state = await loadState();
    await ready(state);
    state.form.version = '24.10.7';
    await vi.waitFor(() => expect(state.devices.value.length).toBe(1));
    await pickX86(state);
    state.form.backend = 'asu';
    await vi.waitFor(() => expect(state.asuOverview.value).not.toBeNull());
    expect(state.blockers.value).toEqual([{ key: 'err.asuVersion', params: { version: '24.10.7' } }]);
  });

  it('falls back to the self-hosted backend when no ASU is configured', async () => {
    storage.set('fwgen.form.v1', JSON.stringify({ backend: 'asu' }));
    server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({}, false) }));
    const state = await loadState();
    expect(state.form.backend).toBe('asu');
    await ready(state);
    expect(state.form.backend).toBe('self');
    expect(state.backend.value.kind).toBe('self');
  });
});

describe('custom files', () => {
  it('checks the file grant and invalidates late responses on reset, import or token changes', async () => {
    server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({ trusted: true, can_upload: false }) }));
    const state = await loadState();
    await ready(state);
    expect(state.filesAvailable.value).toBe(false);
    for (const change of [state.resetForm, () => state.applyConfig({}, 'file'), () => state.setToken('another')]) {
      const started = state.currentUpload();
      state.upload.uploading = true;
      change();
      expect(state.currentUpload()).not.toBe(started);
      expect(state.upload.uploading).toBe(false);
    }
  });

  it('attaches files_id only for a trusted request on the self-hosted backend', async () => {
    server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({ trusted: true }) }));
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    expect(state.filesAvailable.value).toBe(true);
    state.upload.info = { status: 200, files_id: 'f1', size: 10, entries: 1 };
    expect(state.buildRequest.value!.files_id).toBe('f1');
    state.overviewLoading.value = true;
    expect(state.canSubmit.value).toBe(false);
    state.overviewLoading.value = false;
    expect(state.buildRequest.value!.files_id).toBe('f1');
    state.upload.uploading = true;
    expect(state.blockers.value.map((b) => b.key)).toContain('err.uploading');
  });

  it('does not attach files_id for an untrusted request', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    state.upload.info = { status: 200, files_id: 'f1', size: 10, entries: 1 };
    expect(state.filesAvailable.value).toBe(false);
    expect(state.buildRequest.value).not.toHaveProperty('files_id');
  });
});

describe('persistence', () => {
  it('requires explicit script consent even after a preset or dismissal', async () => {
    const state = await loadState();
    const { PRESETS } = await import('../src/presets');
    await ready(state);
    await pickX86(state);
    state.applyConfig({ customScript: 'echo imported' }, 'link');
    state.applyPreset(PRESETS[0]!);
    state.dismissImport();
    expect(state.form.customScript).toBe('');
    expect(state.blockers.value.map((error) => error.key)).toContain('config.reviewScript');
    expect(state.buildRequest.value?.defaults ?? '').not.toContain('echo imported');
    state.decideScript(true);
    expect(state.buildRequest.value?.defaults).toContain('echo imported');
    await Promise.resolve();
    expect(storage.get('fwgen.form.v1')).not.toContain('echo imported');
    expect((await loadState()).form.customScript).toBe('');
  });

  it('quarantines legacy scripts on reload and allows discarding them', async () => {
    storage.set('fwgen.form.v1', JSON.stringify({ customScript: 'echo old' }));
    const state = await loadState();
    expect(state.pendingScript.value).toBe('echo old');
    expect(storage.get('fwgen.form.v1')).not.toContain('echo old');
    state.decideScript(false);
    expect(state.pendingScript.value).toBe('');
    expect(state.form.customScript).toBe('');
  });

  it('saves the form without any password', async () => {
    const state = await loadState();
    await ready(state);
    Object.assign(state.form, {
      lanIp: '192.168.5.1',
      password: 'root-secret',
      pppoeUser: 'user',
      pppoePassword: 'pppoe-secret',
      wifiSsid: 'Home',
      wifiKey: 'wifi-secret-key',
    });
    await vi.waitFor(() => expect(storage.get('fwgen.form.v1')).toContain('192.168.5.1'));
    const saved = storage.get('fwgen.form.v1')!;
    expect(saved).toContain('"pppoeUser":"user"');
    expect(saved).toContain('"wifiSsid":"Home"');
    for (const secret of ['root-secret', 'pppoe-secret', 'wifi-secret-key']) {
      expect(saved).not.toContain(secret);
    }
  });

  it('restores saved settings and ignores malformed fields', async () => {
    storage.set(
      'fwgen.form.v1',
      JSON.stringify({
        lanIp: '10.0.0.1',
        selected: ['luci-app-ttyd'],
        themes: 'not-an-array',
        rootfsSize: 512,
        keepDhcp: 'yes',
        password: 'should-be-ignored',
        device: { target: 'x86/64', id: 'generic', title: 'Generic x86/64' },
      }),
    );
    const state = await loadState();
    expect(state.form.lanIp).toBe('10.0.0.1');
    expect(state.form.selected).toEqual(['luci-app-ttyd']);
    expect(state.form.themes).toEqual([]);
    expect(state.form.rootfsSize).toBe(512);
    expect(state.form.keepDhcp).toBe(false);
    expect(state.form.password).toBe('');
    expect(state.form.device).toEqual({ target: 'x86/64', id: 'generic', title: 'Generic x86/64' });
  });

  it('survives corrupt storage', async () => {
    storage.set('fwgen.form.v1', '{not json');
    const state = await loadState();
    expect(state.form.lanIp).toBe('');
  });

  it('reset clears options but keeps version and device', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    Object.assign(state.form, { lanIp: '10.0.0.1', password: 'x', https: true });
    state.form.selected.push('luci-app-ttyd');
    state.resetForm();
    expect(state.form.lanIp).toBe('');
    expect(state.form.password).toBe('');
    expect(state.form.https).toBe(false);
    expect(state.form.selected).toEqual([]);
    expect(state.form.version).toBe('25.12.2');
    expect(state.form.device?.id).toBe('generic');
  });

  it('stores and clears the token', async () => {
    const state = await loadState();
    state.setToken('  abc  ');
    expect(state.token.value).toBe('abc');
    expect(storage.get('fwgen.token')).toBe('abc');
    state.setToken('');
    expect(storage.has('fwgen.token')).toBe(false);
  });
});

describe('extra package sources', () => {
  const featured = [{ name: 'luci-app-store', title: { zh: 'iStore 应用商店', en: 'iStore' }, source: 'istore' }];

  beforeEach(() => {
    server.on('GET', '/api/v1/meta/25.12.2/x86/64/packages', () => ({
      body: {
        architecture: 'x86_64',
        packages: { 'luci-app-ttyd': '1', vim: '9.1' },
        extra_packages: { 'luci-app-store': '0.2.0-r3', taskd: '1.0.3-r2' },
        featured,
      },
    }));
  });

  it('offers featured packages and builds with them on the self-hosted backend', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    expect(state.featuredPackages.value).toEqual(featured);
    expect(state.pkgIndex.value).toHaveProperty('taskd');
    state.form.selected.push('luci-app-store');
    state.form.customPackages = 'taskd';
    expect(state.buildRequest.value?.packages).toEqual(['luci-app-store', 'taskd']);
    expect(state.unknownCustom.value).toEqual([]);
  });

  it('hides them and leaves them out of the request for the official ASU', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    state.form.selected.push('luci-app-store', 'luci-app-ttyd');
    state.form.backend = 'asu';
    await vi.waitFor(() => expect(state.asuOverview.value).not.toBeNull());
    expect(state.featuredPackages.value).toEqual([]);
    expect(state.pkgIndex.value).not.toHaveProperty('luci-app-store');
    expect(state.buildRequest.value?.packages).toEqual(['luci-app-ttyd']);
    state.form.customPackages = 'taskd';
    expect(state.unknownCustom.value).toEqual(['taskd']);
  });
});

describe('snapshot versions', () => {
  const VERSIONS = ['25.12.2', '24.10.7', '25.12-SNAPSHOT', 'SNAPSHOT'];

  beforeEach(() => {
    server.on('GET', '/api/v1/overview', () => ({
      body: { ...overviewFixture(), versions: VERSIONS, default_version: '25.12.2' },
    }));
    for (const version of ['25.12-SNAPSHOT', 'SNAPSHOT']) {
      server.on('GET', `/api/v1/meta/${version}/overview`, () => ({
        body: { release: version, profiles: [{ id: 'generic', target: 'x86/64', titles: [{ title: 'Generic x86/64' }] }] },
      }));
      server.on('GET', `/api/v1/meta/${version}/x86/64/profiles`, () => ({
        body: {
          arch_packages: 'x86_64',
          default_packages: ['base-files'],
          target: 'x86/64',
          version_number: version,
          version_code: 'r99999-abcdef',
          profiles: { generic: { device_packages: [], titles: [{ title: 'Generic x86/64' }], images: [] } },
        },
      }));
      server.on('GET', `/api/v1/meta/${version}/x86/64/packages`, () => ({
        body: { architecture: 'x86_64', packages: { vim: '9.1' } },
      }));
    }
  });

  it('keeps the release the server names as default', async () => {
    const state = await loadState();
    await ready(state);
    expect(state.form.version).toBe('25.12.2');
    expect(state.overview.value?.versions).toEqual(VERSIONS);
  });

  it('loads devices and builds a request for a snapshot', async () => {
    const state = await loadState();
    await ready(state);
    state.form.version = '25.12-SNAPSHOT';
    await vi.waitFor(() => expect(server.callsTo('/api/v1/meta/25.12-SNAPSHOT/overview')).toHaveLength(1));
    await vi.waitFor(() => expect(state.devices.value.map((d) => d.id)).toEqual(['generic']));
    await pickX86(state);
    expect(state.blockers.value).toEqual([]);
    expect(state.buildRequest.value).toMatchObject({ version: '25.12-SNAPSHOT', target: 'x86/64', profile: 'generic' });
  });

  it('remembers a snapshot across reloads while the server still offers it', async () => {
    storage.set('fwgen.form.v1', JSON.stringify({ version: 'SNAPSHOT' }));
    const state = await loadState();
    expect(state.form.version).toBe('SNAPSHOT');
    await state.loadOverview();
    expect(state.form.version).toBe('SNAPSHOT');
  });

  it('falls back to the default release when a remembered snapshot is gone', async () => {
    storage.set('fwgen.form.v1', JSON.stringify({ version: '23.05-SNAPSHOT' }));
    const state = await loadState();
    await state.loadOverview();
    expect(state.form.version).toBe('25.12.2');
  });

  it('compares snapshot names with what the official ASU builds', async () => {
    const state = await loadState();
    await ready(state);
    state.form.version = '25.12-SNAPSHOT';
    await vi.waitFor(() => expect(state.devices.value.map((d) => d.id)).toEqual(['generic']));
    await pickX86(state);
    state.form.backend = 'asu';
    await vi.waitFor(() => expect(state.asuOverview.value).not.toBeNull());
    // 假 ASU 的 25.12 分支里有 25.12-SNAPSHOT，没有主线 SNAPSHOT。
    expect(state.blockers.value).toEqual([]);
    state.form.version = 'SNAPSHOT';
    await vi.waitFor(() => expect(state.profiles.value?.version_number).toBe('SNAPSHOT'));
    expect(state.blockers.value).toEqual([{ key: 'err.asuVersion', params: { version: 'SNAPSHOT' } }]);
  });
});

describe('captcha', () => {
  const captcha = { provider: 'turnstile', site_key: 'site-key-1' };

  it('blocks submission until the verification is done', async () => {
    server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({ captcha }) }));
    const state = await loadState();
    const { captchaToken } = await import('../src/captcha');
    await ready(state);
    await pickX86(state);
    expect(state.captchaConfig.value).toEqual(captcha);
    expect(state.blockers.value).toEqual([{ key: 'err.captcha' }]);
    captchaToken.value = 'token-1';
    expect(state.blockers.value).toEqual([]);
  });

  it('is not needed for a trusted request, on the official ASU, or when the server has it off', async () => {
    server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({ captcha, trusted: true }) }));
    let state = await loadState();
    await ready(state);
    await pickX86(state);
    expect(state.captchaConfig.value).toBeNull();
    expect(state.blockers.value).toEqual([]);

    // 每次重新加载前清掉记住的表单，否则版本不变、机型列表不会自动加载。
    storage.clear();
    server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({ captcha }) }));
    state = await loadState();
    await ready(state);
    await pickX86(state);
    state.form.backend = 'asu';
    await vi.waitFor(() => expect(state.asuOverview.value).not.toBeNull());
    expect(state.captchaConfig.value).toBeNull();
    expect(state.blockers.value).toEqual([]);

    for (const off of [null, undefined, { provider: 'other', site_key: 'x' }, { provider: 'turnstile', site_key: '' }]) {
      storage.clear();
      server.on('GET', '/api/v1/overview', () => ({ body: overviewFixture({ captcha: off }) }));
      state = await loadState();
      await ready(state);
      expect(state.captchaConfig.value).toBeNull();
    }
  });
});

describe('importing settings', () => {
  it('replaces the form but keeps typed passwords and the backend', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    Object.assign(state.form, { lanIp: '10.0.0.1', password: 'typed-password', https: true });
    state.form.selected.push('luci-app-upnp');

    state.applyConfig({ hostname: 'imported', selected: ['luci-app-ttyd'], customScript: 'echo hi\n' }, 'file');
    expect(state.form.hostname).toBe('imported');
    expect(state.form.selected).toEqual(['luci-app-ttyd']);
    // 配置里没有的选项回到默认值，而不是保留原来的。
    expect(state.form.lanIp).toBe('');
    expect(state.form.https).toBe(false);
    expect(state.form.password).toBe('typed-password');
    expect(state.form.backend).toBe('self');
    // 配置里没写版本和机型，保持当前选的。
    expect(state.form.version).toBe('25.12.2');
    expect(state.form.device?.id).toBe('generic');
    expect(state.imported.value).toEqual({ source: 'file', failed: false, hasScript: true, versionDropped: '' });
  });

  it('can be undone', async () => {
    const state = await loadState();
    await ready(state);
    await pickX86(state);
    Object.assign(state.form, { lanIp: '10.0.0.1', password: 'typed-password' });
    state.applyConfig({ lanIp: '192.168.9.1', device: null }, 'link');
    expect(state.form.device).toBeNull();
    expect(state.canUndoImport.value).toBe(true);
    state.undoImport();
    expect(state.form.lanIp).toBe('10.0.0.1');
    expect(state.form.password).toBe('typed-password');
    expect(state.form.device?.id).toBe('generic');
    expect(state.imported.value).toBeNull();
    expect(state.canUndoImport.value).toBe(false);
  });

  it('keeps the current version when the imported one is not offered', async () => {
    const state = await loadState();
    await ready(state);
    state.applyConfig({ version: '23.05.4', lanIp: '10.0.0.1' }, 'file');
    expect(state.form.version).toBe('25.12.2');
    expect(state.form.lanIp).toBe('10.0.0.1');
    expect(state.imported.value?.versionDropped).toBe('23.05.4');
  });

  it('switches version and device together, and drops a device the version lacks', async () => {
    const state = await loadState();
    await ready(state);
    state.applyConfig(
      { version: '24.10.7', device: { target: 'x86/64', id: 'generic', title: 'old title' } },
      'file',
    );
    await vi.waitFor(() => expect(state.pkgIndex.value).not.toBeNull());
    expect(state.form.version).toBe('24.10.7');
    expect(state.form.device).toEqual({ target: 'x86/64', id: 'generic', title: 'Generic x86/64' });

    // 版本不变、机型不存在：当场清掉并提示。
    state.applyConfig({ device: { target: 'ath79/generic', id: 'nope', title: 'Nope' } }, 'file');
    expect(state.form.device).toBeNull();
    expect(state.deviceGone.value).toBe(true);
  });

  it('never takes the backend from imported settings', async () => {
    const state = await loadState();
    await ready(state);
    state.applyConfig({ backend: 'asu', lanIp: '10.0.0.1' }, 'link');
    expect(state.form.backend).toBe('self');
  });

  it('applies a share link from the address bar and removes it from there', async () => {
    const { exportConfig, shareHash } = await import('../src/share');
    const { baseForm } = await import('../src/formdata');
    const shared = { ...baseForm(false), lanIp: '192.168.7.1', selected: ['luci-app-ttyd'], password: 'secret-pw' };
    const location = { hash: shareHash(exportConfig(shared, { script: false, compact: true })), pathname: '/', search: '' };
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', { replaceState: () => (location.hash = '') });

    const state = await loadState();
    await ready(state);
    expect(state.consumeShareHash()).toBe(true);
    expect(location.hash).toBe('');
    expect(state.form.lanIp).toBe('192.168.7.1');
    expect(state.form.selected).toEqual(['luci-app-ttyd']);
    expect(state.form.password).toBe('');
    expect(state.imported.value).toMatchObject({ source: 'link', failed: false, hasScript: false });

    // 不是分享链接时什么都不做。
    location.hash = '#/build/self/abcdef0123456789';
    expect(state.consumeShareHash()).toBe(false);
    expect(location.hash).toBe('#/build/self/abcdef0123456789');
  });

  it('reports a damaged share link without touching the form', async () => {
    const location = { hash: '#/c/not-a-config', pathname: '/', search: '' };
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', { replaceState: () => (location.hash = '') });
    const state = await loadState();
    await ready(state);
    state.form.lanIp = '10.0.0.1';
    expect(state.consumeShareHash()).toBe(true);
    expect(location.hash).toBe('');
    expect(state.form.lanIp).toBe('10.0.0.1');
    expect(state.imported.value).toEqual({ source: 'link', failed: true, hasScript: false, versionDropped: '' });
    expect(state.canUndoImport.value).toBe(false);
  });
});

describe('package name table', () => {
  it('follows the package index of the current backend', async () => {
    const state = await loadState();
    await ready(state);
    expect(state.packageNames.value.names).toEqual([]);
    await pickX86(state);
    expect(state.packageNames.value.names).toContain('luci-app-ttyd');
    expect(state.packageNames.value.names).toHaveLength(Object.keys(state.pkgIndex.value!).length);
  });
});
