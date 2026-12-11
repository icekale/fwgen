import { describe, expect, it } from 'vitest';
import { buildDeviceEntries, formatTitle, searchDevices } from '../src/search';
import type { OverviewProfile } from '../src/types';

const profiles: OverviewProfile[] = [
  { id: 'generic', target: 'x86/64', titles: [{ title: 'Generic x86/64' }] },
  { id: 'generic', target: 'armsr/armv8', titles: [{ title: 'Generic EFI Boot' }] },
  {
    id: 'asus_rt-ac59u',
    target: 'ath79/generic',
    titles: [
      { vendor: 'ASUS', model: 'RT-AC59U' },
      { vendor: 'ASUS', model: 'RT-AC1200GE' },
    ],
  },
  {
    id: 'asus_rt-ac57u-v2',
    target: 'ramips/mt7621',
    titles: [{ vendor: 'ASUS', model: 'RT-AC57U', variant: 'v2' }],
  },
  {
    id: 'xiaomi_redmi-router-ax6000',
    target: 'mediatek/filogic',
    titles: [{ vendor: 'Xiaomi', model: 'Redmi Router AX6000' }],
  },
  {
    id: 'friendlyarm_nanopi-r4s',
    target: 'rockchip/armv8',
    titles: [{ vendor: 'FriendlyARM', model: 'NanoPi R4S' }],
  },
];

const entries = buildDeviceEntries(profiles);
const ids = (query: string, limit?: number) =>
  searchDevices(entries, query, limit).map((e) => `${e.id}@${e.target}`);

describe('formatTitle', () => {
  it('joins vendor, model and variant', () => {
    expect(formatTitle({ vendor: 'ASUS', model: 'RT-AC57U', variant: 'v2' })).toBe('ASUS RT-AC57U v2');
    expect(formatTitle({ vendor: 'ASUS', model: 'RT-AC59U' })).toBe('ASUS RT-AC59U');
  });

  it('prefers an explicit title', () => {
    expect(formatTitle({ title: 'Generic x86/64' })).toBe('Generic x86/64');
  });
});

describe('buildDeviceEntries', () => {
  it('uses the first title as the main title and keeps the rest as aliases', () => {
    const entry = entries.find((e) => e.id === 'asus_rt-ac59u');
    expect(entry?.title).toBe('ASUS RT-AC59U');
    expect(entry?.aliases).toEqual(['ASUS RT-AC1200GE']);
  });

  it('falls back to the profile id when there is no title', () => {
    const [entry] = buildDeviceEntries([{ id: 'mystery', target: 'a/b', titles: [] }]);
    expect(entry.title).toBe('mystery');
  });
});

describe('searchDevices', () => {
  it('returns nothing for an empty query', () => {
    expect(ids('')).toEqual([]);
    expect(ids('   ')).toEqual([]);
  });

  it('is case-insensitive', () => {
    expect(ids('NANOPI')).toEqual(['friendlyarm_nanopi-r4s@rockchip/armv8']);
  });

  it('requires every keyword to match', () => {
    expect(ids('asus v2')).toEqual(['asus_rt-ac57u-v2@ramips/mt7621']);
    expect(ids('asus nanopi')).toEqual([]);
  });

  it('matches aliases, ids and targets', () => {
    expect(ids('ac1200ge')).toEqual(['asus_rt-ac59u@ath79/generic']);
    expect(ids('filogic')).toEqual(['xiaomi_redmi-router-ax6000@mediatek/filogic']);
    expect(ids('redmi-router')).toEqual(['xiaomi_redmi-router-ax6000@mediatek/filogic']);
  });

  it('distinguishes profiles that share an id across targets', () => {
    // 'ath79/generic' 的 target 也命中，但排在标题命中的两项之后。
    expect(ids('generic')).toEqual([
      'generic@armsr/armv8',
      'generic@x86/64',
      'asus_rt-ac59u@ath79/generic',
    ]);
    expect(ids('generic efi')).toEqual(['generic@armsr/armv8']);
    expect(ids('x86')).toEqual(['generic@x86/64']);
  });

  it('ranks title prefix matches before other matches', () => {
    const extra = buildDeviceEntries([
      ...profiles,
      { id: 'zzz', target: 'a/b', titles: [{ vendor: 'Zyxel', model: 'Like ASUS' }] },
    ]);
    const result = searchDevices(extra, 'asus').map((e) => e.id);
    expect(result).toEqual(['asus_rt-ac57u-v2', 'asus_rt-ac59u', 'zzz']);
  });

  it('honours the result limit', () => {
    expect(ids('a', 2)).toHaveLength(2);
  });
});
