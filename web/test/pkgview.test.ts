import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog';
import { buildGroups, pickedEntries, searchEntries } from '../src/pkgview';

const input = {
  catalog: CATALOG.filter((item) =>
    ['luci-app-upnp', 'luci-app-ddns', 'luci-app-ttyd', 'luci-app-rtp2httpd'].includes(item.name),
  ),
  proxies: [{ name: 'luci-app-passwall', label: 'PassWall' }],
  featured: [{ name: 'luci-app-store', title: { zh: 'iStore 应用商店', en: 'iStore app store' }, source: 'istore' }],
  themes: ['luci-theme-argon', 'luci-theme-bootstrap'],
  zh: true,
};

describe('buildGroups', () => {
  it('keeps the catalog order, then proxies, third-party packages and themes', () => {
    const groups = buildGroups(input);
    expect(groups.map((group) => group.id)).toEqual(['network', 'system', 'media', 'proxy', 'extra', 'themes']);
    expect(groups[0]?.entries.map((entry) => entry.name)).toEqual(['luci-app-upnp', 'luci-app-ddns']);
    expect(groups.at(-1)?.entries[0]).toEqual({ name: 'luci-theme-argon', title: 'argon', group: 'themes' });
  });

  it('leaves out empty groups and follows the interface language', () => {
    const groups = buildGroups({ ...input, proxies: [], featured: [], themes: [], zh: false });
    expect(groups.map((group) => group.id)).toEqual(['network', 'system', 'media']);
    expect(groups[1]?.entries[0]?.title).toBe('Web terminal');
  });
});

describe('searchEntries', () => {
  const groups = buildGroups(input);
  const names = (query: string): string[] => searchEntries(groups, query).map((entry) => entry.name);

  it('matches the shown name or the package name, in any case', () => {
    expect(names('终端')).toEqual(['luci-app-ttyd']);
    expect(names('TTYD')).toEqual(['luci-app-ttyd']);
    expect(names('passwall')).toEqual(['luci-app-passwall']);
    expect(names('argon')).toEqual(['luci-theme-argon']);
  });

  it('needs every word, across all groups', () => {
    expect(names('luci-app d')).toEqual(['luci-app-ddns', 'luci-app-ttyd', 'luci-app-rtp2httpd']);
    expect(names('iptv http')).toEqual(['luci-app-rtp2httpd']);
    expect(names('iptv 终端')).toEqual([]);
    expect(names('   ')).toEqual([]);
  });

  it('lists a package once when two groups offer it', () => {
    const twice = buildGroups({
      ...input,
      featured: [{ name: 'luci-app-ttyd', title: { zh: '终端', en: 'Terminal' }, source: 'x' }],
    });
    expect(searchEntries(twice, 'ttyd')).toHaveLength(1);
  });
});

describe('pickedEntries', () => {
  it('reads add-ons and themes from their own lists', () => {
    const groups = buildGroups(input);
    const picked = pickedEntries(
      groups,
      new Set(['luci-app-ttyd', 'luci-theme-argon', 'not-offered']),
      new Set(['luci-theme-bootstrap']),
    );
    expect(picked.map((entry) => entry.name)).toEqual(['luci-app-ttyd', 'luci-theme-bootstrap']);
  });
});
