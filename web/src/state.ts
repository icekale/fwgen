// 应用状态：表单、从服务器取到的数据，以及由它们派生出的请求体与校验结果。
// 模块级单例，组件直接引用。
import { computed, reactive, ref, watch } from 'vue';
import {
  ApiError,
  fetchAsuOverview,
  fetchMetaOverview,
  fetchOverview,
  fetchPackages,
  fetchProfiles,
  fetchSizes,
  type Backend,
} from './api';
import { captchaToken, type CaptchaConfig } from './captcha';
import type { GithubConnection } from './github/client';
import { CATALOG, PROXY_CATALOG, findThemes, themeName } from './catalog';
import { buildNameTable, type NameTable } from './complete';
import { buildDefaults, scriptLength, type DefaultsInput } from './defaults';
import {
  DEFAULT_NETMASK,
  SECRET_FIELDS,
  baseForm,
  cleanFormFields,
  type FormState,
  type SelectedDevice,
} from './formdata';
import { locale, type MessageKey } from './i18n';
import { composePackages, parsePackageText, unknownPackages, type PackageIndex } from './packages';
import { missingInPreset, presetChanges, type Preset } from './presets';
import { addedBytes, cleanSizeIndex, closure, estimateFirmware, officialImageSize, type SizeEstimate, type SizeIndex } from './sizes';
import { buildDeviceEntries, type DeviceEntry } from './search';
import { decodeShare, parseShareHash } from './share';
import { randomSalt, sha512crypt } from './sha512crypt';
import type {
  AsuOverview,
  BuildRequest,
  FeaturedPackage,
  FilesUploadResponse,
  Overview,
  TargetProfiles,
} from './types';
import {
  hasControlChars,
  isHostIPv4,
  isHostname,
  isIPv4,
  isNetmask,
  isNetworkOrBroadcast,
  isSsid,
  isWifiKey,
  sameSubnet,
  splitList,
} from './validate';

export const CLIENT_ID = 'fwgen-web/0.1.0';
export { DEFAULT_NETMASK };
export type { FormState, SelectedDevice };

const FORM_KEY = 'fwgen.form.v1';
const TOKEN_KEY = 'fwgen.token';
const GITHUB_KEY = 'fwgen.github';

export function defaultForm(): FormState {
  // 界面语言是中文时默认为插件补中文语言包。
  return baseForm(locale.value === 'zh');
}

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // 存不了就算了：只是下次不会自动填写。
  }
}

/** 读取保存的表单；字段类型不符的一律丢弃，用默认值。 */
function loadForm(): FormState {
  const base = defaultForm();
  const saved = storageGet(FORM_KEY);
  if (!saved) return base;
  try {
    return Object.assign(base, cleanFormFields(JSON.parse(saved)));
  } catch {
    return base;
  }
}

export const form = reactive<FormState>(loadForm());
export const pendingScript = ref('');
if (form.customScript) {
  pendingScript.value = form.customScript;
  form.customScript = '';
  const saved = cleanFormFields(form);
  delete saved.customScript;
  storageSet(FORM_KEY, JSON.stringify(saved));
}

watch(
  form,
  () => {
    const copy: Record<string, unknown> = { ...form };
    delete copy.customScript;
    for (const key of SECRET_FIELDS) delete copy[key];
    storageSet(FORM_KEY, JSON.stringify(copy));
  },
  { deep: true },
);

/** 清空表单，但保留后端、版本和机型。 */
export function resetForm(): void {
  pendingScript.value = '';
  beforeImport = null;
  beforePending = '';
  canUndoImport.value = false;
  const keep = { backend: form.backend, version: form.version, device: form.device };
  Object.assign(form, defaultForm(), keep);
  clearUpload();
  imported.value = null;
}

// ---------------------------------------------------------------- 导入配置

