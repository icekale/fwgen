// 「软件包」分区里可勾选的插件：按分类分组，以及在所有分类里搜索。纯函数。
import { CATEGORY_ORDER, themeName, type CatalogCategory, type CatalogItem } from './catalog';
import type { FeaturedPackage } from './types';

export type PkgGroupId = CatalogCategory | 'proxy' | 'extra' | 'themes';

export interface PkgEntry {
  /** 包名。 */
  name: string;
  /** 界面上显示的名字。 */
  title: string;
  group: PkgGroupId;
}

export interface PkgGroup {
  id: PkgGroupId;
  entries: PkgEntry[];
}

export interface GroupInput {
  catalog: CatalogItem[];
  proxies: { name: string; label: string }[];
  featured: FeaturedPackage[];
  themes: string[];
  zh: boolean;
}

/** 把当前机型可用的插件排成分组；没有内容的分组不出现。 */
export function buildGroups(input: GroupInput): PkgGroup[] {
  const groups: PkgGroup[] = [];
  for (const category of CATEGORY_ORDER) {
    const entries = input.catalog
      .filter((item) => item.category === category)
      .map((item) => ({ name: item.name, title: input.zh ? item.zh : item.en, group: category }));
    if (entries.length) groups.push({ id: category, entries });
  }
  const rest: [PkgGroupId, PkgEntry[]][] = [
    ['proxy', input.proxies.map((item) => ({ name: item.name, title: item.label, group: 'proxy' }))],
    [
      'extra',
      input.featured.map((item) => ({
        name: item.name,
        title: input.zh ? item.title.zh : item.title.en,
        group: 'extra',
      })),
    ],
    ['themes', input.themes.map((name) => ({ name, title: themeName(name), group: 'themes' }))],
  ];
  for (const [id, entries] of rest) {
    if (entries.length) groups.push({ id, entries });
  }
  return groups;
}

/**
 * 在所有分组里搜索：空格分开的每个词都要出现在显示名或包名里，不分大小写。
 * 同一个包出现在多个分组时只留第一个。
 */
export function searchEntries(groups: PkgGroup[], query: string): PkgEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const seen = new Set<string>();
  const found: PkgEntry[] = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      if (seen.has(entry.name)) continue;
      const text = `${entry.title}\n${entry.name}`.toLowerCase();
      if (terms.every((term) => text.includes(term))) {
        seen.add(entry.name);
        found.push(entry);
      }
    }
  }
  return found;
}

/** 已勾选的条目，按分组顺序，同名只留一个。 */
export function pickedEntries(groups: PkgGroup[], selected: Set<string>, themes: Set<string>): PkgEntry[] {
  const seen = new Set<string>();
  const picked: PkgEntry[] = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      const on = entry.group === 'themes' ? themes.has(entry.name) : selected.has(entry.name);
      if (!on || seen.has(entry.name)) continue;
      seen.add(entry.name);
      picked.push(entry);
    }
  }
  return picked;
}
