import { describe, expect, it } from 'vitest';
import { baseForm, cleanFormFields, type FormState } from '../src/formdata';
import {
  MAX_LINK_LENGTH,
  configFileName,
  decodeShare,
  encodeShare,
  exportConfig,
  parseConfigText,
  parseShareHash,
  readConfig,
  shareHash,
} from '../src/share';
import { isSnapshotVersion } from '../src/versions';

function filled(): FormState {
  return {
    ...baseForm(true),
    backend: 'asu',
    version: '25.12.2',
    device: { target: 'x86/64', id: 'generic', title: 'Generic x86/64' },
    removedDefaults: ['kmod-pcnet32'],
    selected: ['luci-app-ttyd', 'luci-app-store'],
    themes: ['luci-theme-argon'],
    defaultTheme: 'luci-theme-argon',
    customPackages: 'vim -ppp',
    lanIp: '192.168.5.1',
    password: 'root-secret',
    hostname: 'r86s',
    pppoeUser: 'user@isp',
    pppoePassword: 'pppoe-secret',
    wifiSsid: '家里的 WiFi',
    wifiKey: 'wifi-secret-key',
    rootfsSize: 512,
    imgBoot: ['efi'],
    customScript: "uci set system.@system[0].zonename='Asia/Shanghai'\n",
  };
}

const SECRETS = ['root-secret', 'pppoe-secret', 'wifi-secret-key'];

describe('exportConfig', () => {
  it('never contains passwords or the backend choice', () => {
    for (const options of [
      { script: true, compact: false },
      { script: false, compact: true },
    ]) {
      const config = exportConfig(filled(), options);
      const text = JSON.stringify(config);
      for (const secret of SECRETS) expect(text).not.toContain(secret);
      expect(config.form).not.toHaveProperty('password');
      expect(config.form).not.toHaveProperty('pppoePassword');
      expect(config.form).not.toHaveProperty('wifiKey');
      expect(config.form).not.toHaveProperty('backend');
      expect(config.fwgen).toBe(1);
    }
  });

  it('leaves the custom script out unless asked', () => {
    expect(exportConfig(filled(), { script: false, compact: true }).form).not.toHaveProperty('customScript');
    expect(exportConfig(filled(), { script: true, compact: true }).form.customScript).toContain('Asia/Shanghai');
  });

  it('keeps only what differs from the defaults when compact', () => {
    const untouched = exportConfig(baseForm(false), { script: true, compact: true });
    expect(untouched.form).toEqual({ addZhI18n: false });
    const config = exportConfig(filled(), { script: false, compact: true });
    expect(config.form).not.toHaveProperty('netmask');
    expect(config.form).not.toHaveProperty('imgFilesystems');
    expect(config.form.imgBoot).toEqual(['efi']);
    expect(config.form.addZhI18n).toBe(true);
    // 完整导出包含所有非机密字段。
    expect(exportConfig(baseForm(false), { script: true, compact: false }).form).toHaveProperty('netmask');
  });

  it('copies lists so later edits do not leak into the export', () => {
    const form = filled();
    const config = exportConfig(form, { script: true, compact: false });
    form.selected.push('luci-app-upnp');
    expect(config.form.selected).toEqual(['luci-app-ttyd', 'luci-app-store']);
  });
});

describe('share links', () => {
  it('round-trips a configuration, including non-ASCII text', () => {
    const config = exportConfig(filled(), { script: true, compact: true });
    const encoded = encodeShare(config);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    const fields = decodeShare(encoded);
    expect(fields).toMatchObject({
      version: '25.12.2',
      device: { target: 'x86/64', id: 'generic', title: 'Generic x86/64' },
      selected: ['luci-app-ttyd', 'luci-app-store'],
      wifiSsid: '家里的 WiFi',
      rootfsSize: 512,
      customScript: "uci set system.@system[0].zonename='Asia/Shanghai'\n",
    });
    expect(fields).not.toHaveProperty('password');
    expect(fields).not.toHaveProperty('backend');
  });

  it('stays short for a typical configuration', () => {
    const hash = shareHash(exportConfig(filled(), { script: false, compact: true }));
    expect(hash.startsWith('#/c/')).toBe(true);
    expect(hash.length).toBeLessThan(MAX_LINK_LENGTH / 4);
  });

  it('recognises share hashes', () => {
    expect(parseShareHash('#/c/abc_DEF-123')).toBe('abc_DEF-123');
    expect(parseShareHash('#/c/')).toBe('');
    expect(parseShareHash('#/build/self/abcdef0123')).toBeNull();
    expect(parseShareHash('#/c/abc/def')).toBeNull();
    expect(parseShareHash('')).toBeNull();
  });

  it('rejects damaged or hostile input', () => {
    expect(decodeShare('')).toBeNull();
    expect(decodeShare('not base64 !!')).toBeNull();
    expect(decodeShare(encodeShare({ fwgen: 1, form: {} }).slice(0, 5))).toBeNull();
    // 合法的 base64，但不是配置。
    expect(decodeShare(btoa('[1,2,3]'))).toBeNull();
    expect(decodeShare(btoa('{"fwgen":2,"form":{}}'))).toBeNull();
    expect(decodeShare(btoa('{"form":{"lanIp":"10.0.0.1"}}'))).toBeNull();
    expect(decodeShare('A'.repeat(500_000))).toBeNull();
  });
});