export interface ImportNotice {
  source: 'file' | 'link' | 'preset';
  /** 套用的预设（source 为 preset 时）。 */
  preset?: Preset['id'];
  /** 预设里这个机型装不了、被略过的插件。 */
  skipped?: string[];
  /** 配置没能套用（文件或链接的内容不对）。 */
  failed: boolean;
  /** 配置里带了自定义首次启动脚本：提醒用户先检查。 */
  hasScript: boolean;
  /** 配置里的版本本站没有，保留了当前版本。 */
  versionDropped: string;
}

/** 最近一次导入的结果，用来显示提示。 */
export const imported = ref<ImportNotice | null>(null);
// 导入前的表单，供「撤销」恢复。只留在内存里。
let beforeImport: FormState | null = null;
let beforePending = '';
export const canUndoImport = ref(false);

function snapshotForm(): FormState {
  return JSON.parse(JSON.stringify(form)) as FormState;
}

/**
 * 用导入的配置替换表单。密码类字段和后端选择不属于配置，保持当前的值；
 * 配置里没写版本或机型时，也保持当前选的。
 * 传入 null 表示内容无法识别，只记下失败提示。
 */
export function applyConfig(fields: Partial<FormState> | null, source: ImportNotice['source']): void {
  if (!fields) {
    imported.value = { source, failed: true, hasScript: false, versionDropped: '' };
    return;
  }
  beforeImport = snapshotForm();
  beforePending = pendingScript.value;
  canUndoImport.value = true;

  const next: Partial<FormState> = { ...fields };
  pendingScript.value = next.customScript?.trim() ? next.customScript : '';
  delete next.customScript;
  delete next.backend;
  let versionDropped = '';
  const versions = overview.value?.versions;
  if (next.version !== undefined && (next.version === '' || (versions && !versions.includes(next.version)))) {
    versionDropped = next.version;
    delete next.version;
  }

  const keep: Partial<FormState> = { backend: form.backend, version: form.version, device: form.device };
  for (const key of SECRET_FIELDS) keep[key] = form[key];
  const sameVersion = (next.version ?? form.version) === form.version;
  Object.assign(form, defaultForm(), keep, next);
  clearUpload();

  // 版本没变时机型列表不会重新加载，这里自己核对机型是否存在。
  const device = form.device;
  if (device && sameVersion && devices.value.length > 0) {
    const match = devices.value.find((d) => d.target === device.target && d.id === device.id);
    if (match) device.title = match.title;
    else {
      form.device = null;
      deviceGone.value = true;
    }
  }
  imported.value = { source, failed: false, hasScript: !!pendingScript.value, versionDropped };
}

/** 套用一个预设；可以撤销。 */
export function applyPreset(preset: Preset): void {
  beforeImport = snapshotForm();
  beforePending = pendingScript.value;
  canUndoImport.value = true;
  Object.assign(
    form,
    presetChanges(preset, { index: pkgIndex.value, rootfs: showRootfs.value, maxRootfs: limits.value.maxRootfs }),
  );
  imported.value = {
    source: 'preset',
    preset: preset.id,
    skipped: missingInPreset(preset, pkgIndex.value),
    failed: false,
    hasScript: false,
    versionDropped: '',
  };
}

export function undoImport(): void {
  if (beforeImport) {
    Object.assign(form, beforeImport);
    pendingScript.value = beforePending;
  }
  beforeImport = null;
  beforePending = '';
  canUndoImport.value = false;
  imported.value = null;
}

export function dismissImport(): void {
  imported.value = null;
}

export function decideScript(accept: boolean): void {
  if (accept) form.customScript = pendingScript.value;
  pendingScript.value = '';
}

/**
 * 地址栏是分享链接（`#/c/…`）时套用其中的配置，并把这段从地址栏去掉。
 * 返回地址栏是否是分享链接。
 */
export function consumeShareHash(): boolean {
  const encoded = parseShareHash(location.hash);
  if (encoded === null) return false;
  history.replaceState(null, '', location.pathname + location.search);
  applyConfig(decodeShare(encoded), 'link');
  return true;
}

// ---------------------------------------------------------------- 令牌

export const token = ref(storageGet(TOKEN_KEY) ?? '');

