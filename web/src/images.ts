// 镜像类型说明、排序与大小格式化。
import type { ImageInfo } from './types';
import type { MessageKey } from './i18n';

const TYPE_HINTS: [RegExp, MessageKey][] = [
  [/efi\.iso$/, 'img.isoEfi'],
  [/\.iso$/, 'img.iso'],
  [/^combined-efi/, 'img.combinedEfi'],
  [/^combined/, 'img.combined'],
  [/sysupgrade/, 'img.sysupgrade'],
  [/factory/, 'img.factory'],
  [/initramfs|recovery/, 'img.initramfs'],
  [/sdcard/, 'img.sdcard'],
  [/^rootfs/, 'img.rootfs'],
  [/^kernel/, 'img.kernel'],
  [/uboot|u-boot|bl2|fip|preloader|bootloader/, 'img.bootloader'],
];

const FORMAT_HINTS: [RegExp, MessageKey][] = [
  [/\.vmdk$/, 'img.fmtVmdk'],
  [/\.qcow2$/, 'img.fmtQcow2'],
  [/\.vhdx$/, 'img.fmtVhdx'],
  [/\.vdi$/, 'img.fmtVdi'],
];

/** 返回该镜像的用途说明（i18n key），按「类型」「文件格式」各至多一条。 */
export function imageHints(image: ImageInfo): MessageKey[] {
  const hints: MessageKey[] = [];
  const type = image.type ?? '';
  const byType = TYPE_HINTS.find(([re]) => re.test(type));
  if (byType) hints.push(byType[1]);
  const byFormat = FORMAT_HINTS.find(([re]) => re.test(image.name));
  if (byFormat) hints.push(byFormat[1]);
  return hints;
}

export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

const VM_FORMAT = /\.(vmdk|qcow2|vhdx|vdi|iso)$/;

function rank(image: ImageInfo): number {
  const type = image.type ?? '';
  const vm = VM_FORMAT.test(image.name) ? 10 : 0;
  if (/^combined-efi/.test(type)) return vm;
  if (/^combined/.test(type)) return 1 + vm;
  if (/sysupgrade/.test(type)) return 2 + vm;
  if (/factory/.test(type)) return 3 + vm;
  if (/sdcard/.test(type)) return 4 + vm;
  return 8 + vm;
}

/** 常用镜像排前面：整盘镜像、sysupgrade、factory，虚拟机格式和其余靠后。 */
export function sortImages(images: ImageInfo[]): ImageInfo[] {
  return [...images].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
