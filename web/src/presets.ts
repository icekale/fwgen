// 常用配置预设：一键填好插件和几项系统选项。纯函数。
import type { FormState } from './formdata';
import type { PackageIndex } from './packages';

export type PresetId = 'main' | 'bypass' | 'docker';

export interface Preset {
  id: PresetId;
  /** 想装的插件；当前机型的软件源里没有的会被略过。 */
  packages: string[];
  bypass: boolean;
  /** 根分区大小（MB），只在能改根分区的机型上用。 */
  rootfsMb?: number;
}

export const PRESETS: Preset[] = [
  {
    id: 'main',
    packages: ['luci-app-upnp', 'luci-app-ddns', 'luci-app-ttyd', 'luci-app-nlbwmon', 'luci-app-wol'],
    bypass: false,
  },
  {
    id: 'bypass',
    packages: ['luci-app-ttyd', 'luci-app-nlbwmon'],
    bypass: true,
  },
  {
    id: 'docker',
    packages: ['luci-app-dockerman', 'luci-app-diskman', 'luci-app-samba4', 'luci-app-ttyd', 'luci-app-filemanager'],
    bypass: false,
    rootfsMb: 1024,
  },
];

export interface PresetContext {
  index: PackageIndex | null;
  /** 能否设置根分区大小。 */
  rootfs: boolean;
  /** 根分区大小的上限。 */
  maxRootfs: number;
}

/** 套用预设要改的表单字段。插件整组替换，其他字段只动预设关心的那几个。 */
export function presetChanges(preset: Preset, ctx: PresetContext): Partial<FormState> {
  const index = ctx.index;
  const changes: Partial<FormState> = {
    selected: preset.packages.filter((name) => !index || name in index),
    bypass: preset.bypass,
  };
  if (preset.rootfsMb && ctx.rootfs) changes.rootfsSize = Math.min(preset.rootfsMb, ctx.maxRootfs);
  return changes;
}

/** 预设里这个机型装不了的插件。 */
export function missingInPreset(preset: Preset, index: PackageIndex | null): string[] {
  return index ? preset.packages.filter((name) => !(name in index)) : [];
}