export function setToken(value: string): void {
  if (token.value !== value.trim()) clearUpload();
  token.value = value.trim();
  storageSet(TOKEN_KEY, token.value || null);
}

// ---------------------------------------------------------------- GitHub Actions

/** 连接好的 GitHub 仓库和令牌。只存在本浏览器里，只发给 GitHub。 */
export interface GithubSettings extends GithubConnection {
  token: string;
}

function loadGithub(): GithubSettings | null {
  try {
    const saved: unknown = JSON.parse(storageGet(GITHUB_KEY) ?? 'null');
    if (typeof saved !== 'object' || saved === null) return null;
    const value = saved as Record<string, unknown>;
    for (const key of ['token', 'login', 'owner', 'repo', 'branch']) {
      if (typeof value[key] !== 'string' || !value[key]) return null;
    }
    return {
      token: value.token as string,
      login: value.login as string,
      owner: value.owner as string,
      repo: value.repo as string,
      branch: value.branch as string,
      private: value.private === true,
      created: false,
    };
  } catch {
    return null;
  }
}

export const github = ref<GithubSettings | null>(loadGithub());

/** 「连接 GitHub」对话框是否打开。 */
export const githubDialogOpen = ref(false);

export function setGithub(value: GithubSettings | null): void {
  github.value = value;
  storageSet(GITHUB_KEY, value ? JSON.stringify(value) : null);
}

// ---------------------------------------------------------------- 服务器数据

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.detail;
  return error instanceof Error ? error.message : String(error);
}

export const overview = ref<Overview | null>(null);
export const overviewLoading = ref(false);
export const overviewError = ref('');

let overviewSeq = 0;
export async function loadOverview(): Promise<void> {
  const seq = ++overviewSeq;
  overviewLoading.value = true;
  overviewError.value = '';
  try {
    const data = await fetchOverview(token.value);
    if (seq !== overviewSeq) return;
    overview.value = data;
    if (!data.versions.includes(form.version)) {
      form.version = data.versions.includes(data.default_version)
        ? data.default_version
        : (data.versions[0] ?? '');
    }
    if (!data.asu && form.backend === 'asu') form.backend = 'self';
    if (!data.github?.enabled && form.backend === 'github') form.backend = 'self';
  } catch (error) {
    if (seq === overviewSeq) overviewError.value = errorText(error);
  } finally {
    if (seq === overviewSeq) overviewLoading.value = false;
  }
}

export const asuOverview = ref<AsuOverview | null>(null);
export const asuLoading = ref(false);
export const asuError = ref('');

export async function loadAsuOverview(): Promise<void> {
  const url = overview.value?.asu?.url;
  if (!url) return;
  asuLoading.value = true;
  asuError.value = '';
  try {
    asuOverview.value = await fetchAsuOverview(url);
  } catch (error) {
    asuError.value = errorText(error);
  } finally {
    asuLoading.value = false;
  }
}

watch(
  () => [form.backend, overview.value?.asu?.url] as const,
  ([backend, url]) => {
    if (backend === 'asu' && url && !asuOverview.value && !asuLoading.value) void loadAsuOverview();
  },
);

/** 当前选中的构建后端；ASU 分支不携带令牌。 */
export const backend = computed<Backend>(() => {
  const url = overview.value?.asu?.url;
  if (form.backend === 'asu' && url) return { kind: 'asu', url };
  if (form.backend === 'github' && overview.value?.github?.enabled) {
    // 还没连接时令牌为空，这时提交会被拦下。
    const g = github.value;
    return { kind: 'github', token: g?.token ?? '', owner: g?.owner ?? '', repo: g?.repo ?? '', branch: g?.branch ?? '' };
  }
  return { kind: 'self', token: token.value };
});

export const isSelf = computed(() => backend.value.kind === 'self');
export const isGithub = computed(() => backend.value.kind === 'github');

/** 机型列表（随版本变化）。 */
export const devices = ref<DeviceEntry[]>([]);
export const devicesLoading = ref(false);
export const devicesError = ref('');
/** 所选机型在新版本里不存在时置位，用来给出提示。 */
export const deviceGone = ref(false);

