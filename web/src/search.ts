// 机型搜索，纯函数。
import type { OverviewProfile, ProfileTitle } from './types';

export interface DeviceEntry {
  id: string;
  target: string;
  /** 主标题（第一个 title）。 */
  title: string;
  /** 其余别名。 */
  aliases: string[];
  /** 小写的检索文本。 */
  haystack: string;
  titleLower: string;
}

export function formatTitle(t: ProfileTitle): string {
  if (t.title) return t.title;
  return [t.vendor, t.model, t.variant].filter(Boolean).join(' ');
}

export function buildDeviceEntries(profiles: OverviewProfile[]): DeviceEntry[] {
  const entries: DeviceEntry[] = [];
  for (const p of profiles) {
    const titles = (p.titles ?? []).map(formatTitle).filter(Boolean);
    const title = titles[0] ?? p.id;
    entries.push({
      id: p.id,
      target: p.target,
      title,
      aliases: titles.slice(1),
      haystack: [...titles, p.id, p.target].join(' ').toLowerCase(),
      titleLower: title.toLowerCase(),
    });
  }
  entries.sort((a, b) => a.titleLower.localeCompare(b.titleLower) || a.target.localeCompare(b.target));
  return entries;
}

export function splitKeywords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** 所有关键词都要命中；排序：标题前缀命中 > 标题命中 > 仅别名/id/target 命中。 */
export function searchDevices(entries: DeviceEntry[], query: string, limit = 30): DeviceEntry[] {
  const keywords = splitKeywords(query);
  if (keywords.length === 0) return [];
  const scored: { entry: DeviceEntry; score: number }[] = [];
  for (const entry of entries) {
    if (!keywords.every((k) => entry.haystack.includes(k))) continue;
    let score = 2;
    if (keywords.every((k) => entry.titleLower.includes(k))) score = 1;
    if (entry.titleLower.startsWith(keywords[0]) || entry.id === keywords.join(' ')) score = 0;
    scored.push({ entry, score });
  }
  // entries 已按标题排好序，sort 是稳定的，同分保持字母序。
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, limit).map((s) => s.entry);
}

export function deviceKey(target: string, id: string): string {
  return `${target}:${id}`;
}
