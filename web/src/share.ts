// 配置的导出、导入和分享链接。纯函数：不碰表单单例、localStorage 和地址栏。
import { SECRET_FIELDS, baseForm, cleanFormFields, type FormState } from './formdata';

/** 导出文件的结构。 */
export interface ConfigFile {
  fwgen: 1;
  form: Partial<FormState>;
}

/** 超过这个长度的分享链接在聊天软件里容易被截断，改用导出文件。 */
export const MAX_LINK_LENGTH = 4000;
const MAX_ENCODED_LENGTH = 400_000;

/** 不随配置走的字段：密码，以及属于本机偏好的后端选择。 */
const LOCAL_ONLY: readonly string[] = [...SECRET_FIELDS, 'backend'];

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i]);
  if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

export interface ExportOptions {
  /** 是否带上自定义首次启动脚本。 */
  script: boolean;
  /** 只保留和默认值不同的字段，让分享链接尽量短。 */
  compact: boolean;
}

/** 取出可以导出的表单内容。密码类字段永远不在其中。 */
export function exportConfig(form: FormState, options: ExportOptions): ConfigFile {
  const defaults = baseForm(false) as unknown as Record<string, unknown>;
  const source = form as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(defaults)) {
    if (LOCAL_ONLY.includes(key)) continue;
    if (key === 'customScript' && !options.script) continue;
    const value = source[key];
    // 「自动补中文语言包」的默认值随界面语言变，所以总是写明。
    if (options.compact && key !== 'addZhI18n' && sameValue(value, defaults[key])) continue;
    out[key] = Array.isArray(value) ? [...value] : value && typeof value === 'object' ? { ...value } : value;
  }
  return { fwgen: 1, form: out as Partial<FormState> };
}

/** 清洗外来的配置内容。结构不对时返回 null；认不出的键和密码类字段会被丢掉。 */
export function readConfig(raw: unknown): Partial<FormState> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const file = raw as { fwgen?: unknown; form?: unknown };
  if (file.fwgen !== 1 || typeof file.form !== 'object' || file.form === null || Array.isArray(file.form)) {
    return null;
  }
  const fields = cleanFormFields(file.form);
  delete fields.backend;
  return fields;
}

/** 解析导入的文件内容。 */
export function parseConfigText(text: string): Partial<FormState> | null {
  try {
    return readConfig(JSON.parse(text));
  } catch {
    return null;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 把配置编码成可以放进地址栏的字符串。 */
export function encodeShare(config: ConfigFile): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(config)));
}

/** 解码分享链接里的配置；任何一步不对都返回 null。 */
export function decodeShare(encoded: string): Partial<FormState> | null {
  if (!encoded || encoded.length > MAX_ENCODED_LENGTH || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(encoded));
    return readConfig(JSON.parse(text));
  } catch {
    return null;
  }
}

const SHARE_HASH_RE = /^#\/c\/([A-Za-z0-9_-]*)$/;

/** 地址栏 hash 是分享链接时返回其中的编码内容，否则返回 null。 */
export function parseShareHash(hash: string): string | null {
  const m = SHARE_HASH_RE.exec(hash);
  return m ? m[1] : null;
}

export function shareHash(config: ConfigFile): string {
  return `#/c/${encodeShare(config)}`;
}

/** 导出文件的建议文件名。 */
export function configFileName(form: Pick<FormState, 'device' | 'version'>, now = new Date()): string {
  const device = (form.device?.id ?? 'config').replace(/[^A-Za-z0-9._-]+/g, '_');
  const date = now.toISOString().slice(0, 10);
  return `fwgen-${device}-${date}.json`;
}