let devicesSeq = 0;

export async function loadDevices(): Promise<void> {
  const version = form.version;
  const seq = ++devicesSeq;
  devices.value = [];
  devicesError.value = '';
  deviceGone.value = false;
  if (!version) return;
  devicesLoading.value = true;
  try {
    const data = await fetchMetaOverview(version);
    if (seq !== devicesSeq) return;
    devices.value = buildDeviceEntries(data.profiles ?? []);
    const current = form.device;
    if (current) {
      const match = devices.value.find((d) => d.target === current.target && d.id === current.id);
      if (match) {
        current.title = match.title;
      } else {
        form.device = null;
        deviceGone.value = true;
      }
    }
  } catch (error) {
    if (seq === devicesSeq) devicesError.value = errorText(error);
  } finally {
    if (seq === devicesSeq) devicesLoading.value = false;
  }
}

/** 所选机型所在 target 的 profiles 与包索引。 */
export const profiles = ref<TargetProfiles | null>(null);
/** 官方软件源的包索引，以及本站额外软件源多出来的部分。 */
const officialIndex = ref<PackageIndex | null>(null);
const extraIndex = ref<PackageIndex>({});
const featuredAll = ref<FeaturedPackage[]>([]);

/** 当前后端能装的包。官方 ASU 装不了本站额外软件源里的包。 */
export const pkgIndex = computed<PackageIndex | null>(() => {
  const official = officialIndex.value;
  if (!official) return null;
  return backend.value.kind === 'self' ? { ...official, ...extraIndex.value } : official;
});

/** 补全用的包名表；只在包索引变化时重建。 */
export const packageNames = computed<NameTable>(() => buildNameTable(Object.keys(pkgIndex.value ?? {})));

/** 额外软件源里推荐的包（仅自建后端）。 */
export const featuredPackages = computed<FeaturedPackage[]>(() => {
  const index = pkgIndex.value;
  if (!index || backend.value.kind !== 'self') return [];
  return featuredAll.value.filter((entry) => entry.name in index);
});
export const deviceLoading = ref(false);
export const deviceError = ref('');
/** 软件包大小和依赖；拿不到时为 null，界面上就不显示体积。 */
export const sizeIndex = ref<SizeIndex | null>(null);

let deviceSeq = 0;

export async function loadDeviceInfo(): Promise<void> {
  const seq = ++deviceSeq;
  const version = form.version;
  const device = form.device;
  profiles.value = null;
  sizeIndex.value = null;
  officialIndex.value = null;
  extraIndex.value = {};
  featuredAll.value = [];
  deviceError.value = '';
  if (!version || !device) {
    deviceLoading.value = false;
    return;
  }
  deviceLoading.value = true;
  // 体积只是参考：慢一点或拿不到都不耽误别的。
  fetchSizes(version, device.target).then(
    (value) => {
      if (seq === deviceSeq) sizeIndex.value = cleanSizeIndex(value);
    },
    () => undefined,
  );
  try {
    const [p, pkgs] = await Promise.all([
      fetchProfiles(version, device.target),
      fetchPackages(version, device.target),
    ]);
    if (seq !== deviceSeq) return;
    profiles.value = p;
    extraIndex.value = pkgs.extra_packages ?? {};
    featuredAll.value = Array.isArray(pkgs.featured) ? pkgs.featured : [];
    officialIndex.value = pkgs.packages ?? {};
  } catch (error) {
    if (seq === deviceSeq) deviceError.value = errorText(error);
  } finally {
    if (seq === deviceSeq) deviceLoading.value = false;
  }
}

watch(
  () => form.version,
  () => void loadDevices(),
);
watch(
  () => [form.version, form.device?.target, form.device?.id] as const,
  () => void loadDeviceInfo(),
);

export function selectDevice(entry: DeviceEntry | null): void {
  deviceGone.value = false;
  form.device = entry ? { target: entry.target, id: entry.id, title: entry.title } : null;
}

// ---------------------------------------------------------------- 自定义文件包

