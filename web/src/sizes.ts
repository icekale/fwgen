// 软件包体积估算：根据包索引里的文件大小和依赖关系，算出勾选一个包要多装多少，以及整个固件大概多大。纯函数。
//
// 估的是软件包文件（gzip 压缩）的大小之和。固件里的 squashfs 用 xz，压得更狠：
// 对照实际构建，大的二进制（mihomo、docker）进固件后约为包文件的 80%～93%。
// 所以差值乘一个系数；系数取偏大的一边，宁可高估，免得小闪存的机型以为放得下。
// 绝对体积以官方同型号固件的大小为基准往上加。

/** 包文件大小折算成在固件里所占大小的系数。 */
export const FIRMWARE_RATIO = 0.9;

/** 服务器 `/sizes` 接口返回的内容。 */
export interface SizeIndex {
  /** 包名 → [文件字节数, 依赖（空格分隔，不含 libc）]。 */
  packages: Record<string, [number, string]>;
  /** 虚拟包名 → 能提供它的包（空格分隔）。 */
  provides: Record<string, string>;
}

/** 把 `/sizes` 的响应检查一遍，形状不对就当没有。 */
export function cleanSizeIndex(value: unknown): SizeIndex | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { packages?: unknown; provides?: unknown };
  if (typeof v.packages !== 'object' || v.packages === null) return null;
  if (typeof v.provides !== 'object' || v.provides === null) return null;
  return { packages: v.packages as SizeIndex['packages'], provides: v.provides as SizeIndex['provides'] };
}

function words(text: string | undefined): string[] {
  return text ? text.split(' ').filter(Boolean) : [];
}

/**
 * 从 `roots` 出发，把依赖一层层展开，得到会装进固件的全部包。
 * 依赖的是虚拟包名时：已经要装的提供者优先，其次是同名的真包，再次是第一个提供者。
 * 索引里找不到的名字（比如额外软件源里查不到的）直接跳过。
 */
export function closure(roots: Iterable<string>, index: SizeIndex, already: ReadonlySet<string> = new Set()): Set<string> {
  const found = new Set<string>();
  const has = (name: string) => found.has(name) || already.has(name);
  const queue: string[] = [];
  const resolve = (name: string): string | undefined => {
    if (name in index.packages && has(name)) return name;
    const providers = words(index.provides[name]);
    const installed = providers.find(has);
    if (installed) return installed;
    if (name in index.packages) return name;
    return providers.find((p) => p in index.packages);
  };
  const visit = (name: string) => {
    const pkg = resolve(name);
    if (pkg === undefined || has(pkg)) return;
    found.add(pkg);
    queue.push(pkg);
  };
  for (const name of roots) visit(name);
  while (queue.length) {
    const name = queue.pop()!;
    for (const dep of words(index.packages[name]?.[1])) visit(dep);
  }
  return found;
}

export function totalBytes(names: Iterable<string>, index: SizeIndex): number {
  let sum = 0;
  for (const name of names) sum += index.packages[name]?.[0] ?? 0;
  return sum;
}

/** 在 `base` 已经装好的前提下，再装 `name` 大约让固件多出多少字节（连同它带进来的依赖）。 */
export function addedBytes(name: string, base: ReadonlySet<string>, index: SizeIndex): number {
  return Math.round(totalBytes(closure([name], index, base), index) * FIRMWARE_RATIO);
}

export interface SizeEstimate {
  /** 出厂软件包（依赖展开后）的大小。 */
  defaultBytes: number;
  /** 按当前选择会装的软件包的大小。 */
  selectedBytes: number;
  /** 两者之差；去掉了出厂包时可能是负数。 */
  deltaBytes: number;
  /** 官方同型号固件的大小，没有这个数据时为 undefined。 */
  officialBytes?: number;
  /** 估计的固件大小：官方固件 + 差值。 */
  estimatedBytes?: number;
}

/**
 * 估算整个固件。`request` 是请求里的 `packages`（`-name` 表示去掉出厂包），
 * `defaults` 是出厂包，`official` 是官方同型号固件的大小。
 */
export function estimateFirmware(
  defaults: string[],
  request: string[],
  index: SizeIndex,
  official?: number,
): SizeEstimate {
  const removed = new Set(request.filter((n) => n.startsWith('-')).map((n) => n.slice(1)));
  const added = request.filter((n) => !n.startsWith('-'));
  const defaultBytes = totalBytes(closure(defaults, index), index);
  const kept = defaults.filter((n) => !removed.has(n));
  const selectedBytes = totalBytes(closure([...kept, ...added], index), index);
  const deltaBytes = Math.round((selectedBytes - defaultBytes) * FIRMWARE_RATIO);
  const estimate: SizeEstimate = { defaultBytes, selectedBytes, deltaBytes };
  if (official !== undefined && official > 0) {
    estimate.officialBytes = official;
    estimate.estimatedBytes = Math.max(0, official + deltaBytes);
  }
  return estimate;
}

/** 用来当基准的官方固件：有 sysupgrade 用 sysupgrade，其次整盘镜像（x86 的 squashfs combined-efi）。 */
export function officialImageSize(images: { name: string; type: string; filesystem?: string; size?: number }[] | undefined): number | undefined {
  if (!images) return undefined;
  const sized = images.filter((i) => typeof i.size === 'number' && i.size > 0);
  const pick =
    sized.find((i) => i.type === 'sysupgrade') ??
    sized.find((i) => i.type === 'combined-efi' && i.filesystem === 'squashfs' && i.name.endsWith('.img.gz')) ??
    sized.find((i) => i.type === 'combined' && i.filesystem === 'squashfs' && i.name.endsWith('.img.gz'));
  return pick?.size;
}

/** 体积标签显示用：不到 0.1 MB 的按 KB。 */
export function formatMb(bytes: number): string {
  const abs = Math.abs(bytes);
  if (abs < 100 * 1024) return `${Math.max(1, Math.round(abs / 1024))} KB`;
  const mb = abs / (1024 * 1024);
  return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}
