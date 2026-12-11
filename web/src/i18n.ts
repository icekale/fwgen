// 极简 i18n：两份扁平的文案表 + `{name}` 占位符替换。
import { ref } from 'vue';
import zh from './locales/zh';
import en from './locales/en';

export type MessageKey = keyof typeof zh;
export type Locale = 'zh' | 'en';

export const LOCALES: { value: Locale; label: string }[] = [
  { value: 'zh', label: '简体中文' },
  { value: 'en', label: 'English' },
];

const STORAGE_KEY = 'fwgen.locale';
const messages: Record<Locale, Record<MessageKey, string>> = { zh, en };

function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    // localStorage 不可用时用默认语言。
  }
  return 'zh';
}

export const locale = ref<Locale>(initialLocale());

export function setLocale(value: Locale): void {
  locale.value = value;
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // 忽略：只是记不住选择。
  }
  document.documentElement.lang = value === 'zh' ? 'zh-Hans' : 'en';
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const template = messages[locale.value][key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}