export interface UploadState {
  name: string;
  info: FilesUploadResponse | null;
  uploading: boolean;
  error: string;
}

export const upload = reactive<UploadState>({ name: '', info: null, uploading: false, error: '' });

let uploadGeneration = 0;
export function currentUpload(): number {
  return uploadGeneration;
}

export function clearUpload(): void {
  uploadGeneration++;
  upload.name = '';
  upload.info = null;
  upload.uploading = false;
  upload.error = '';
}

// ---------------------------------------------------------------- 派生数据

export const targetProfile = computed(() => {
  const device = form.device;
  if (!device || !profiles.value) return null;
  return profiles.value.profiles?.[device.id] ?? null;
});

/** 该机型的出厂包：default_packages + device_packages。 */
export const defaultPackages = computed<string[]>(() => {
  if (!profiles.value) return [];
  const all = [...(profiles.value.default_packages ?? []), ...(targetProfile.value?.device_packages ?? [])];
  const excluded = new Set(all.filter((name) => name.startsWith('-')).map((name) => name.slice(1)));
  return [...new Set(all.filter((name) => !name.startsWith('-') && !excluded.has(name)))].sort();
});

export const availableCatalog = computed(() => {
  const index = pkgIndex.value;
  return index ? CATALOG.filter((entry) => entry.name in index) : [];
});

export const availableProxies = computed(() => {
  const index = pkgIndex.value;
  return index ? PROXY_CATALOG.filter((entry) => entry.name in index) : [];
});

export const availableThemes = computed(() => findThemes(pkgIndex.value));

/** 勾选且当前机型可用的主题。 */
export const activeThemes = computed(() => {
  const available = new Set(availableThemes.value);
  return form.themes.filter((name) => available.has(name));
});

watch(activeThemes, (themes) => {
  // 包索引还没加载时不要清掉已保存的默认主题。
  if (pkgIndex.value && form.defaultTheme && !themes.includes(form.defaultTheme)) {
    form.defaultTheme = '';
  }
});

export const parsedCustom = computed(() => parsePackageText(form.customPackages));
export const unknownCustom = computed(() => unknownPackages(parsedCustom.value.names, pkgIndex.value));

/** 是否显示「根分区大小」：机型有 ext4 镜像，或有整盘/SD 卡镜像。 */
export const showRootfs = computed(() => {
  const images = targetProfile.value?.images ?? [];
  return images.some(
    (image) => image.filesystem === 'ext4' || /combined|sdcard/.test(image.type ?? ''),
  );
});

/** 是否显示镜像选项（官方 ASU 没有的扩展，仅 x86）。 */
export const showImageOptions = computed(
  () => (isSelf.value || isGithub.value) && (form.device?.target.startsWith('x86/') ?? false),
);

export interface Limits {
  allowDefaults: boolean;
  maxDefaultsLength: number;
  maxRootfs: number;
}

export const limits = computed<Limits>(() => {
  if (backend.value.kind === 'asu') {
    const server = asuOverview.value?.server;
    return {
      // ASU 的 overview 还没到时先不报「不允许脚本」，那时本来就提交不了。
      allowDefaults: asuOverview.value ? (server?.allow_defaults ?? false) : true,
      maxDefaultsLength: server?.max_defaults_length ?? 20480,
      maxRootfs: server?.max_custom_rootfs_size_mb ?? 1024,
    };
  }
  if (backend.value.kind === 'github') {
    // 构建在用户自己的 Actions 里进行，不受本站的限制；这里只挡住明显不合理的值。
    return { allowDefaults: true, maxDefaultsLength: 20480, maxRootfs: 4096 };
  }
  const server = overview.value?.server;
  return {
    allowDefaults: server?.allow_defaults ?? true,
    maxDefaultsLength: server?.max_defaults_length ?? 20480,
    maxRootfs: server?.max_custom_rootfs_size_mb ?? 1024,
  };
});

