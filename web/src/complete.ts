// 「自定义软件包」文本框的包名补全，全是纯函数。

/** 光标所在的词。 */
export interface TokenAt {
  /** 词在文本中的起止位置（含 `-` 前缀）。 */
  start: number;
  end: number;
  /** 去掉 `-` 前缀后的内容。 */
  word: string;
  /** 以 `-` 开头，表示去除这个包。 */
  remove: boolean;
}

const SEPARATOR = /[\s,，]/;

/** 找出光标所在的词；光标两侧都是分隔符时返回空词。 */
export function tokenAt(text: string, caret: number): TokenAt {
  const position = Math.max(0, Math.min(caret, text.length));
  let start = position;
  while (start > 0 && !SEPARATOR.test(text[start - 1])) start--;
  let end = position;
  while (end < text.length && !SEPARATOR.test(text[end])) end++;
  const raw = text.slice(start, end);
  const remove = raw.startsWith('-');
  return { start, end, word: remove ? raw.slice(1) : raw, remove };
}

/** 为补全准备好的包名表：按小写后的字典序排列，`lower` 与 `names` 一一对应。 */
export interface NameTable {
  names: string[];
  lower: string[];
}

/** 排序只在包索引变化时做一次，之后每次按键都只是查表。 */
export function buildNameTable(names: Iterable<string>): NameTable {
  const pairs = [...names].map((name) => [name.toLowerCase(), name] as const);
  pairs.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  return { lower: pairs.map((p) => p[0]), names: pairs.map((p) => p[1]) };
}

/** `sorted` 中第一个不小于 `value` 的位置。 */
function lowerBound(sorted: readonly string[], value: string): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * 找候选包名：前缀匹配在前，其次是包含匹配，各自保持字典序，不区分大小写。
 * 前缀部分用二分定位，包含部分顺序扫描、凑够就停。
 * 和输入完全相同的那一项不算候选（没什么可补的）。
 */
export function suggestPackages(table: NameTable, query: string, limit = 8): string[] {
  const q = query.toLowerCase();
  if (!q || limit <= 0) return [];
  const { lower, names } = table;
  const result: string[] = [];
  for (let i = lowerBound(lower, q); i < lower.length && result.length < limit; i++) {
    if (!lower[i].startsWith(q)) break;
    if (lower[i] !== q) result.push(names[i]);
  }
  for (let i = 0; i < lower.length && result.length < limit; i++) {
    if (lower[i].indexOf(q) > 0) result.push(names[i]);
  }
  return result;
}

/** 用选中的包名替换光标所在的词，保留 `-` 前缀，并在后面补一个空格。 */
export function applyCompletion(text: string, token: TokenAt, name: string): { text: string; caret: number } {
  const head = text.slice(0, token.start) + (token.remove ? '-' : '') + name;
  const tail = text.slice(token.end);
  const spacer = tail === '' || !SEPARATOR.test(tail[0]) ? ' ' : '';
  // 后面本来就有分隔符时，光标跳到分隔符之后。
  return { text: head + spacer + tail, caret: head.length + 1 };
}
