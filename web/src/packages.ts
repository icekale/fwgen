// 软件包名的解析、校验和最终清单的拼装，全是纯函数。

export const PACKAGE_NAME_RE = /^-?[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export type PackageIndex = Record<string, string>;

export interface ParsedPackages {
  /** 去重后的合法包名，保持输入顺序，可能带 `-` 前缀。 */
  names: string[];
  /** 不符合包名规则的词。 */
  invalid: string[];
}

/** 把文本框内容（空格、换行或逗号分隔）拆成包名。 */
export function parsePackageText(text: string): ParsedPackages {
  const names: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of text.split(/[\s,，]+/)) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    if (PACKAGE_NAME_RE.test(token)) names.push(token);
    else invalid.push(token);
  }
  return { names, invalid };
}

/** 要追加但索引里找不到的包。去除项（`-` 前缀）不算。 */
export function unknownPackages(names: string[], index: PackageIndex | null): string[] {
  if (!index) return [];
  return names.filter((name) => !name.startsWith('-') && !(name in index));
}

/** `luci-app-foo` 对应的中文语言包名；其他包返回 null。 */
export function zhI18nPackage(name: string): string | null {
  const m = /^luci-app-(.+)$/.exec(name);
  return m ? `luci-i18n-${m[1]}-zh-cn` : null;
}

export interface ComposeInput {
  /** 该机型的出厂包（default_packages + device_packages）。 */
  defaultPackages: string[];
  /** 用户点掉的出厂包。 */
  removedDefaults: string[];
  /** 勾选的插件和主题。 */
  selected: string[];
  /** 文本框里解析出的包名（可能带 `-`）。 */
  custom: string[];
  /** 由系统选项带来的包，例如 luci-ssl。 */
  extra: string[];
  /** 当前机型的包索引；为 null 时不做存在性过滤。 */
  index: PackageIndex | null;
  /** 是否为 luci-app-* 自动补中文语言包。 */
  addZhI18n: boolean;
}

/**
 * 拼出请求里的 `packages`。
 * - 勾选项只保留索引里存在的；文本框里的原样保留（由服务器报错）。
 * - 同一个包既被去除又被追加时，以追加为准。
 */
export function composePackages(input: ComposeInput): string[] {
  const { index } = input;
  const exists = (name: string) => !index || name in index;

  const adds: string[] = [];
  const removes: string[] = [];
  const addSet = new Set<string>();
  const removeSet = new Set<string>();
  const add = (name: string) => {
    if (!addSet.has(name)) {
      addSet.add(name);
      adds.push(name);
    }
  };
  const remove = (name: string) => {
    if (!removeSet.has(name)) {
      removeSet.add(name);
      removes.push(name);
    }
  };

  const defaults = new Set(input.defaultPackages);
  for (const name of input.removedDefaults) {
    if (defaults.has(name)) remove(name);
  }
  for (const name of input.selected) {
    if (exists(name)) add(name);
  }
  for (const name of input.extra) {
    if (exists(name)) add(name);
  }
  for (const name of input.custom) {
    if (name.startsWith('-')) remove(name.slice(1));
    else add(name);
  }

  if (input.addZhI18n && index) {
    for (const name of [...adds]) {
      const i18n = zhI18nPackage(name);
      if (i18n && i18n in index) add(i18n);
    }
  }

  return [...adds, ...removes.filter((name) => !addSet.has(name)).map((name) => `-${name}`)];
}