/** 官方 ASU 支持的正式版本。 */
export const asuVersions = computed(() => {
  const set = new Set<string>();
  for (const branch of Object.values(asuOverview.value?.branches ?? {})) {
    if (branch.enabled === false) continue;
    for (const version of branch.versions ?? []) set.add(version);
  }
  return set;
});

/** 需要人机验证时的配置：仅自建后端、且当前请求不受信。 */
export const captchaConfig = computed<CaptchaConfig | null>(() => {
  const server = overview.value?.server;
  const captcha = server?.captcha;
  if (!isSelf.value || !server || server.trusted || !captcha) return null;
  return captcha.provider === 'turnstile' && captcha.site_key ? captcha : null;
});

export const filesAvailable = computed(
  () => isSelf.value && !!overview.value?.server.allow_files && !!overview.value?.server.trusted &&
    overview.value.server.can_upload === true && !overviewLoading.value && !overviewError.value,
);

// 盐在一次会话里固定，这样输入密码时预览不会每次都变。
const sessionSalt = randomSalt();
export const passwordHash = computed(() =>
  form.password ? sha512crypt(form.password, sessionSalt) : '',
);

// ---------------------------------------------------------------- 校验

export interface FieldError {
  key: MessageKey;
  params?: Record<string, string | number>;
}

export type FieldName =
  | 'lanIp'
  | 'netmask'
  | 'hostname'
  | 'gateway'
  | 'dns'
  | 'pppoe'
  | 'wifiSsid'
  | 'wifiKey'
  | 'rootfs'
  | 'imgFs'
  | 'imgBoot'
  | 'packages'
  | 'defaults';

const effectiveNetmask = computed(() => form.netmask.trim() || DEFAULT_NETMASK);

export const fieldErrors = computed<Partial<Record<FieldName, FieldError>>>(() => {
  const errors: Partial<Record<FieldName, FieldError>> = {};
  const lanIp = form.lanIp.trim();
  const netmask = effectiveNetmask.value;

  const netmaskOk = isNetmask(netmask);
  if (!netmaskOk) errors.netmask = { key: 'err.netmask' };

  if (lanIp) {
    if (!isHostIPv4(lanIp)) errors.lanIp = { key: 'err.ip' };
    else if (netmaskOk && isNetworkOrBroadcast(lanIp, netmask)) errors.lanIp = { key: 'err.ipEdge' };
  }

  const hostname = form.hostname.trim();
  if (hostname && !isHostname(hostname)) errors.hostname = { key: 'err.hostname' };

  if (form.bypass) {
    const gateway = form.gateway.trim();
    if (!lanIp) errors.lanIp = { key: 'err.bypassLan' };
    if (!gateway) errors.gateway = { key: 'err.gatewayRequired' };
    else if (!isHostIPv4(gateway)) errors.gateway = { key: 'err.ip' };
    else if (gateway === lanIp) errors.gateway = { key: 'err.gatewaySame' };
    else if (netmaskOk && lanIp && (!sameSubnet(lanIp, gateway, netmask) || isNetworkOrBroadcast(gateway, netmask))) {
      errors.gateway = { key: 'err.gatewaySubnet' };
    }
    if (!splitList(form.dns).every(isIPv4)) errors.dns = { key: 'err.dns' };
  }

  if (form.pppoeUser || form.pppoePassword) {
    // 密码不保存在浏览器里：回到页面时账号还在、密码没了，这时要说清楚是让人重新填。
    if (form.bypass) errors.pppoe = { key: 'err.bypassPppoe' };
    else if (!form.pppoePassword) errors.pppoe = { key: 'err.pppoePasswordMissing' };
    else if (!form.pppoeUser) errors.pppoe = { key: 'err.pppoeBoth' };
    else if (hasControlChars(form.pppoeUser) || hasControlChars(form.pppoePassword)) {
      errors.pppoe = { key: 'err.control' };
    }
  }

  if (form.wifiSsid || form.wifiKey) {
    if (!form.wifiSsid) errors.wifiSsid = { key: 'err.ssidRequired' };
    else if (!isSsid(form.wifiSsid) || hasControlChars(form.wifiSsid)) errors.wifiSsid = { key: 'err.ssid' };
    if (!form.wifiKey) errors.wifiKey = { key: 'err.wifiKeyMissing' };
    else if (!isWifiKey(form.wifiKey) || hasControlChars(form.wifiKey)) errors.wifiKey = { key: 'err.wifiKey' };
  }

  if (showRootfs.value && form.rootfsSize !== '') {
    const size = form.rootfsSize;
    const max = limits.value.maxRootfs;
    if (!Number.isInteger(size) || size < 1 || size > max) {
      errors.rootfs = { key: 'err.rootfs', params: { max } };
    }
  }

  if (showImageOptions.value) {
    if (form.imgFilesystems.length === 0 && !form.imgTargz) errors.imgFs = { key: 'err.imgFs' };
    if (form.imgBoot.length === 0) errors.imgBoot = { key: 'err.imgBoot' };
  }

  if (parsedCustom.value.invalid.length) errors.packages = { key: 'err.packages' };

  const script = fullScript.value;
  if (script) {
    const length = scriptLength(script);
    if (!limits.value.allowDefaults) errors.defaults = { key: 'err.defaultsDisabled' };
    else if (length > limits.value.maxDefaultsLength) {
      errors.defaults = {
        key: 'err.defaultsTooLong',
        params: { length, max: limits.value.maxDefaultsLength },
      };
    }
  }

  return errors;
});

