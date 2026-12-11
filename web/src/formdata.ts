// 表单的形状、默认值，以及把外来数据（localStorage、导入的文件、分享链接）清洗成表单字段。纯函数。
import { PACKAGE_NAME_RE } from './packages';
import type { BackendKind } from './types';

export interface SelectedDevice {
  target: string;
  id: string;
  title: string;
}

export interface FormState {
  backend: BackendKind;
  version: string;
  device: SelectedDevice | null;
  removedDefaults: string[];
  /** 勾选的常用插件和代理插件。 */
  selected: string[];
  /** 勾选的主题包（luci-theme-*）。 */
  themes: string[];
  /** 默认主题的包名；空串表示不指定。 */
  defaultTheme: string;
  customPackages: string;
  addZhI18n: boolean;
  lanIp: string;
  netmask: string;
  password: string;
  hostname: string;
  bypass: boolean;
  gateway: string;
  dns: string;
  keepDhcp: boolean;
  pppoeUser: string;
  pppoePassword: string;
  wifiSsid: string;
  wifiKey: string;
  disableIpv6: boolean;
  https: boolean;
  /** 数字输入框清空时是空串。 */
  rootfsSize: number | '';
  imgFilesystems: string[];
  imgBoot: string[];
  imgFormats: string[];
  imgTargz: boolean;
  customScript: string;
}

export const DEFAULT_NETMASK = '255.255.255.0';

/** 不写入 localStorage、不进导出文件和分享链接的字段。 */
export const SECRET_FIELDS = ['password', 'pppoePassword', 'wifiKey'] as const;

export function baseForm(addZhI18n: boolean): FormState {
  return {
    backend: 'self',
    version: '',
    device: null,
    removedDefaults: [],
    selected: [],
    themes: [],
    defaultTheme: '',
    customPackages: '',
    addZhI18n,
    lanIp: '',
    netmask: DEFAULT_NETMASK,
    password: '',
    hostname: '',
    bypass: false,
    gateway: '',
    dns: '',
    keepDhcp: false,
    pppoeUser: '',
    pppoePassword: '',
    wifiSsid: '',
    wifiKey: '',
    disableIpv6: false,
    https: false,
    rootfsSize: '',
    imgFilesystems: ['squashfs'],
    imgBoot: ['efi', 'bios'],
    imgFormats: [],
    imgTargz: false,
    customScript: '',
  };
}

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.-]{0,31}$/;
const TARGET_RE = /^[a-z0-9_]+\/[a-z0-9_]+$/;
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._,+-]{0,127}$/;

/** 取值固定的列表字段。 */
const CHOICES: Partial<Record<keyof FormState, readonly string[]>> = {
  imgFilesystems: ['squashfs', 'ext4'],
  imgBoot: ['efi', 'bios'],
  imgFormats: ['qcow2', 'vdi', 'vmdk', 'vhdx', 'iso'],
};

/** 文本字段的长度上限；没列出的短文本一律 256。 */
const TEXT_LIMITS: Partial<Record<keyof FormState, number>> = {
  customPackages: 20_000,
  customScript: 200_000,
};
const DEFAULT_TEXT_LIMIT = 256;
const MAX_LIST = 2000;

function cleanList(key: keyof FormState, value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LIST) return undefined;
  const choices = CHOICES[key];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    if (choices ? !choices.includes(entry) : !PACKAGE_NAME_RE.test(entry) || entry.startsWith('-')) continue;
    seen.add(entry);
  }
  return [...seen];
}

function cleanDevice(value: unknown): SelectedDevice | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const d = value as Partial<SelectedDevice>;
  if (typeof d.target !== 'string' || typeof d.id !== 'string') return undefined;
  if (!TARGET_RE.test(d.target) || !PROFILE_RE.test(d.id)) return undefined;
  const title = typeof d.title === 'string' && d.title.trim() ? d.title.trim().slice(0, 200) : d.id;
  return { target: d.target, id: d.id, title };
}

/**
 * 从外来数据里取出能用的表单字段：只认识表单里有的键，类型或取值不对的丢弃，
 * 密码类字段一律不取。返回的对象只包含通过检查的键。
 */
export function cleanFormFields(source: unknown): Partial<FormState> {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return {};
  const input = source as Record<string, unknown>;
  const template = baseForm(false) as unknown as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(template) as (keyof FormState)[]) {
    if ((SECRET_FIELDS as readonly string[]).includes(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = input[key];
    const fallback = template[key];
    if (key === 'device') {
      const device = cleanDevice(value);
      if (device !== undefined) output[key] = device;
    } else if (key === 'backend') {
      if (value === 'self' || value === 'asu' || value === 'github') output[key] = value;
    } else if (key === 'version') {
      if (typeof value === 'string' && (value === '' || VERSION_RE.test(value))) output[key] = value;
    } else if (key === 'rootfsSize') {
      if (value === '' || (typeof value === 'number' && Number.isFinite(value))) output[key] = value;
    } else if (Array.isArray(fallback)) {
      const list = cleanList(key, value);
      if (list) output[key] = list;
    } else if (typeof fallback === 'string') {
      if (typeof value === 'string' && value.length <= (TEXT_LIMITS[key] ?? DEFAULT_TEXT_LIMIT)) output[key] = value;
    } else if (typeof fallback === 'boolean') {
      if (typeof value === 'boolean') output[key] = value;
    }
  }
  if (typeof output.defaultTheme === 'string' && output.defaultTheme && !PACKAGE_NAME_RE.test(output.defaultTheme)) {
    delete output.defaultTheme;
  }
  return output as Partial<FormState>;
}
