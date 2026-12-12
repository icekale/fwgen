// 与 docs/api.md 对应的类型。

export type BackendKind = 'self' | 'asu' | 'github';

export interface Overview {
  site?: { title?: string; /** 英文界面用的站点标题，可能缺省。 */ title_en?: string; notice?: string };
  server: {
    name?: string;
    version?: string;
    allow_defaults: boolean;
    max_defaults_length: number;
    max_custom_rootfs_size_mb: number;
    allow_files: boolean;
    can_upload?: boolean;
    max_files_size_mb: number;
    token_required: boolean;
    trusted: boolean;
    /** 人机验证；缺省或 null 表示没开。 */
    captcha?: { provider: string; site_key: string } | null;
    result_ttl_hours?: number;
    queue?: { pending: number; running: number; max_pending: number };
  };
  upstream_url?: string;
  versions: string[];
  default_version: string;
  asu: { url: string } | null;
  /** [扩展] 是否提供「用自己的 GitHub Actions 构建」。 */
  github?: { enabled: boolean } | null;
  /** [扩展] 是否开启了管理页面（创建、停用本站令牌）。 */
  admin?: { enabled: boolean } | null;
}

/** 管理页面上创建的一个本站令牌。令牌本身不在里面，服务器只存它的哈希。 */
export interface AdminToken {
  id: string;
  name: string;
  builds_per_hour?: number;
  expires?: string;
  files: boolean;
  created: string;
  disabled: boolean;
  last_used?: string;
}

/** 写在服务器配置里的令牌，管理页面上只能看。 */
export interface ConfiguredToken {
  name: string;
  source: 'env' | 'file';
  builds_per_hour?: number;
  expires?: string;
  files: boolean;
}

export interface AdminTokens {
  tokens: AdminToken[];
  configured: ConfiguredToken[];
  token_required: boolean;
  allow_files: boolean;
}

/** 一天的构建数字。 */
export interface StatsDay {
  built: number;
  failed: number;
  cached: number;
  rejected: number;
  seconds: number;
}

/** 管理页面的统计。 */
export interface AdminStats {
  since: string;
  totals: StatsDay & { average_build_seconds: number; failure_rate: number };
  /** 最近 30 天，键是 UTC 日期（YYYY-MM-DD）。 */
  days: Record<string, StatsDay>;
  top_devices: { device: string; builds: number }[];
  queue: { pending: number; running: number; max_pending: number };
  disk: { free_mb: number; total_mb: number; min_free_mb: number; used_mb: Record<string, number> };
}

export interface NewTokenSpec {
  name: string;
  builds_per_hour?: number;
  expires?: string;
  files: boolean;
}

/** 官方 ASU 的 overview（只列出用到的字段）。 */
export interface AsuOverview {
  latest?: string[];
  branches?: Record<string, { enabled?: boolean; snapshot?: boolean; versions?: string[] }>;
  server?: {
    version?: string;
    allow_defaults?: boolean;
    max_custom_rootfs_size_mb?: number;
    max_defaults_length?: number;
  };
}

export interface ProfileTitle {
  vendor?: string;
  model?: string;
  variant?: string;
  title?: string;
}

export interface OverviewProfile {
  id: string;
  target: string;
  titles: ProfileTitle[];
}

export interface MetaOverview {
  release: string;
  profiles: OverviewProfile[];
}

export interface ImageInfo {
  name: string;
  type: string;
  filesystem?: string;
  sha256?: string;
  size?: number;
}

export interface TargetProfile {
  device_packages?: string[];
  image_prefix?: string;
  titles?: ProfileTitle[];
  images?: ImageInfo[];
}

export interface TargetProfiles {
  arch_packages: string;
  default_packages: string[];
  linux_kernel?: { version?: string; release?: string; vermagic?: string };
  target: string;
  version_number: string;
  version_code: string;
  profiles: Record<string, TargetProfile>;
}

/** 本站额外软件源里推荐的包，界面上单独一组。 */
export interface FeaturedPackage {
  name: string;
  title: { zh: string; en: string };
  source: string;
}

export interface PackagesResponse {
  architecture: string;
  packages: Record<string, string>;
  /** [扩展] 只有本站额外软件源提供的包；官方 ASU 装不了。 */
  extra_packages?: Record<string, string>;
  /** [扩展] */
  featured?: FeaturedPackage[];
}

export interface ImageOptions {
  filesystems?: string[];
  boot?: string[];
  formats?: string[];
}

export interface BuildRequest {
  version: string;
  target: string;
  profile: string;
  packages: string[];
  diff_packages: boolean;
  defaults?: string;
  rootfs_size_mb?: number;
  client?: string;
  /** [扩展] 仅自建后端。 */
  image?: ImageOptions;
  /** [扩展] 仅自建后端。 */
  files_id?: string;
}

export type ImagebuilderStatus =
  | 'queued'
  | 'init'
  | 'download_imagebuilder'
  | 'validate_manifest'
  | 'building_image'
  | 'done'
  | 'failed'
  | (string & {});

export interface BuildResponse {
  status: number;
  detail?: string;
  imagebuilder_status?: ImagebuilderStatus;
  queue_position?: number;
  request_hash?: string;
  enqueued_at?: string;
  build_at?: string;
  expires_at?: string;
  bin_dir?: string;
  id?: string;
  target?: string;
  version_number?: string;
  version_code?: string;
  titles?: ProfileTitle[];
  images?: ImageInfo[];
  manifest?: Record<string, string>;
  build_cmd?: string[];
  stdout?: string;
  stderr?: string;
  retry_after?: number;
  /** GitHub Actions 后端：这次运行在 GitHub 上的页面。 */
  log_url?: string;
}

export interface LogChunk {
  status: number;
  offset: number;
  next_offset: number;
  text: string;
  done: boolean;
}

export interface FilesUploadResponse {
  status: number;
  files_id: string;
  size: number;
  entries: number;
}