// ---------------------------------------------------------------- 首次启动脚本

/** 由系统选项得到的脚本输入。校验没过的字段不会进入脚本。 */
export const defaultsInput = computed<DefaultsInput>(() => {
  const input: DefaultsInput = {};
  const lanIp = form.lanIp.trim();
  const netmask = effectiveNetmask.value;
  const netmaskOk = isNetmask(netmask);
  const lanOk = !!lanIp && isHostIPv4(lanIp) && !(netmaskOk && isNetworkOrBroadcast(lanIp, netmask));

  if (lanOk) input.lanIp = lanIp;
  // 改了后台地址时总是连同掩码一起写；只改掩码时也写。
  if (netmaskOk && (lanOk || netmask !== DEFAULT_NETMASK)) input.netmask = netmask;

  if (passwordHash.value) input.rootPasswordHash = passwordHash.value;

  const hostname = form.hostname.trim();
  if (hostname && isHostname(hostname)) input.hostname = hostname;

  if (form.defaultTheme && activeThemes.value.includes(form.defaultTheme)) {
    input.defaultTheme = themeName(form.defaultTheme);
  }

  if (form.bypass) {
    const gateway = form.gateway.trim();
    const dns = splitList(form.dns);
    if (lanOk && isHostIPv4(gateway) && gateway !== lanIp && sameSubnet(lanIp, gateway, netmask) &&
        !isNetworkOrBroadcast(gateway, netmask) && dns.every(isIPv4)) {
      input.bypass = { gateway, dns: dns.length ? dns : [gateway], keepDhcp: form.keepDhcp };
    }
  }

  if (
    !form.bypass && form.pppoeUser &&
    form.pppoePassword &&
    !hasControlChars(form.pppoeUser) &&
    !hasControlChars(form.pppoePassword)
  ) {
    input.pppoe = { username: form.pppoeUser, password: form.pppoePassword };
  }

  if (
    form.wifiSsid &&
    isSsid(form.wifiSsid) &&
    !hasControlChars(form.wifiSsid) &&
    isWifiKey(form.wifiKey) &&
    !hasControlChars(form.wifiKey)
  ) {
    input.wifi = { ssid: form.wifiSsid, key: form.wifiKey };
  }

  if (form.disableIpv6) input.disableIpv6 = true;
  if (form.https) input.httpsRedirect = true;
  return input;
});

/** 只含生成部分，用于只读预览。 */
export const generatedScript = computed(() => buildDefaults(defaultsInput.value));
/** 生成部分 + 用户追加的脚本，作为请求里的 `defaults`。 */
export const fullScript = computed(() => buildDefaults(defaultsInput.value, form.customScript));

