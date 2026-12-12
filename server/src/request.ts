import { createHash } from 'node:crypto';
import { BOOT_MODES, FILESYSTEMS, VM_FORMATS } from './config.ts';
import { HttpError } from './errors.ts';
import { TARGET_PART_RE, isVersion } from './upstream.ts';

export const PACKAGE_RE = /^-?[A-Za-z0-9][A-Za-z0-9._+-]*$/;
export const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
export const HASH_RE = /^[0-9a-f]{32}$/;

export interface ImageOptions {
  filesystems?: string[];
  boot?: string[];
  formats?: string[];
}

/** A validated build request in canonical form: equal requests serialise identically. */
export interface BuildRequest {
  version: string;
  target: string;
  profile: string;
  packages: string[];
  diff_packages: boolean;
  defaults?: string;
  rootfs_size_mb?: number;
  image?: ImageOptions;
  files_id?: string;
}

export interface Limits {
  maxPackages: number;
  maxDefaultsLength: number;
  maxRootfsSizeMb: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function choiceList(value: unknown, field: string, allowed: readonly string[]): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new HttpError(400, `${field} must be an array`);
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.includes(item)) {
      throw new HttpError(400, `${field}: unsupported value ${JSON.stringify(item)} (allowed: ${allowed.join(', ')})`);
    }
    out.add(item);
  }
  return [...out].sort();
}

function parseImage(value: unknown): ImageOptions | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new HttpError(400, 'image must be an object');
  const image: ImageOptions = {};
  const filesystems = choiceList(value.filesystems, 'image.filesystems', FILESYSTEMS);
  const boot = choiceList(value.boot, 'image.boot', BOOT_MODES);
  const formats = choiceList(value.formats, 'image.formats', VM_FORMATS);
  // An empty filesystem or boot list would leave nothing to build; treat it as "no preference".
  if (filesystems?.length) image.filesystems = filesystems;
  if (boot?.length) image.boot = boot;
  if (formats) image.formats = formats;
  return Object.keys(image).length > 0 ? image : undefined;
}

/**
 * Validates an untrusted request body. Field names follow the ASU API;
 * unknown fields are ignored so ASU clients keep working.
 */
export function parseBuildRequest(body: unknown, limits: Limits): BuildRequest {
  if (!isRecord(body)) throw new HttpError(400, 'Request body must be a JSON object');

  const version = body.version;
  if (typeof version !== 'string' || !isVersion(version)) throw new HttpError(400, 'Invalid or missing version');

  const target = body.target;
  const targetParts = typeof target === 'string' ? target.split('/') : [];
  if (targetParts.length !== 2 || !targetParts.every((p) => TARGET_PART_RE.test(p))) {
    throw new HttpError(400, 'Invalid or missing target');
  }

  if (typeof body.profile !== 'string') throw new HttpError(400, 'Invalid or missing profile');
  // Devices report board names as "vendor,model" while profile ids use "vendor_model".
  const profile = body.profile.replaceAll(',', '_');
  if (!PROFILE_RE.test(profile) || profile.length > 128) throw new HttpError(400, 'Invalid or missing profile');

  const rawPackages = body.packages ?? [];
  if (!Array.isArray(rawPackages)) throw new HttpError(400, 'packages must be an array');
  if (rawPackages.length > limits.maxPackages) {
    throw new HttpError(400, `Too many packages (limit ${limits.maxPackages})`);
  }
  const packages = new Set<string>();
  for (const p of rawPackages) {
    if (typeof p !== 'string' || p.length > 128 || !PACKAGE_RE.test(p)) {
      throw new HttpError(400, `Invalid package name: ${JSON.stringify(p).slice(0, 80)}`);
    }
    packages.add(p);
  }
  for (const p of packages) {
    if (!p.startsWith('-') && packages.has(`-${p}`)) {
      throw new HttpError(400, `Package ${p} is both requested and removed`);
    }
  }

  const diffPackages = body.diff_packages ?? false;
  if (typeof diffPackages !== 'boolean') throw new HttpError(400, 'diff_packages must be a boolean');

  if (isRecord(body.repositories) && Object.keys(body.repositories).length > 0) {
    throw new HttpError(400, 'Custom repositories are not allowed on this server');
  }
  if (Array.isArray(body.repository_keys) && body.repository_keys.length > 0) {
    throw new HttpError(400, 'Custom repository keys are not allowed on this server');
  }

  const request: BuildRequest = {
    version,
    target: targetParts.join('/'),
    profile,
    packages: [...packages].sort(),
    diff_packages: diffPackages,
  };

  if (body.defaults !== undefined && body.defaults !== null && body.defaults !== '') {
    if (typeof body.defaults !== 'string') throw new HttpError(400, 'defaults must be a string');
    const defaults = body.defaults.replace(/\r\n?/g, '\n');
    if (Buffer.byteLength(defaults) > limits.maxDefaultsLength) {
      throw new HttpError(400, `defaults is too long (limit ${limits.maxDefaultsLength} UTF-8 bytes)`);
    }
    if (defaults.includes('\0')) throw new HttpError(400, 'defaults must be text');
    request.defaults = defaults;
  }

  if (body.rootfs_size_mb !== undefined && body.rootfs_size_mb !== null) {
    const size = body.rootfs_size_mb;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > limits.maxRootfsSizeMb) {
      throw new HttpError(400, `rootfs_size_mb must be an integer between 1 and ${limits.maxRootfsSizeMb}`);
    }
    request.rootfs_size_mb = size;
  }

  const image = parseImage(body.image);
  if (image) request.image = image;

  if (body.files_id !== undefined && body.files_id !== null && body.files_id !== '') {
    if (typeof body.files_id !== 'string' || !HASH_RE.test(body.files_id)) {
      throw new HttpError(400, 'Invalid files_id');
    }
    request.files_id = body.files_id;
  }

  return request;
}

/** Identifies a build by its inputs, so identical requests share one result. */
export function requestHash(request: BuildRequest, salt = ''): string {
  const canonical = JSON.stringify([
    request.version,
    request.target,
    request.profile,
    request.packages,
    request.diff_packages,
    request.defaults ?? null,
    request.rootfs_size_mb ?? null,
    request.image?.filesystems ?? null,
    request.image?.boot ?? null,
    request.image?.formats ?? null,
    request.files_id ?? null,
  ]);
  // The salt covers what the server would build differently for the same request.
  return createHash('sha256').update(canonical).update(salt).digest('hex').slice(0, 32);
}
