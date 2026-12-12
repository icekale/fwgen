import { inflateRawSync } from 'node:zlib';
import * as zlib from 'node:zlib';

/**
 * What a package index says about the size of packages and what they pull
 * in. Only used to show estimates in the page: nothing here decides what a
 * build installs.
 */
export interface PackageDetail {
  /** Size of the package file in bytes. */
  size: number;
  /** Names of the packages (or virtual packages) it depends on. */
  depends: string[];
  /** Other names this package can stand in for. */
  provides: string[];
}

export type PackageDetails = Record<string, PackageDetail>;

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const MAX_PACKAGES = 100_000;
const MAX_RELATIONS = 512;
const MAX_ADB_BYTES = 64 * 1024 * 1024;

/** "libfoo (>= 1.2)", "libfoo>=1.2", "libfoo=1.2-r1" → "libfoo". Conflicts ("!name") and odd names give "". */
export function relationName(spec: string): string {
  const s = spec.trim();
  if (s === '' || s.startsWith('!')) return '';
  const name = /^[^\s(<>=~]+/.exec(s)?.[0] ?? '';
  return NAME_RE.test(name) ? name : '';
}

function relationList(specs: string[]): string[] {
  const names = new Set<string>();
  for (const spec of specs.slice(0, MAX_RELATIONS)) {
    const name = relationName(spec);
    if (name) names.add(name);
  }
  return [...names];
}

/** Parses an opkg `Packages` index. */
export function parseOpkgDetails(text: string): PackageDetails {
  const details: PackageDetails = Object.create(null) as PackageDetails;
  let count = 0;
  for (const stanza of text.split(/\n\s*\n/)) {
    let name = '';
    let size = -1;
    let depends: string[] = [];
    let provides: string[] = [];
    for (const line of stanza.split('\n')) {
      if (line.startsWith('Package: ')) name = line.slice(9).trim();
      else if (line.startsWith('Size: ')) size = Number(line.slice(6).trim());
      else if (line.startsWith('Depends: ')) depends = relationList(line.slice(9).split(','));
      else if (line.startsWith('Provides: ')) provides = relationList(line.slice(10).split(','));
    }
    if (!NAME_RE.test(name) || !Number.isSafeInteger(size) || size < 0) continue;
    if (++count > MAX_PACKAGES) break;
    details[name] = { size, depends, provides: provides.filter((p) => p !== name) };
  }
  return details;
}

// ---------------------------------------------------------------- apk v3 ("ADB") indexes
//
// The format, from apk-tools (src/adb.h, src/apk_adb.h):
//   file      "ADB." + schema (u32), then blocks; or "ADBd" + the same, raw-deflated;
//             or "ADBc" + algorithm (u8) + level (u8) + the same, compressed.
//   block     u32 with the type in the top two bits and the size, header included, below; padded to 8 bytes.
//   ADB block adb_compat_ver (u8), adb_ver (u8), reserved (u16), root value; offsets count from its start.
//   value     u32: type in the top four bits, an inline integer or an offset in the rest.
//   object    at its offset: a value holding the number of slots, then one value per field number.

const ADB_MAGIC = 0x2e424441;
const SCHEMA_INDEX = 0x78646e69;
const BLOCK_ADB = 0;
const BLOCK_EXT = 3;

const T_INT = 0x1;
const T_INT_32 = 0x2;
const T_INT_64 = 0x3;
const T_BLOB_8 = 0x8;
const T_BLOB_16 = 0x9;
const T_BLOB_32 = 0xa;
const T_ARRAY = 0xd;
const T_OBJECT = 0xe;

const NDX_PACKAGES = 2;
const PI_NAME = 1;
const PI_FILE_SIZE = 13;
const PI_DEPENDS = 15;
const PI_PROVIDES = 16;
const DEP_NAME = 1;
const DEP_MATCH = 3;
/** Set in a dependency's match field when it is a conflict ("!name"). */
const MATCH_CONFLICT = 16;

class AdbError extends Error {}

function unwrapAdb(file: Buffer): Buffer {
  const magic = file.subarray(0, 4).toString('latin1');
  if (magic === 'ADB.') return file;
  if (magic === 'ADBd') return inflateRawSync(file.subarray(4), { maxOutputLength: MAX_ADB_BYTES });
  if (magic === 'ADBc' && file.length > 6) {
    const algorithm = file[4];
    const body = file.subarray(6);
    if (algorithm === 0) return body;
    if (algorithm === 1) return inflateRawSync(body, { maxOutputLength: MAX_ADB_BYTES });
    if (algorithm === 2) {
      const zstd = (zlib as { zstdDecompressSync?: (b: Buffer, o?: object) => Buffer }).zstdDecompressSync;
      if (!zstd) throw new AdbError('zstd-compressed index, which this Node.js cannot read');
      return zstd(body, { maxOutputLength: MAX_ADB_BYTES });
    }
  }
  throw new AdbError('not an apk index');
}

/** Read-only view of the ADB block of an index. */
class Adb {
  private data: Buffer;

  constructor(data: Buffer) {
    this.data = data;
  }

  private u32(offset: number): number {
    if (offset < 0 || offset + 4 > this.data.length) throw new AdbError('offset out of range');
    return this.data.readUInt32LE(offset);
  }

  get root(): number {
    return this.u32(4);
  }

  /** The slots of an object or array, slot 0 (the count) included; empty for anything else. */
  slots(value: number): number[] {
    const type = value >>> 28;
    if (type !== T_OBJECT && type !== T_ARRAY) return [];
    const at = value & 0x0fffffff;
    const count = this.u32(at) & 0x0fffffff;
    if (count < 1 || at + count * 4 > this.data.length) throw new AdbError('object out of range');
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) out[i] = this.data.readUInt32LE(at + i * 4);
    return out;
  }

  int(value: number | undefined): number {
    if (value === undefined) return 0;
    const at = value & 0x0fffffff;
    switch (value >>> 28) {
      case T_INT:
        return at;
      case T_INT_32:
        return this.u32(at);
      case T_INT_64: {
        if (at + 8 > this.data.length) throw new AdbError('offset out of range');
        const n = this.data.readBigUInt64LE(at);
        return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n);
      }
      default:
        return 0;
    }
  }

  text(value: number | undefined): string {
    if (value === undefined) return '';
    const at = value & 0x0fffffff;
    let start: number;
    let length: number;
    switch (value >>> 28) {
      case T_BLOB_8:
        if (at + 1 > this.data.length) throw new AdbError('offset out of range');
        length = this.data.readUInt8(at);
        start = at + 1;
        break;
      case T_BLOB_16:
        if (at + 2 > this.data.length) throw new AdbError('offset out of range');
        length = this.data.readUInt16LE(at);
        start = at + 2;
        break;
      case T_BLOB_32:
        length = this.u32(at);
        start = at + 4;
        break;
      default:
        return '';
    }
    if (start + length > this.data.length) throw new AdbError('text out of range');
    return this.data.toString('utf8', start, start + length);
  }
}

