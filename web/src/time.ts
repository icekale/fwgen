// 服务器时间的解析与显示。
import type { Locale } from './i18n';

/**
 * 解析服务器返回的时间。官方 ASU 给的是不带时区的 UTC 时间（如 `2026-12-11T07:00:00.123456`），
 * 直接交给 Date 会被当成本地时间，所以没有时区标记时按 UTC 处理。
 * 无法解析时返回 NaN。
 */
export function parseServerTime(value: string | undefined | null): number {
  if (!value) return NaN;
  const text = value.trim();
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return Date.parse(naive ? `${text.replace(' ', 'T')}Z` : text);
}

/** 按界面语言显示本地时间；解析不了就原样返回。 */
export function formatServerTime(value: string | undefined | null, locale: Locale): string {
  if (!value) return '';
  const time = parseServerTime(value);
  if (!Number.isFinite(time)) return value;
  return new Date(time).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-GB', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}
