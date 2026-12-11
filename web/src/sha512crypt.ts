// SHA-512 crypt（crypt(3) 的 `$6$` 方案，Ulrich Drepper 的规范）。
// 用同步的纯 JS sha512，因为 crypto.subtle 在非 HTTPS 页面上不可用。
import { sha512 } from '@noble/hashes/sha2.js';

const B64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ROUNDS_DEFAULT = 5000;
const ROUNDS_MIN = 1000;
const ROUNDS_MAX = 999_999_999;
const SALT_MAX = 16;
const DIGEST = 64;

function concat(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** 把 `block` 循环重复，填满 `length` 字节。 */
function stretch(block: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = block[i % block.length];
  return out;
}

/** 生成 16 位随机盐。 */
export function randomSalt(length = SALT_MAX): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let salt = '';
  // 256 是 64 的整数倍，取低 6 位没有偏差。
  for (const b of bytes) salt += B64[b & 0x3f];
  return salt;
}

/**
 * 计算 sha512-crypt。
 * `salt` 可以是裸盐，也可以带 `$6$` 和 `rounds=N$` 前缀；只取前 16 个字符。
 * 只有显式指定了轮数时，结果里才带 `rounds=N$`。
 */
export function sha512crypt(password: string, salt: string, rounds?: number): string {
  let rawSalt = salt;
  if (rawSalt.startsWith('$6$')) rawSalt = rawSalt.slice(3);
  let roundsCustom = rounds !== undefined;
  let n = rounds ?? ROUNDS_DEFAULT;
  const m = /^rounds=(\d+)\$/.exec(rawSalt);
  if (m) {
    rawSalt = rawSalt.slice(m[0].length);
    if (rounds === undefined) {
      n = Number(m[1]);
      roundsCustom = true;
    }
  }
  n = Math.min(Math.max(n, ROUNDS_MIN), ROUNDS_MAX);
  const dollar = rawSalt.indexOf('$');
  if (dollar >= 0) rawSalt = rawSalt.slice(0, dollar);
  rawSalt = rawSalt.slice(0, SALT_MAX);

  const enc = new TextEncoder();
  const key = enc.encode(password);
  const saltBytes = enc.encode(rawSalt);

  const digestB = sha512(concat([key, saltBytes, key]));

  const partsA: Uint8Array[] = [key, saltBytes, stretch(digestB, key.length)];
  for (let cnt = key.length; cnt > 0; cnt >>>= 1) {
    partsA.push(cnt & 1 ? digestB : key);
  }
  let digestA = sha512(concat(partsA));

  const digestP = sha512(stretch(key, key.length * key.length));
  const seqP = stretch(digestP, key.length);

  const digestS = sha512(stretch(saltBytes, saltBytes.length * (16 + digestA[0])));
  const seqS = stretch(digestS, saltBytes.length);

  for (let i = 0; i < n; i++) {
    const parts: Uint8Array[] = [];
    parts.push(i & 1 ? seqP : digestA);
    if (i % 3) parts.push(seqS);
    if (i % 7) parts.push(seqP);
    parts.push(i & 1 ? digestA : seqP);
    digestA = sha512(concat(parts));
  }

  let out = '';
  const emit = (b2: number, b1: number, b0: number, count: number) => {
    let w = (b2 << 16) | (b1 << 8) | b0;
    for (let k = 0; k < count; k++) {
      out += B64[w & 0x3f];
      w >>>= 6;
    }
  };
  // 字节重排顺序：(0,21,42) → (22,43,1) → (44,2,23) → …，共 21 组，最后单独处理第 63 字节。
  let a = 0;
  let b = 21;
  let c = 42;
  for (let i = 0; i < 21; i++) {
    emit(digestA[a], digestA[b], digestA[c], 4);
    [a, b, c] = [b + 1, c + 1, a + 1];
  }
  emit(0, 0, digestA[DIGEST - 1], 2);

  return `$6$${roundsCustom ? `rounds=${n}$` : ''}${rawSalt}$${out}`;
}
