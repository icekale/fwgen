// 表单字段校验，全是纯函数。

export function isIPv4(value: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!m) return false;
  return m.slice(1).every((part) => {
    if (part.length > 1 && part.startsWith('0')) return false;
    return Number(part) <= 255;
  });
}

function ipToInt(value: string): number {
  return value.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

/** 可用作主机地址的 IPv4：排除 0.x、127.x、组播及以上。 */
export function isHostIPv4(value: string): boolean {
  if (!isIPv4(value)) return false;
  const first = Number(value.split('.')[0]);
  return first >= 1 && first <= 223 && first !== 127;
}

/** 合法的子网掩码：连续的 1 后面跟连续的 0，/8 到 /30。 */
export function isNetmask(value: string): boolean {
  if (!isIPv4(value)) return false;
  const n = ipToInt(value);
  const inverted = 0xffffffff - n;
  // 连续掩码取反后是 2^k - 1。
  if (((inverted + 1) & inverted) !== 0) return false;
  const bits = 32 - Math.round(Math.log2(inverted + 1));
  return bits >= 8 && bits <= 30;
}

/** 该地址是否是所在网段的网络地址或广播地址。 */
export function isNetworkOrBroadcast(ip: string, netmask: string): boolean {
  if (!isIPv4(ip) || !isNetmask(netmask)) return false;
  const hostMask = 0xffffffff - ipToInt(netmask);
  const host = ipToInt(ip) % (hostMask + 1);
  return host === 0 || host === hostMask;
}

export function sameSubnet(a: string, b: string, netmask: string): boolean {
  if (!isIPv4(a) || !isIPv4(b) || !isNetmask(netmask)) return false;
  const size = 0xffffffff - ipToInt(netmask) + 1;
  return Math.floor(ipToInt(a) / size) === Math.floor(ipToInt(b) / size);
}

/** RFC 1123 主机名（单个标签，不含点）。 */
export function isHostname(value: string): boolean {
  return /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(value);
}

/** 把「空格/逗号分隔的 IP 列表」拆开。 */
export function splitList(value: string): string[] {
  return value.split(/[\s,;，；]+/).filter(Boolean);
}

/** WiFi 名称最长 32 字节。 */
export function isSsid(value: string): boolean {
  const bytes = new TextEncoder().encode(value).length;
  return bytes >= 1 && bytes <= 32;
}

export function isWifiKey(value: string): boolean {
  const length = new TextEncoder().encode(value).length;
  return length >= 8 && length <= 63 && !hasControlChars(value);
}

/** 首次启动脚本里不允许出现的控制字符（换行、回车、NUL 等）。 */
export function hasControlChars(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value);
}