function adbBlock(file: Buffer): Buffer {
  if (file.length < 12 || file.readUInt32LE(0) !== ADB_MAGIC) throw new AdbError('not an apk index');
  if (file.readUInt32LE(4) !== SCHEMA_INDEX) throw new AdbError('not a package index');
  let at = 8;
  while (at + 4 <= file.length) {
    const head = file.readUInt32LE(at);
    let type = head >>> 30;
    let header = 4;
    let raw = head & 0x3fffffff;
    if (type === BLOCK_EXT) {
      if (at + 16 > file.length) break;
      type = head & 0x3fffffff;
      header = 16;
      const big = file.readBigUInt64LE(at + 8);
      if (big > BigInt(MAX_ADB_BYTES)) throw new AdbError('block too large');
      raw = Number(big);
    }
    if (raw < header || at + raw > file.length) throw new AdbError('block out of range');
    if (type === BLOCK_ADB) return file.subarray(at + header, at + raw);
    at += Math.ceil(raw / 8) * 8;
  }
  throw new AdbError('the index has no data block');
}

/** Parses an apk v3 index (`packages.adb`). Throws on anything that is not one. */
export function parseApkDetails(file: Buffer): PackageDetails {
  let adb: Adb;
  try {
    const block = adbBlock(unwrapAdb(file));
    if (block.length < 8) throw new AdbError('empty index');
    adb = new Adb(block);
  } catch (err) {
    throw new Error(`cannot read the apk index: ${err instanceof Error ? err.message : String(err)}`);
  }

  const details: PackageDetails = Object.create(null) as PackageDetails;
  try {
    const names = (value: number | undefined): string[] => {
      const out = new Set<string>();
      if (value === undefined) return [];
      for (const dep of adb.slots(value).slice(1, MAX_RELATIONS + 1)) {
        const fields = adb.slots(dep);
        if (adb.int(fields[DEP_MATCH]) & MATCH_CONFLICT) continue;
        const name = relationName(adb.text(fields[DEP_NAME]));
        if (name) out.add(name);
      }
      return [...out];
    };

    const index = adb.slots(adb.root);
    const packages = index[NDX_PACKAGES] === undefined ? [] : adb.slots(index[NDX_PACKAGES]);
    for (const pkg of packages.slice(1, MAX_PACKAGES + 1)) {
      const fields = adb.slots(pkg);
      const name = adb.text(fields[PI_NAME]);
      if (!NAME_RE.test(name)) continue;
      details[name] = {
        size: adb.int(fields[PI_FILE_SIZE]),
        depends: names(fields[PI_DEPENDS]),
        provides: names(fields[PI_PROVIDES]).filter((p) => p !== name),
      };
    }
  } catch (err) {
    throw new Error(`cannot read the apk index: ${err instanceof Error ? err.message : String(err)}`);
  }
  return details;
}

/** What the page downloads: `packages` maps a name to [size, depends], `provides` a virtual name to who offers it. */
export interface SizeIndex {
  packages: Record<string, [number, string]>;
  provides: Record<string, string>;
}

/** Merges indexes, earlier ones winning, into the compact form sent to the page. */
export function toSizeIndex(sets: PackageDetails[]): SizeIndex {
  const packages: Record<string, [number, string]> = Object.create(null) as Record<string, [number, string]>;
  const provides: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const set of sets) {
    for (const [name, detail] of Object.entries(set)) {
      if (name in packages) continue;
      // Everything depends on libc, and every apk package provides "<name>-any": neither tells the page anything.
      packages[name] = [detail.size, detail.depends.filter((d) => d !== 'libc').join(' ')];
      for (const virtual of detail.provides) {
        if (virtual !== `${name}-any`) (provides[virtual] ??= []).push(name);
      }
    }
  }
  const joined: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [virtual, providers] of Object.entries(provides)) joined[virtual] = providers.sort().join(' ');
  return { packages, provides: joined };
}
