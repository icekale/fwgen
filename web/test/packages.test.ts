import { describe, expect, it } from 'vitest';
import {
  composePackages,
  parsePackageText,
  unknownPackages,
  zhI18nPackage,
  type ComposeInput,
} from '../src/packages';

describe('parsePackageText', () => {
  it('splits on spaces, new lines and commas and removes duplicates', () => {
    expect(parsePackageText('luci-app-ttyd  vim\n-kmod-e1000,vim\tlibstdcpp6').names).toEqual([
      'luci-app-ttyd',
      'vim',
      '-kmod-e1000',
      'libstdcpp6',
    ]);
  });

  it('returns nothing for blank input', () => {
    expect(parsePackageText('  \n ')).toEqual({ names: [], invalid: [] });
  });

  it('accepts dots, plus signs and underscores', () => {
    const { names, invalid } = parsePackageText('libstdc++ kmod-nf_nat python3.11 6in4');
    expect(invalid).toEqual([]);
    expect(names).toHaveLength(4);
  });

  it('flags names that could be used for injection', () => {
    const { names, invalid } = parsePackageText('ok-pkg $(reboot) a;b --force FOO=bar "q" -');
    expect(names).toEqual(['ok-pkg']);
    expect(invalid).toEqual(['$(reboot)', 'a;b', '--force', 'FOO=bar', '"q"', '-']);
  });
});

describe('unknownPackages', () => {
  const index = { vim: '1', 'luci-app-ttyd': '2' };

  it('reports additions missing from the index and ignores removals', () => {
    expect(unknownPackages(['vim', 'nope', '-also-nope'], index)).toEqual(['nope']);
  });

  it('reports nothing when the index is not loaded', () => {
    expect(unknownPackages(['nope'], null)).toEqual([]);
  });
});

describe('zhI18nPackage', () => {
  it('maps luci apps to their translation package', () => {
    expect(zhI18nPackage('luci-app-ttyd')).toBe('luci-i18n-ttyd-zh-cn');
    expect(zhI18nPackage('luci-proto-wireguard')).toBeNull();
    expect(zhI18nPackage('vim')).toBeNull();
  });
});

describe('composePackages', () => {
  const index = {
    'luci-app-ttyd': '1',
    'luci-i18n-ttyd-zh-cn': '1',
    'luci-app-upnp': '1',
    'luci-theme-argon': '1',
    'luci-ssl': '1',
    vim: '1',
  };
  const base: ComposeInput = {
    defaultPackages: ['base-files', 'kmod-e1000', 'dnsmasq-full'],
    removedDefaults: [],
    selected: [],
    custom: [],
    extra: [],
    index,
    addZhI18n: false,
  };

  it('returns an empty list when nothing is chosen', () => {
    expect(composePackages(base)).toEqual([]);
  });

  it('prefixes removed default packages with a minus', () => {
    expect(composePackages({ ...base, removedDefaults: ['kmod-e1000'] })).toEqual(['-kmod-e1000']);
  });

  it('ignores removed packages that are not defaults of this device', () => {
    expect(composePackages({ ...base, removedDefaults: ['kmod-other'] })).toEqual([]);
  });

  it('drops selected packages that are missing from the index', () => {
    expect(composePackages({ ...base, selected: ['luci-app-ttyd', 'luci-app-missing'] })).toEqual([
      'luci-app-ttyd',
    ]);
  });

  it('keeps custom packages even when unknown', () => {
    expect(composePackages({ ...base, custom: ['mystery', '-dnsmasq-full'] })).toEqual([
      'mystery',
      '-dnsmasq-full',
    ]);
  });

  it('adds Chinese translations only when they exist', () => {
    expect(
      composePackages({ ...base, selected: ['luci-app-ttyd', 'luci-app-upnp'], addZhI18n: true }),
    ).toEqual(['luci-app-ttyd', 'luci-app-upnp', 'luci-i18n-ttyd-zh-cn']);
  });

  it('adds translations for custom luci apps too', () => {
    expect(composePackages({ ...base, custom: ['luci-app-ttyd'], addZhI18n: true })).toEqual([
      'luci-app-ttyd',
      'luci-i18n-ttyd-zh-cn',
    ]);
  });

  it('lets an addition win over a removal of the same package', () => {
    expect(
      composePackages({ ...base, removedDefaults: ['kmod-e1000'], custom: ['kmod-e1000', '-vim'] }),
    ).toEqual(['kmod-e1000', '-vim']);
  });

  it('deduplicates and includes extra packages', () => {
    expect(
      composePackages({
        ...base,
        selected: ['luci-app-ttyd', 'luci-theme-argon'],
        custom: ['luci-app-ttyd'],
        extra: ['luci-ssl'],
      }),
    ).toEqual(['luci-app-ttyd', 'luci-theme-argon', 'luci-ssl']);
  });

  it('does not filter selections before the index has loaded', () => {
    expect(
      composePackages({ ...base, index: null, selected: ['luci-app-anything'], addZhI18n: true }),
    ).toEqual(['luci-app-anything']);
  });
});
