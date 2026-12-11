// 表单页的分区：一次只显示一个，由侧边的步骤栏切换。
// 这里只管「有哪些分区、当前在哪、每个分区的概况和问题数」，不碰表单数据本身。
import { computed, ref } from 'vue';
import { t, type MessageKey } from './i18n';
import {
  DEFAULT_NETMASK,
  blockers,
  fieldErrors,
  form,
  pkgIndex,
  profiles,
  requestPackages,
  showImageOptions,
  showRootfs,
  targetProfile,
  upload,
  type FieldName,
} from './state';

export type TabId = 'device' | 'packages' | 'system' | 'image' | 'advanced';

export interface TabInfo {
  id: TabId;
  label: MessageKey;
  /** 没选好机型时，依赖机型数据的分区点不进去。 */
  enabled: boolean;
  /** 这个分区里阻止提交的问题数。 */
  errors: number;
}

/** 机型、它的 profiles 和包索引都到位了。 */
export const deviceReady = computed(
  () => !!form.device && !!profiles.value && !!pkgIndex.value && !!targetProfile.value,
);

/** 每个校验字段所在的分区。 */
const FIELD_TAB: Record<FieldName, TabId> = {
  lanIp: 'system',
  netmask: 'system',
  hostname: 'system',
  gateway: 'system',
  dns: 'system',
  pppoe: 'system',
  wifiSsid: 'system',
  wifiKey: 'system',
  rootfs: 'image',
  imgFs: 'image',
  imgBoot: 'image',
  packages: 'packages',
  defaults: 'advanced',
};

/** 字段校验之外的问题所在的分区；不在表里的（令牌、人机验证等）不属于任何分区。 */
const BLOCKER_TAB: Partial<Record<MessageKey, TabId>> = {
  'err.noDevice': 'device',
  'err.deviceLoading': 'device',
  'err.asuVersion': 'device',
  'err.uploading': 'advanced',
};

const LABELS: Record<TabId, MessageKey> = {
  device: 'nav.device',
  packages: 'nav.packages',
  system: 'nav.system',
  image: 'nav.image',
  advanced: 'nav.advanced',
};

/** 有没有「镜像」分区：机型能调根分区大小，或者有 x86 的镜像选项。 */
export const hasImageTab = computed(() => showRootfs.value || showImageOptions.value);

export const tabs = computed<TabInfo[]>(() => {
  const ready = deviceReady.value;
  const counts: Partial<Record<TabId, number>> = {};
  for (const field of Object.keys(fieldErrors.value) as FieldName[]) {
    const tab = FIELD_TAB[field];
    counts[tab] = (counts[tab] ?? 0) + 1;
  }
  // 「还没选机型」不算错误，只有选了却用不了才标出来。
  if (blockers.value.some((blocker) => blocker.key === 'err.asuVersion')) counts.device = 1;

  const ids: TabId[] = ['device', 'packages', 'system'];
  if (hasImageTab.value) ids.push('image');
  ids.push('advanced');
  return ids.map((id) => ({
    id,
    label: LABELS[id],
    // 导入配置在「高级」里，没选机型时也要能用。
    enabled: ready || id === 'device' || id === 'advanced',
    errors: ready || id === 'device' ? (counts[id] ?? 0) : 0,
  }));
});

const wanted = ref<TabId>('device');

/** 当前显示的分区。想去的分区不存在或还进不去时，停在「机型」。 */
export const currentTab = computed<TabId>(() => {
  const tab = tabs.value.find((item) => item.id === wanted.value);
  return tab?.enabled ? tab.id : 'device';
});

export function goTab(id: TabId): void {
  wanted.value = id;
}

/** 当前分区之后第一个能进去的分区，没有则为 null。 */
export const nextTab = computed<TabInfo | null>(() => {
  const list = tabs.value;
  const index = list.findIndex((item) => item.id === currentTab.value);
  return list.slice(index + 1).find((item) => item.enabled) ?? null;
});

/** 一个阻止提交的问题在哪个分区里；不属于任何分区时为 null。 */
export function tabOfBlocker(key: MessageKey): TabId | null {
  const direct = BLOCKER_TAB[key];
  if (direct) return direct;
  for (const [field, error] of Object.entries(fieldErrors.value)) {
    if (error?.key === key) return FIELD_TAB[field as FieldName];
  }
  return null;
}

// ---------------------------------------------------------------- 软件包分区里的视图

/** 「软件包」分区里选中的分类；空串或这个机型没有的分类表示第一个。 */
export const pkgGroup = ref('');
/** 插件搜索框的内容；不为空时在所有分类里搜索。 */
export const pkgQuery = ref('');

// ---------------------------------------------------------------- 概况

function systemCount(): number {
  const netmask = form.netmask.trim();
  return [
    form.lanIp.trim(),
    netmask && netmask !== DEFAULT_NETMASK,
    form.password,
    form.hostname.trim(),
    form.pppoeUser,
    form.wifiSsid,
    form.disableIpv6,
    form.https,
    form.bypass,
  ].filter(Boolean).length;
}

/** 步骤栏里每个分区名字下面的那一行：当前选了什么。 */
export function tabSummary(id: TabId): string {
  switch (id) {
    case 'device':
      return form.device ? `${form.device.title} · ${form.version}` : t('nav.deviceNone');
    case 'packages': {
      if (!deviceReady.value) return '';
      const remove = requestPackages.value.filter((name) => name.startsWith('-')).length;
      const add = requestPackages.value.length - remove;
      return add || remove ? t('nav.pkgSummary', { add, remove }) : t('nav.unchanged');
    }
    case 'system': {
      const count = systemCount();
      return count ? t('nav.sysCount', { count }) : t('nav.unchanged');
    }
    case 'image': {
      const parts: string[] = [];
      if (showImageOptions.value) {
        parts.push(...form.imgFilesystems, ...(form.imgTargz ? ['tar.gz'] : []), ...form.imgFormats);
      }
      if (showRootfs.value && typeof form.rootfsSize === 'number') parts.push(`${form.rootfsSize} MB`);
      return parts.length ? parts.join(' · ') : t('nav.unchanged');
    }
    case 'advanced': {
      const parts: string[] = [];
      if (form.customScript.trim()) parts.push(t('nav.script'));
      if (upload.info) parts.push(t('nav.files'));
      return parts.length ? parts.join(' · ') : t('nav.advancedHint');
    }
  }
}
