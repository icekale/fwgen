import { deflateRawSync } from 'node:zlib';

/** A package as written into a test index. `depends` and `provides` use apk's spelling ("name>=1", "!name"). */
export interface AdbPackage {
  name: string;
  size: number;
  depends?: string[];
  provides?: string[];
}

/**
 * Writes a small apk v3 package index, the way apk-tools lays it out, so the
 * tests do not depend on a file fetched from the download server.
 */
export function makeAdb(packages: AdbPackage[], compressed = true): Buffer {
  const chunks: Buffer[] = [Buffer.alloc(8)];
  let length = 8;
  const put = (data: Buffer): number => {
    const pad = (4 - (length % 4)) % 4;
    if (pad) chunks.push(Buffer.alloc(pad));
    length += pad;
    const at = length;
    chunks.push(data);
    length += data.length;
    return at;
  };
  const int = (n: number): number => {
    if (n < 0x10000000) return (0x1 << 28) | n;
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return ((0x2 << 28) | put(b)) >>> 0;
  };
  const text = (s: string): number => {
    const body = Buffer.from(s, 'utf8');
    const head = Buffer.alloc(body.length < 256 ? 1 : 2);
    if (body.length < 256) head.writeUInt8(body.length);
    else head.writeUInt16LE(body.length);
    return (((body.length < 256 ? 0x8 : 0x9) << 28) | put(Buffer.concat([head, body]))) >>> 0;
  };
  /** `slots[i]` is field i + 1 (or array element i); 0 leaves a field empty. */
  const group = (type: number, slots: number[]): number => {
    const b = Buffer.alloc((slots.length + 1) * 4);
    b.writeUInt32LE(((0x1 << 28) | (slots.length + 1)) >>> 0, 0);
    slots.forEach((v, i) => b.writeUInt32LE(v >>> 0, (i + 1) * 4));
    return ((type << 28) | put(b)) >>> 0;
  };
  const object = (fields: Record<number, number>): number => {
    const max = Math.max(...Object.keys(fields).map(Number));
    return group(0xe, Array.from({ length: max }, (_, i) => fields[i + 1] ?? 0));
  };
  const relations = (specs: string[]): number =>
    group(
      0xd,
      specs.map((spec) => {
        const conflict = spec.startsWith('!');
        const m = /^!?([^<>=~]+)(.*)$/.exec(spec)!;
        const fields: Record<number, number> = { 1: text(m[1]!) };
        if (m[2]) fields[2] = text(m[2].replace(/^[<>=~]+/, ''));
        if (conflict) fields[3] = int(16);
        else if (m[2]) fields[3] = int(1);
        return object(fields);
      }),
    );

  const list = group(
    0xd,
    packages.map((p) => {
      const fields: Record<number, number> = { 1: text(p.name), 2: text('1.0-r1'), 13: int(p.size) };
      if (p.depends?.length) fields[15] = relations(p.depends);
      if (p.provides?.length) fields[16] = relations(p.provides);
      return object(fields);
    }),
  );
  const root = object({ 1: text('test index'), 2: list });

  const block = Buffer.concat(chunks);
  block.writeUInt8(0, 0);
  block.writeUInt8(0, 1);
  block.writeUInt32LE(root, 4);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(4 + block.length); // block type 0 (ADB) in the top two bits
  const padding = Buffer.alloc((8 - ((4 + block.length) % 8)) % 8);
  const plain = Buffer.concat([Buffer.from('ADB.indx', 'latin1'), head, block, padding]);
  return compressed ? Buffer.concat([Buffer.from('ADBd', 'latin1'), deflateRawSync(plain)]) : plain;
}
