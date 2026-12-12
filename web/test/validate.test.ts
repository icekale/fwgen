import { describe, expect, it } from 'vitest';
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
} from '../src/validate';

describe('isIPv4', () => {
  it('accepts dotted quads', () => {
    for (const ip of ['192.168.1.1', '10.0.0.1', '0.0.0.0', '255.255.255.255']) {
      expect(isIPv4(ip), ip).toBe(true);
    }
  });

  it('rejects malformed addresses', () => {
    const bad = ['', '192.168.1', '192.168.1.256', '192.168.01.1', '1.2.3.4.5', 'a.b.c.d', ' 1.2.3.4', '1.2.3.4/24'];
    for (const ip of bad) expect(isIPv4(ip), ip).toBe(false);
  });
});

describe('isHostIPv4', () => {
  it('rejects loopback, multicast and zero networks', () => {
    expect(isHostIPv4('192.168.5.1')).toBe(true);
    expect(isHostIPv4('127.0.0.1')).toBe(false);
    expect(isHostIPv4('224.0.0.1')).toBe(false);
    expect(isHostIPv4('0.1.2.3')).toBe(false);
  });
});

describe('isNetmask', () => {
  it('accepts contiguous masks from /8 to /30', () => {
    const good = ['255.0.0.0', '255.255.0.0', '255.255.255.0', '255.255.255.128', '255.255.255.252', '255.255.254.0'];
    for (const mask of good) expect(isNetmask(mask), mask).toBe(true);
  });

  it('rejects non-contiguous or out-of-range masks', () => {
    const bad = ['0.0.0.0', '255.255.255.255', '255.255.255.254', '255.0.255.0', '255.255.255.1', '254.0.0.0', 'abc'];
    for (const mask of bad) expect(isNetmask(mask), mask).toBe(false);
  });
});

describe('isNetworkOrBroadcast', () => {
  it('detects the edges of a subnet', () => {
    expect(isNetworkOrBroadcast('192.168.1.0', '255.255.255.0')).toBe(true);
    expect(isNetworkOrBroadcast('192.168.1.255', '255.255.255.0')).toBe(true);
    expect(isNetworkOrBroadcast('192.168.1.1', '255.255.255.0')).toBe(false);
    expect(isNetworkOrBroadcast('10.0.1.0', '255.255.0.0')).toBe(false);
    expect(isNetworkOrBroadcast('192.168.1.127', '255.255.255.128')).toBe(true);
  });
});

describe('sameSubnet', () => {
  it('compares network prefixes', () => {
    expect(sameSubnet('192.168.1.2', '192.168.1.254', '255.255.255.0')).toBe(true);
    expect(sameSubnet('192.168.1.2', '192.168.2.1', '255.255.255.0')).toBe(false);
    expect(sameSubnet('192.168.1.2', '192.168.2.1', '255.255.0.0')).toBe(true);
  });
});

describe('isHostname', () => {
  it('accepts simple labels', () => {
    for (const name of ['ImmortalWrt', 'r86s', 'my-router-1', 'a']) expect(isHostname(name), name).toBe(true);
  });

  it('rejects invalid labels', () => {
    const bad = ['', '-router', 'router-', 'my router', 'router.lan', 'a_b', '路由器', 'x'.repeat(64)];
    for (const name of bad) expect(isHostname(name), name).toBe(false);
  });
});

describe('wifi fields', () => {
  it('limits the SSID to 32 bytes', () => {
    expect(isSsid('Home')).toBe(true);
    expect(isSsid('')).toBe(false);
    expect(isSsid('a'.repeat(32))).toBe(true);
    expect(isSsid('a'.repeat(33))).toBe(false);
    expect(isSsid('家'.repeat(10))).toBe(true);
    expect(isSsid('家'.repeat(11))).toBe(false);
  });

  it('requires 8 to 63 characters for the key', () => {
    expect(isWifiKey('1234567')).toBe(false);
    expect(isWifiKey('12345678')).toBe(true);
    expect(isWifiKey('x'.repeat(63))).toBe(true);
    expect(isWifiKey('x'.repeat(64))).toBe(false);
    expect(isWifiKey('中'.repeat(21))).toBe(true);
    expect(isWifiKey('中'.repeat(21) + 'a')).toBe(false);
    expect(isWifiKey('中文ab')).toBe(true);
  });
});

describe('helpers', () => {
  it('splits lists on spaces and commas', () => {
    expect(splitList(' 223.5.5.5, 119.29.29.29  8.8.8.8 ')).toEqual(['223.5.5.5', '119.29.29.29', '8.8.8.8']);
    expect(splitList('')).toEqual([]);
  });

  it('detects control characters', () => {
    expect(hasControlChars('abc')).toBe(false);
    expect(hasControlChars('a\nb')).toBe(true);
    expect(hasControlChars('a\u0000b')).toBe(true);
  });
});