describe('readConfig', () => {
  it('drops secrets, unknown keys and wrongly typed values', () => {
    const fields = readConfig({
      fwgen: 1,
      form: {
        lanIp: '10.0.0.1',
        password: 'smuggled',
        wifiKey: 'smuggled-key',
        pppoePassword: 'smuggled',
        backend: 'asu',
        token: 'nope',
        __proto__: { polluted: true },
        constructor: 'x',
        keepDhcp: 'yes',
        https: true,
        rootfsSize: '512',
        themes: 'luci-theme-argon',
        selected: ['luci-app-ttyd', 'bad name; rm -rf /', '-ppp', 'luci-app-ttyd'],
        imgFormats: ['vmdk', 'exe'],
        imgBoot: ['efi', 'uefi'],
        device: { target: '../etc', id: 'generic' },
        version: '25.12.2/../..',
        hostname: 'x'.repeat(1000),
      },
    });
    expect(fields).toEqual({
      lanIp: '10.0.0.1',
      https: true,
      selected: ['luci-app-ttyd'],
      imgFormats: ['vmdk'],
      imgBoot: ['efi'],
    });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('accepts release and snapshot version names', () => {
    for (const version of ['25.12.2', '24.10.7', '25.12-SNAPSHOT', 'SNAPSHOT']) {
      expect(readConfig({ fwgen: 1, form: { version } })).toEqual({ version });
    }
  });

  it('keeps a well-formed device and falls back to its id for the title', () => {
    expect(readConfig({ fwgen: 1, form: { device: { target: 'mediatek/filogic', id: 'glinet_gl-mt6000' } } })).toEqual({
      device: { target: 'mediatek/filogic', id: 'glinet_gl-mt6000', title: 'glinet_gl-mt6000' },
    });
    expect(readConfig({ fwgen: 1, form: { device: null } })).toEqual({ device: null });
  });

  it('rejects anything that is not a configuration file', () => {
    expect(readConfig(null)).toBeNull();
    expect(readConfig([])).toBeNull();
    expect(readConfig({ fwgen: 1 })).toBeNull();
    expect(readConfig({ fwgen: 1, form: [] })).toBeNull();
    expect(readConfig({ lanIp: '10.0.0.1' })).toBeNull();
    expect(parseConfigText('{not json')).toBeNull();
    expect(parseConfigText('{"fwgen":1,"form":{"lanIp":"10.0.0.1"}}')).toEqual({ lanIp: '10.0.0.1' });
  });

  it('caps the size of long text fields', () => {
    expect(cleanFormFields({ customScript: 'x'.repeat(200_000) })).toHaveProperty('customScript');
    expect(cleanFormFields({ customScript: 'x'.repeat(200_001) })).toEqual({});
    expect(cleanFormFields({ selected: Array.from({ length: 2001 }, (_, i) => `p${i}`) })).toEqual({});
  });
});

describe('configFileName', () => {
  it('names the file after the device and the date', () => {
    const now = new Date('2026-12-11T08:00:00Z');
    expect(configFileName({ device: { target: 'x86/64', id: 'generic', title: 'x' }, version: '25.12.2' }, now)).toBe(
      'fwgen-generic-2026-12-11.json',
    );
    expect(configFileName({ device: null, version: '' }, now)).toBe('fwgen-config-2026-12-11.json');
  });
});

describe('isSnapshotVersion', () => {
  it('tells snapshots from releases', () => {
    expect(isSnapshotVersion('SNAPSHOT')).toBe(true);
    expect(isSnapshotVersion('25.12-SNAPSHOT')).toBe(true);
    expect(isSnapshotVersion('24.10-snapshot')).toBe(true);
    expect(isSnapshotVersion('25.12.2')).toBe(false);
    expect(isSnapshotVersion('25.12.0-rc1')).toBe(false);
    expect(isSnapshotVersion('')).toBe(false);
  });
});