// ---------------------------------------------------------------- 请求体

export const requestPackages = computed<string[]>(() =>
  composePackages({
    defaultPackages: defaultPackages.value,
    removedDefaults: form.removedDefaults,
    selected: [...form.selected, ...activeThemes.value],
    custom: parsedCustom.value.names,
    extra: form.https ? ['luci-ssl'] : [],
    index: pkgIndex.value,
    addZhI18n: form.addZhI18n,
  }),
);

// ---------------------------------------------------------------- 体积估算

/** 保留下来的出厂包连同依赖：估算单个插件的体积时以它为基础。 */
const baseInstalled = computed<Set<string> | null>(() => {
  const index = sizeIndex.value;
  if (!index || !profiles.value) return null;
  const removed = new Set(form.removedDefaults);
  return closure(
    defaultPackages.value.filter((name) => !removed.has(name)),
    index,
  );
});

/** 在出厂包之外再装这个包要多出的字节数；不知道时为 undefined。 */
export function packageCost(name: string): number | undefined {
  const index = sizeIndex.value;
  const base = baseInstalled.value;
  if (!index || !base || !(name in index.packages || name in index.provides)) return undefined;
  return addedBytes(name, base, index);
}

/** 整个固件的估算；数据不全时为 null。 */
export const firmwareEstimate = computed<SizeEstimate | null>(() => {
  const index = sizeIndex.value;
  if (!index || !profiles.value || !targetProfile.value) return null;
  const baseline = showImageOptions.value
    ? officialImageSize(targetProfile.value.images, form.imgFilesystems, form.imgBoot)
    : officialImageSize(targetProfile.value.images);
  return estimateFirmware(defaultPackages.value, requestPackages.value, index, baseline);
});

/** 阻止提交的问题（字段校验之外的整体条件也在这里）。 */
export const blockers = computed<FieldError[]>(() => {
  const list: FieldError[] = [];
  if (pendingScript.value) list.push({ key: 'config.reviewScript' });
  if (!form.device) list.push({ key: 'err.noDevice' });
  else if (!profiles.value || !pkgIndex.value || !targetProfile.value) list.push({ key: 'err.deviceLoading' });

  if (backend.value.kind === 'asu') {
    if (!asuOverview.value) list.push({ key: 'err.asuUnavailable' });
    else if (form.version && !asuVersions.value.has(form.version)) {
      list.push({ key: 'err.asuVersion', params: { version: form.version } });
    }
  } else if (backend.value.kind === 'github') {
    if (!backend.value.token) list.push({ key: 'err.githubSetup' });
  } else if (overview.value?.server.token_required && !overview.value.server.trusted) {
    list.push({ key: 'err.tokenRequired' });
  }

  if (captchaConfig.value && !captchaToken.value) list.push({ key: 'err.captcha' });
  if (upload.uploading) list.push({ key: 'err.uploading' });
  if (isSelf.value && upload.info && !filesAvailable.value) list.push({ key: 'files.disabledToken' });
  for (const error of Object.values(fieldErrors.value)) {
    if (error) list.push(error);
  }
  return list;
});

export const canSubmit = computed(() => blockers.value.length === 0);

export const buildRequest = computed<BuildRequest | null>(() => {
  const device = form.device;
  if (!device || !form.version) return null;
  const request: BuildRequest = {
    version: form.version,
    target: device.target,
    profile: device.id,
    packages: requestPackages.value,
    diff_packages: false,
    client: CLIENT_ID,
  };
  if (fullScript.value) request.defaults = fullScript.value;
  if (showRootfs.value && typeof form.rootfsSize === 'number') request.rootfs_size_mb = form.rootfsSize;
  if (showImageOptions.value) {
    request.image = {
      filesystems: [...form.imgFilesystems, ...(form.imgTargz ? ['targz'] : [])],
      boot: [...form.imgBoot],
      formats: [...form.imgFormats],
    };
  }
  if (filesAvailable.value && upload.info) request.files_id = upload.info.files_id;
  return request;
});
