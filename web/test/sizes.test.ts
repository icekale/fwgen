import { describe, expect, it } from 'vitest';
import {
  addedBytes,
  cleanSizeIndex,
  closure,
  estimateFirmware,
  FIRMWARE_RATIO,
  formatMb,
  officialImageSize,
  type SizeIndex,
} from '../src/sizes';

const MB = 1024 * 1024;
const index: SizeIndex = {
  packages: {
    'base-files': [100_000, ''],
    'dnsmasq-full': [200_000, 'libnettle8'],
    libnettle8: [150_000, ''],
    'luci-app-dockerman': [60_000, 'docker dockerd luci-base'],
    'luci-base': [500_000, 'rpcd'],
    rpcd: [50_000, ''],
    docker: [9 * MB, ''],
    dockerd: [28 * MB, 'containerd'],
    containerd: [33 * MB, 'runc'],
    runc: [4 * MB, ''],
    'luci-app-ttyd': [20_000, 'ttyd luci-base'],
    ttyd: [400_000, 'libopenssl3'],
    libopenssl3: [2_500_000, ''],
    'libopenssl3-legacy': [2_600_000, ''],
    ppp: [300_000, ''],
  },
  provides: { dnsmasq: 'dnsmasq-full', libopenssl: 'libopenssl3 libopenssl3-legacy' },
};

describe('size estimates', () => {
  it('counts unknown dependencies once and does not present a partial sum as a total', () => {
    const partial: SizeIndex = { packages: { app: [10, 'missing'], other: [20, 'missing'] }, provides: {} };
    const result = estimateFirmware([], ['app', 'other', 'unknown'], partial, 15 * MB);
    expect(result.missing).toBe(2);
    expect(result.estimatedBytes).toBeUndefined();
    expect(addedBytes('app', new Set(), partial)).toBeUndefined();
  });

  it('matches the selected filesystem and boot mode', () => {
    const images = [
      { name: 'one.img.gz', type: 'combined-efi', filesystem: 'squashfs', size: 12 },
      { name: 'two.img.gz', type: 'combined', filesystem: 'ext4', size: 24 },
    ];
    expect(officialImageSize(images, ['ext4'], ['bios'])).toBe(24);
    expect(officialImageSize(images, ['ext4'], ['efi'])).toBeUndefined();
  });

  it('follows dependencies, and a virtual name to the provider already installed', () => {
    expect([...closure(['luci-app-ttyd'], index)].sort()).toEqual(['libopenssl3', 'luci-app-ttyd', 'luci-base', 'rpcd', 'ttyd']);
    const withLegacy = { ...index, packages: { ...index.packages, x: [1, 'libopenssl'] as [number, string] } };
    expect([...closure(['x'], withLegacy)].sort()).toEqual(['libopenssl3', 'x']);
    expect([...closure(['x'], withLegacy, new Set(['libopenssl3-legacy']))]).toEqual(['x']);
    expect([...closure(['dnsmasq', 'nope'], index)]).toEqual(['dnsmasq-full', 'libnettle8']);
  });

  it('counts only what a package adds on top of what is already there', () => {
    const base = closure(['base-files', 'luci-base'], index);
    const r = (n: number) => Math.round(n * FIRMWARE_RATIO);
    expect(addedBytes('luci-app-ttyd', base, index)).toBe(r(20_000 + 400_000 + 2_500_000));
    expect(addedBytes('luci-app-dockerman', base, index)).toBe(r(60_000 + 74 * MB));
  });

  it('estimates the firmware from the official image and the difference', () => {
    const defaults = ['base-files', 'dnsmasq-full', 'luci-base', 'ppp'];
    const plain = estimateFirmware(defaults, [], index, 15 * MB);
    expect(plain.deltaBytes).toBe(0);
    expect(plain.estimatedBytes).toBe(15 * MB);
    const docker = estimateFirmware(defaults, ['luci-app-dockerman', '-ppp'], index, 15 * MB);
    expect(docker.deltaBytes).toBe(Math.round((60_000 + 74 * MB - 300_000) * FIRMWARE_RATIO));
    expect(docker.estimatedBytes).toBe(15 * MB + docker.deltaBytes);
    expect(estimateFirmware(defaults, ['-ppp'], index).estimatedBytes).toBeUndefined();
  });

  it('takes the sysupgrade image, or the squashfs disk image on x86, as the baseline', () => {
    expect(
      officialImageSize([
        { name: 'a-initramfs-kernel.bin', type: 'kernel', size: 14 },
        { name: 'a-squashfs-factory.bin', type: 'factory', size: 43 },
        { name: 'a-squashfs-sysupgrade.bin', type: 'sysupgrade', size: 15 },
      ]),
    ).toBe(15);
    expect(
      officialImageSize([
        { name: 'g-squashfs-combined-efi.vhdx', type: 'combined-efi', filesystem: 'squashfs', size: 41 },
        { name: 'g-ext4-combined-efi.img.gz', type: 'combined-efi', filesystem: 'ext4', size: 21 },
        { name: 'g-squashfs-combined-efi.img.gz', type: 'combined-efi', filesystem: 'squashfs', size: 18 },
      ]),
    ).toBe(18);
    // 24.10 publishes no sizes.
    expect(officialImageSize([{ name: 'a-squashfs-sysupgrade.bin', type: 'sysupgrade' }])).toBeUndefined();
  });

  it('formats sizes and refuses a malformed response', () => {
    expect(formatMb(400)).toBe('1 KB');
    expect(formatMb(60_000)).toBe('59 KB');
    expect(formatMb(2.5 * MB)).toBe('2.5 MB');
    expect(formatMb(-74 * MB)).toBe('74 MB');
    expect(cleanSizeIndex(null)).toBeNull();
    expect(cleanSizeIndex({ packages: {} })).toBeNull();
    expect(cleanSizeIndex({ packages: {}, provides: {} })).toEqual({ packages: {}, provides: {} });
  });
});
