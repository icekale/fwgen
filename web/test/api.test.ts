import { describe, expect, it } from 'vitest';
import { buildPayload, extractDetail, imageUrl, type Backend } from '../src/api';
import { formatSize, imageHints, sortImages } from '../src/images';
import { parseServerTime } from '../src/time';
import type { BuildRequest } from '../src/types';

const self: Backend = { kind: 'self', token: 'secret-token' };
const asu: Backend = { kind: 'asu', url: 'https://sysupgrade.example.org/' };

const request: BuildRequest = {
  version: '25.12.2',
  target: 'x86/64',
  profile: 'generic',
  packages: ['luci-app-ttyd'],
  diff_packages: false,
  defaults: '#!/bin/sh\nexit 0\n',
  rootfs_size_mb: 1024,
  client: 'fwgen-web/0.1.0',
  image: { filesystems: ['squashfs'], boot: ['efi'], formats: [] },
  files_id: 'abc123',
};

describe('buildPayload', () => {
  it('sends the full request to the self-hosted backend', () => {
    expect(buildPayload(self, request)).toEqual(request);
  });

  it('strips self-hosted extensions for the official ASU', () => {
    const payload = buildPayload(asu, request);
    expect(payload).not.toHaveProperty('image');
    expect(payload).not.toHaveProperty('files_id');
    expect(payload).toMatchObject({
      version: '25.12.2',
      target: 'x86/64',
      profile: 'generic',
      packages: ['luci-app-ttyd'],
      defaults: '#!/bin/sh\nexit 0\n',
      rootfs_size_mb: 1024,
    });
    // 原请求不能被改动。
    expect(request.image).toBeDefined();
    expect(request.files_id).toBe('abc123');
  });

  it('never carries the access token in an ASU payload', () => {
    expect(JSON.stringify(buildPayload(asu, request))).not.toContain('secret-token');
  });
});

describe('imageUrl', () => {
  it('uses a same-origin path for the self-hosted backend', () => {
    expect(imageUrl(self, 'abc', 'fw-squashfs-combined-efi.img.gz')).toBe(
      '/store/abc/fw-squashfs-combined-efi.img.gz',
    );
  });

  it('prefixes the ASU URL and tolerates a trailing slash', () => {
    expect(imageUrl(asu, 'abc', 'fw.img.gz')).toBe('https://sysupgrade.example.org/store/abc/fw.img.gz');
  });

  it('escapes unusual characters in file names', () => {
    expect(imageUrl(self, 'abc', 'a b#c.img')).toBe('/store/abc/a%20b%23c.img');
  });
});

describe('extractDetail', () => {
  it('returns a string detail', () => {
    expect(extractDetail({ detail: 'Unsupported version', status: 400 }, 'x')).toBe('Unsupported version');
  });

  it('flattens FastAPI validation errors', () => {
    const body = {
      detail: [
        { loc: ['body', 'rootfs_size_mb'], msg: 'Input should be less than or equal to 4096' },
        { loc: ['body', 'profile'], msg: 'Field required' },
      ],
    };
    expect(extractDetail(body, 'x')).toBe(
      'rootfs_size_mb: Input should be less than or equal to 4096; profile: Field required',
    );
  });

  it('falls back when there is no usable detail', () => {
    expect(extractDetail(null, 'HTTP 502')).toBe('HTTP 502');
    expect(extractDetail({ detail: '' }, 'HTTP 500')).toBe('HTTP 500');
    expect(extractDetail('oops', 'HTTP 500')).toBe('HTTP 500');
  });
});

describe('parseServerTime', () => {
  it('treats timestamps without a zone as UTC', () => {
    expect(parseServerTime('2026-12-11T07:00:00')).toBe(Date.UTC(2026, 11, 11, 7, 0, 0));
    expect(parseServerTime('2026-12-11T07:00:00.123456')).toBe(Date.UTC(2026, 11, 11, 7, 0, 0, 123));
    expect(parseServerTime('2026-12-11 07:00:00')).toBe(Date.UTC(2026, 11, 11, 7, 0, 0));
  });

  it('honours an explicit zone', () => {
    expect(parseServerTime('2026-12-11T07:00:00.000Z')).toBe(Date.UTC(2026, 11, 11, 7, 0, 0));
    expect(parseServerTime('2026-12-11T15:00:00+08:00')).toBe(Date.UTC(2026, 11, 11, 7, 0, 0));
  });

  it('returns NaN for missing or unparsable values', () => {
    expect(parseServerTime(undefined)).toBeNaN();
    expect(parseServerTime('')).toBeNaN();
    expect(parseServerTime('not a date')).toBeNaN();
  });
});

describe('image helpers', () => {
  it('formats sizes', () => {
    expect(formatSize(undefined)).toBe('');
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(123456789)).toBe('118 MB');
    expect(formatSize(3 * 1024 ** 3)).toBe('3.0 GB');
  });

  it('describes common image types', () => {
    expect(imageHints({ name: 'fw-squashfs-combined-efi.img.gz', type: 'combined-efi' })).toEqual([
      'img.combinedEfi',
    ]);
    expect(imageHints({ name: 'fw-squashfs-combined.vmdk', type: 'combined' })).toEqual([
      'img.combined',
      'img.fmtVmdk',
    ]);
    expect(imageHints({ name: 'fw-squashfs-sysupgrade.bin', type: 'sysupgrade' })).toEqual(['img.sysupgrade']);
    expect(imageHints({ name: 'fw-squashfs-factory.bin', type: 'factory' })).toEqual(['img.factory']);
    expect(imageHints({ name: 'fw-image-efi.iso', type: 'image-efi.iso' })).toEqual(['img.isoEfi']);
    expect(imageHints({ name: 'fw-image.iso', type: 'image.iso' })).toEqual(['img.iso']);
    expect(imageHints({ name: 'fw-targz-rootfs.tar.gz', type: 'rootfs' })).toEqual(['img.rootfs']);
    expect(imageHints({ name: 'fw.bin', type: 'something-else' })).toEqual([]);
  });

  it('lists whole-disk images first and VM formats last', () => {
    const sorted = sortImages([
      { name: 'fw-ext4-rootfs.img.gz', type: 'rootfs' },
      { name: 'fw-squashfs-combined.vmdk', type: 'combined' },
      { name: 'fw-squashfs-combined.img.gz', type: 'combined' },
      { name: 'fw-squashfs-combined-efi.img.gz', type: 'combined-efi' },
    ]).map((image) => image.name);
    expect(sorted).toEqual([
      'fw-squashfs-combined-efi.img.gz',
      'fw-squashfs-combined.img.gz',
      'fw-ext4-rootfs.img.gz',
      'fw-squashfs-combined.vmdk',
    ]);
  });
});
