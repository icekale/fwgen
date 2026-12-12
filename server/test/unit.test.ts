import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { HttpError } from '../src/errors.ts';
import { applyImageOptions, packageError, parseManifest, resolvePackages } from '../src/imagebuild.ts';
import { writeInside } from '../src/jobs.ts';
import { DiskBudget, interruptible, ResourceError } from '../src/limits.ts';
import { parseApkDetails, parseOpkgDetails, relationName, toSizeIndex } from '../src/pkgindex.ts';
import { makeAdb } from './adb.ts';
import { CLEAN_PATH, run } from '../src/run.ts';
import { BuildQuota, FailureLimiter, clientId } from '../src/ratelimit.ts';
import { parseBuildRequest, requestHash } from '../src/request.ts';
import {
  expandUrl,
  formatFor,
  makeselfPayloadOffset,
  parseOpkgIndex,
  parsePackageFileName,
  parseSources,
  pemKey,
  usignKey,
} from '../src/sources.ts';
import { chownFilter } from '../src/sandbox.ts';
import { Stats } from '../src/stats.ts';
import { ManagedTokens, TokenStore, parseTokenSpec, parseTokens } from '../src/tokens.ts';
import { SignatureVerifier, compareVersions, isVersion, releasePath, seriesOf } from '../src/upstream.ts';

const limits = { maxPackages: 10, maxDefaultsLength: 100, maxRootfsSizeMb: 1024 };
const base = { version: '25.12.2', target: 'x86/64', profile: 'generic' };

function rejects(body: unknown, pattern: RegExp) {
  assert.throws(
    () => parseBuildRequest(body, limits),
    (err: unknown) => err instanceof HttpError && err.status === 400 && pattern.test(err.message),
  );
}

test('defaults are limited by UTF-8 bytes', () => {
  const defaults = '中'.repeat(33) + 'a';
  assert.equal(parseBuildRequest({ ...base, defaults }, limits).defaults, defaults);
  rejects({ ...base, defaults: defaults + 'b' }, /UTF-8 bytes/);
});

test('concurrent disk reservations share a budget and recheck free space after eviction', async () => {
  const disk = new DiskBudget(loadConfig({ FWGEN_DATA_DIR: '/tmp', FWGEN_MIN_FREE_MB: '256' }));
  let free = 1006;
  disk.freeMb = async () => free;
  const first = disk.reserve(500);
  await assert.rejects(disk.reserve(500), ResourceError);
  const release = await first;
  release();
  release();
  const next = await disk.reserve(900, undefined, async (enough) => {
    assert.equal(await enough(), false);
    free = 1256;
  });
  await assert.rejects(disk.reserve(101), ResourceError);
  next();
});

test('the job deadline interrupts a wait before make starts', async () => {
  const monitor = new DiskBudget(loadConfig({ FWGEN_DATA_DIR: '/tmp' })).monitor(10);
  try {
    await assert.rejects(interruptible(new Promise(() => {}), monitor.signal), /timed out/);
  } finally {
    monitor.close();
  }
});

test('parseBuildRequest accepts a minimal request and normalises it', () => {
  const req = parseBuildRequest(
    { ...base, packages: ['vim', '-ppp', 'vim'], client: 'x', distro: 'immortalwrt' },
    limits,
  );
  assert.deepEqual(req, { ...base, packages: ['-ppp', 'vim'], diff_packages: false });
});

test('parseBuildRequest maps board names to profile ids', () => {
  assert.equal(parseBuildRequest({ ...base, profile: 'glinet,gl-mt6000' }, limits).profile, 'glinet_gl-mt6000');
});

test('parseBuildRequest rejects anything that could reach a shell', () => {
  rejects({ ...base, packages: ['vim; rm -rf /'] }, /Invalid package name/);
  rejects({ ...base, packages: ['$(id)'] }, /Invalid package name/);
  rejects({ ...base, packages: ['a b'] }, /Invalid package name/);
  rejects({ ...base, packages: ['--help'] }, /Invalid package name/);
  rejects({ ...base, profile: 'generic FILES=/etc' }, /profile/);
  rejects({ ...base, profile: '../x' }, /profile/);
  rejects({ ...base, target: 'x86/64/../..' }, /target/);
  rejects({ ...base, target: 'x86' }, /target/);
  rejects({ ...base, version: '25.12.2/../..' }, /version/);
  rejects({ ...base, version: 'snapshot' }, /version/);
  rejects({ ...base, version: '25.12-SNAPSHOT/..' }, /version/);
});

test('parseBuildRequest enforces limits and types', () => {
  rejects({ ...base, packages: Array.from({ length: 11 }, (_, i) => `p${i}`) }, /Too many packages/);
  rejects({ ...base, defaults: 'x'.repeat(101) }, /too long/);
  rejects({ ...base, rootfs_size_mb: 2048 }, /rootfs_size_mb/);
  rejects({ ...base, rootfs_size_mb: 1.5 }, /rootfs_size_mb/);
  rejects({ ...base, rootfs_size_mb: '512' }, /rootfs_size_mb/);
  rejects({ ...base, packages: 'vim' }, /packages must be an array/);
  rejects({ ...base, packages: ['vim', '-vim'] }, /both requested and removed/);
  rejects({ ...base, image: { formats: ['exe'] } }, /image.formats/);
  rejects({ ...base, files_id: '../../etc' }, /files_id/);
  rejects({ ...base, repositories: { evil: 'https://example.org' } }, /repositories/);
  rejects([], /JSON object/);
  rejects(null, /JSON object/);
});

test('parseBuildRequest normalises line endings in defaults and drops empty ones', () => {
  assert.equal(parseBuildRequest({ ...base, defaults: 'a\r\nb\rc' }, limits).defaults, 'a\nb\nc');
  assert.equal(parseBuildRequest({ ...base, defaults: '' }, limits).defaults, undefined);
});

test('parseBuildRequest treats empty filesystem and boot lists as no preference', () => {
  const req = parseBuildRequest({ ...base, image: { filesystems: [], boot: [], formats: [] } }, limits);
  assert.deepEqual(req.image, { formats: [] });
});

test('requestHash ignores ordering and duplicates but not content', () => {
  const a = parseBuildRequest({ ...base, packages: ['b', 'a'], image: { formats: ['vmdk', 'iso'] } }, limits);
  const b = parseBuildRequest({ ...base, packages: ['a', 'b', 'a'], image: { formats: ['iso', 'vmdk'] } }, limits);
  const c = parseBuildRequest({ ...base, packages: ['a', 'b'], image: { formats: ['iso'] } }, limits);
  const d = parseBuildRequest(
    { ...base, packages: ['a', 'b'], defaults: 'x', image: { formats: ['iso', 'vmdk'] } },
    limits,
  );
  assert.equal(requestHash(a), requestHash(b));
  assert.notEqual(requestHash(a), requestHash(c));
  assert.notEqual(requestHash(a), requestHash(d));
  assert.match(requestHash(a), /^[0-9a-f]{32}$/);
});

const CONFIG = [
  'CONFIG_TARGET_ROOTFS_TARGZ=y',
  'CONFIG_TARGET_ROOTFS_EXT4FS=y',
  'CONFIG_TARGET_ROOTFS_SQUASHFS=y',
  '# CONFIG_TARGET_ROOTFS_EROFS is not set',
  'CONFIG_GRUB_IMAGES=y',
  'CONFIG_GRUB_EFI_IMAGES=y',
  'CONFIG_ISO_IMAGES=y',
  'CONFIG_QCOW2_IMAGES=y',
  'CONFIG_VMDK_IMAGES=y',
  'CONFIG_TARGET_IMAGES_GZIP=y',
  '',
].join('\n');

const enabled = (config: string) =>
  config
    .split('\n')
    .filter((l) => l.endsWith('=y'))
    .map((l) => l.replace(/^CONFIG_|=y$/g, ''));

test('applyImageOptions leaves the config alone without options', () => {
  assert.equal(applyImageOptions(CONFIG, undefined), CONFIG);
  assert.equal(applyImageOptions(CONFIG, {}), CONFIG);
});

test('applyImageOptions switches off what was not asked for', () => {
  const out = applyImageOptions(CONFIG, { filesystems: ['squashfs'], boot: ['efi'], formats: ['vmdk'] });
  assert.deepEqual(enabled(out), ['TARGET_ROOTFS_SQUASHFS', 'GRUB_EFI_IMAGES', 'VMDK_IMAGES', 'TARGET_IMAGES_GZIP']);
  assert.ok(out.includes('# CONFIG_TARGET_ROOTFS_EXT4FS is not set'));
  assert.equal(out.split('\n').length, CONFIG.split('\n').length);
});

test('applyImageOptions never enables anything and never leaves a group empty', () => {
  const noExt4 = CONFIG.replace('CONFIG_TARGET_ROOTFS_EXT4FS=y', '# CONFIG_TARGET_ROOTFS_EXT4FS is not set');
  // ext4 is not available here, so asking for only ext4 must not disable squashfs and targz.
  const out = applyImageOptions(noExt4, { filesystems: ['ext4'] });
  assert.ok(!enabled(out).includes('TARGET_ROOTFS_EXT4FS'));
  assert.ok(enabled(out).includes('TARGET_ROOTFS_SQUASHFS'));
  // A target without any VM formats is unaffected by asking for one.
  const router = 'CONFIG_TARGET_ROOTFS_SQUASHFS=y\n';
  assert.equal(applyImageOptions(router, { formats: ['vmdk'], boot: ['efi'] }), router);
});

test('applyImageOptions with an empty formats list disables every VM format', () => {
  const out = applyImageOptions(CONFIG, { formats: [] });
  assert.deepEqual(
    enabled(out).filter((s) => /ISO|QCOW2|VMDK/.test(s)),
    [],
  );
  assert.ok(enabled(out).includes('GRUB_IMAGES'));
});

test('resolvePackages passes packages through unless diff_packages is set', () => {
  assert.deepEqual(resolvePackages({ packages: ['-ppp', 'vim'], diff_packages: false }, ['ppp', 'luci'], []), [
    '-ppp',
    'vim',
  ]);
  assert.deepEqual(
    resolvePackages({ packages: ['luci', 'vim'], diff_packages: true }, ['ppp', 'luci'], ['kmod-a', '-kmod-b']),
    ['-kmod-a', '-ppp', 'luci', 'vim'],
  );
});

test('parseManifest reads name and version pairs', () => {
  assert.deepEqual(parseManifest('Building package index...\nbase-files - 1950~0c4c\nluci - 26.298\n\n'), {
    'base-files': '1950~0c4c',
    luci: '26.298',
  });
});

test('packageError explains apk and opkg failures', () => {
  const apk =
    'ERROR: unable to select packages:\n  nope (no such package):\n    required by: world[nope]\nmake[2]: *** Error 1\n';
  assert.equal(packageError(apk), 'Impossible package selection: nope (no such package) required by: world[nope]');
  const opkg = "Collected errors:\n * opkg_install_cmd: Cannot install package nope.\nUnknown package 'nope'.\n";
  assert.match(packageError(opkg) ?? '', /Cannot install package nope/);
  assert.equal(packageError('make: *** something else\n'), undefined);
});

test('clientId groups IPv6 by /64 and unwraps mapped IPv4', () => {
  assert.equal(clientId('203.0.113.7'), '203.0.113.7');
  assert.equal(clientId('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(clientId('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), clientId('2001:0db8:0001:0002::1'));
  assert.notEqual(clientId('2001:db8:1:2::1'), clientId('2001:db8:1:3::1'));
  assert.equal(clientId('::1'), '0:0:0:0::/64');
  // Where guessing is counted, a whole /48 is one client.
  assert.equal(clientId('2001:db8:1:2::1', 3), clientId('2001:db8:1:ffff::9', 3));
  assert.equal(clientId('2001:db8:1:2::1', 3), '2001:db8:1::/48');
  assert.notEqual(clientId('2001:db8:1:2::1', 3), clientId('2001:db8:2:2::1', 3));
  assert.equal(clientId('203.0.113.7', 3), '203.0.113.7');
});

test('run stops a command, and what it started, when asked to', async () => {
  const stop = new AbortController();
  const started = Date.now();
  setTimeout(() => stop.abort(), 100);
  const result = await run('sh', ['-c', 'sleep 30 & sleep 30'], {
    cwd: '/',
    env: { PATH: CLEAN_PATH },
    timeoutMs: 20_000,
    signal: stop.signal,
  });
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.code, null);
  assert.equal(result.timedOut, false);
  // Already aborted before it starts: it does not get to run.
  const never = await run('sh', ['-c', 'sleep 30'], { cwd: '/', env: { PATH: CLEAN_PATH }, timeoutMs: 20_000, signal: stop.signal });
  assert.equal(never.code, null);
});

test('writeInside never writes through a link', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fwgen-inside-'));
  try {
    const outside = path.join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'victim'), 'untouched');

    // A plain tree: the directories are made, the file is executable.
    const plain = path.join(dir, 'plain');
    await writeInside(plain, ['etc', 'uci-defaults', 'script'], 'one');
    assert.equal(readFileSync(path.join(plain, 'etc/uci-defaults/script'), 'utf8'), 'one');
    assert.equal(statSync(path.join(plain, 'etc/uci-defaults/script')).mode & 0o777, 0o755);
    await writeInside(plain, ['etc', 'uci-defaults', 'script'], 'two');
    assert.equal(readFileSync(path.join(plain, 'etc/uci-defaults/script'), 'utf8'), 'two');

    // The file itself is a link: the link is replaced, its target is left alone.
    const fileLink = path.join(dir, 'file-link');
    mkdirSync(path.join(fileLink, 'etc/uci-defaults'), { recursive: true });
    symlinkSync(path.join(outside, 'victim'), path.join(fileLink, 'etc/uci-defaults/script'));
    await writeInside(fileLink, ['etc', 'uci-defaults', 'script'], 'mine');
    assert.equal(readFileSync(path.join(outside, 'victim'), 'utf8'), 'untouched');
    assert.equal(readFileSync(path.join(fileLink, 'etc/uci-defaults/script'), 'utf8'), 'mine');

    // A directory on the way is a link: refused.
    const dirLink = path.join(dir, 'dir-link');
    mkdirSync(path.join(dirLink, 'etc'), { recursive: true });
    symlinkSync(outside, path.join(dirLink, 'etc/uci-defaults'));
    await assert.rejects(writeInside(dirLink, ['etc', 'uci-defaults', 'script'], 'x'), /other than a directory/);
    assert.deepEqual(readdirSync(outside), ['victim']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BuildQuota allows a fixed number of builds per sliding hour', () => {
  const quota = new BuildQuota(2);
  const t0 = 1_000_000;
  assert.equal(quota.retryAfter('a', t0), 0);
  quota.record('a', t0);
  quota.record('a', t0 + 60_000);
  assert.equal(quota.retryAfter('a', t0 + 120_000), 3600 - 120);
  assert.equal(quota.retryAfter('b', t0 + 120_000), 0);
  assert.equal(quota.retryAfter('a', t0 + 3_600_000), 0);
  quota.sweep(t0 + 2 * 3_600_000 + 60_000);
  assert.equal(quota.retryAfter('a', t0 + 2 * 3_600_000 + 60_000), 0);
});

test('compareVersions orders releases numerically', () => {
  assert.ok(compareVersions('25.12.2', '24.10.7') > 0);
  assert.ok(compareVersions('24.10.10', '24.10.9') > 0);
  assert.equal(compareVersions('24.10.0', '24.10.0'), 0);
});

test('loadConfig validates its input', () => {
  const ok = loadConfig({ FWGEN_DATA_DIR: '/srv/fwgen/data' });
  assert.equal(ok.port, 8787);
  assert.equal(ok.asuUrl, 'https://sysupgrade.immortalwrt.org');
  assert.equal(loadConfig({ FWGEN_DATA_DIR: '/srv/fwgen/data', FWGEN_ASU_URL: '' }).asuUrl, '');
  assert.equal(ok.githubActions, true);
  assert.equal(loadConfig({ FWGEN_DATA_DIR: '/srv/fwgen/data', FWGEN_GITHUB_ACTIONS: 'false' }).githubActions, false);
  assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/srv/my data' }), /characters make cannot handle/);
  assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_TOKENS: 'short' }), /at least 16/);
  assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_TOKEN_REQUIRED: 'true' }), /FWGEN_TOKENS is empty/);
  // The administration page: off unless a password is set; with it, tokens can be created later.
  assert.equal(ok.adminDigest, null);
  const digest = createHash('sha256').update('correct-horse-battery').digest();
  assert.deepEqual(loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_ADMIN_PASSWORD: 'correct-horse-battery' }).adminDigest, digest);
  assert.deepEqual(loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_ADMIN_PASSWORD: `sha256:${digest.toString('hex')}` }).adminDigest, digest);
  assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_ADMIN_PASSWORD: 'short' }), /at least 12/);
  assert.throws(
    () => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_TOKENS: 'same-secret-0123456789', FWGEN_ADMIN_PASSWORD: 'same-secret-0123456789' }),
    /must not be one of FWGEN_TOKENS/,
  );
  assert.equal(
    loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_TOKEN_REQUIRED: 'true', FWGEN_ADMIN_PASSWORD: 'correct-horse-battery' }).tokenRequired,
    true,
  );
  // The password travels in a header: one with a space or a non-ASCII character could never be sent.
  for (const unusable of ['correct horse battery', '一个很长很长的中文密码一二三']) {
    assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_ADMIN_PASSWORD: unusable }), /no spaces, no non-ASCII/);
  }
  assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_PORT: 'abc' }), /FWGEN_PORT/);
  assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_TRUST_PROXY: '2' }), /FWGEN_TRUST_PROXY/);
  assert.deepEqual(ok.upstreamUrls, ['https://downloads.immortalwrt.org']);
  assert.deepEqual(
    loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_UPSTREAM_URL: 'https://a.test/x/, https://b.test https://a.test/x' })
      .upstreamUrls,
    ['https://a.test/x', 'https://b.test'],
  );
  assert.throws(() => loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_UPSTREAM_URL: 'ftp://a.test' }), /FWGEN_UPSTREAM_URL/);
  assert.deepEqual(loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_TRUST_PROXY: 'loopback, 172.16.0.0/12' }).trustProxy, [
    'loopback',
    '172.16.0.0/12',
  ]);
  // "cloudflare" stands for the ranges Cloudflare's edge connects from.
  const behindCloudflare = loadConfig({ FWGEN_DATA_DIR: '/d', FWGEN_TRUST_PROXY: 'loopback,cloudflare' }).trustProxy;
  assert.equal(behindCloudflare[0], 'loopback');
  assert.ok(behindCloudflare.includes('173.245.48.0/20') && behindCloudflare.includes('2606:4700::/32'));
  // The range Cloudflare Workers call from is left out: see CLOUDFLARE_RANGES.
  assert.ok(!behindCloudflare.includes('2a06:98c0::/29'));
  assert.ok(!behindCloudflare.includes('cloudflare'));
});

const USIGN = 'RWSlbxYnTG1Ia0BvB+xd7YdP7QDQACljfpve7sx9KYq94QgIqtlljuME';
const PEM_BODY =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAETOwt83tzTFqyvjwimjuuvslR40t6XnROMwxZsC0iQAr2hHjuXX8qyhf5WaD2Hd897+Gc1/+4W4DMqroNp5w2Dg==';

test('usignKey names the key file after the fingerprint inside the key', () => {
  const key = usignKey(`untrusted comment: istore key\n${USIGN}\n`, 'x');
  assert.equal(key.fileName, 'a56f16274c6d486b');
  assert.equal(key.content, `untrusted comment: x\n${USIGN}\n`);
  assert.equal(usignKey(USIGN, 'x').fileName, 'a56f16274c6d486b');
  assert.throws(() => usignKey('not a key', 'x'), /usign/);
  assert.throws(() => usignKey(PEM_BODY, 'x'), /usign/);
});

test('pemKey accepts a PEM file or its bare body', () => {
  const pem = `-----BEGIN PUBLIC KEY-----\n${PEM_BODY.slice(0, 64)}\n${PEM_BODY.slice(64)}\n-----END PUBLIC KEY-----\n`;
  assert.equal(pemKey(pem, 'k.pem').content, pem);
  assert.equal(pemKey(PEM_BODY, 'k.pem').content, pem);
  assert.throws(() => pemKey('-----BEGIN PUBLIC KEY-----\n$(id)\n-----END PUBLIC KEY-----', 'k.pem'), /PEM/);
});

test('parsePackageFileName splits name and version', () => {
  assert.deepEqual(parsePackageFileName('luci-app-store-0.2.0-r3.apk'), { name: 'luci-app-store', version: '0.2.0-r3' });
  assert.deepEqual(parsePackageFileName('luci-lib-taskd-1.0.25.apk'), { name: 'luci-lib-taskd', version: '1.0.25' });
  assert.deepEqual(parsePackageFileName('luci-i18n-aurora-config-zh-cn-26.037.70024~95fddff.apk'), {
    name: 'luci-i18n-aurora-config-zh-cn',
    version: '26.037.70024~95fddff',
  });
  assert.deepEqual(parsePackageFileName('luci-app-store_0.2.1-r1_all.ipk'), { name: 'luci-app-store', version: '0.2.1-r1' });
  assert.equal(parsePackageFileName('install25.sh'), null);
  assert.equal(parsePackageFileName('../evil-1.0.apk'), null);
  assert.equal(parsePackageFileName('noversion.apk'), null);
});

test('parseOpkgIndex reads package names and versions', () => {
  const text =
    'Package: luci-app-store\nVersion: 0.2.1-r1\nDepends: libc\n\nPackage: taskd\nVersion: 1.0.3-2\n\nPackage: bad name\nVersion: 1\n';
  assert.deepEqual(parseOpkgIndex(text), { 'luci-app-store': '0.2.1-r1', taskd: '1.0.3-2' });
});

test('makeselfPayloadOffset finds the archive at the end of an installer', () => {
  const header = Buffer.from('#!/bin/sh\nlabel="x"\nfilesizes="100"\nexit 0\n');
  assert.equal(makeselfPayloadOffset(header, header.length + 100), header.length);
  assert.equal(makeselfPayloadOffset(header, 50), -1);
  assert.equal(makeselfPayloadOffset(Buffer.from('filesizes="100"\n'), 500), -1);
  assert.equal(makeselfPayloadOffset(Buffer.from('#!/bin/sh\necho hi\n'), 500), -1);
});

test('formatFor and expandUrl follow the release', () => {
  assert.equal(formatFor('24.10.7'), 'ipk');
  assert.equal(formatFor('25.12.0'), 'apk');
  assert.equal(
    expandUrl('https://x.test/{series}/{arch}/{target}-{subtarget}/{version}', {
      version: '25.12.2',
      target: 'x86/64',
      arch: 'x86_64',
    }),
    'https://x.test/25.12/x86_64/x86-64/25.12.2',
  );
});

test('parseSources validates a sources file', () => {
  const sources = parseSources({
    sources: [
      {
        id: 'istore',
        type: 'feed',
        format: 'ipk',
        url: 'https://istore.test/repo/all/store/Packages.gz',
        key: USIGN,
        featured: ['luci-app-store', { name: 'taskd', title: { zh: '任务' } }],
      },
      { id: 'nikki', type: 'feed', format: 'apk', series: ['25.12'], url: 'https://n.test/{arch}/nikki/', key: PEM_BODY },
      {
        id: 'loose',
        type: 'files',
        format: 'apk',
        architectures: ['x86_64'],
        files: ['https://f.test/a-1.0.apk', { url: 'https://f.test/b.run', sha256: 'a'.repeat(64), unpack: true }],
      },
    ],
  });
  assert.equal(sources.length, 3);
  const [istore, nikki, loose] = sources;
  assert.ok(istore?.type === 'feed' && nikki?.type === 'feed' && loose?.type === 'files');
  assert.equal(istore.url, 'https://istore.test/repo/all/store');
  assert.equal(istore.key.fileName, 'a56f16274c6d486b');
  assert.deepEqual(istore.featured, [
    { name: 'luci-app-store', title: { zh: 'luci-app-store', en: 'luci-app-store' } },
    { name: 'taskd', title: { zh: '任务', en: '任务' } },
  ]);
  assert.equal(nikki.url, 'https://n.test/{arch}/nikki');
  assert.equal(nikki.key.fileName, 'fwgen-nikki.pem');
  assert.deepEqual(loose.files, [
    { url: 'https://f.test/a-1.0.apk', sha256: undefined, unpack: false },
    { url: 'https://f.test/b.run', sha256: 'a'.repeat(64), unpack: true },
  ]);

  const bad = (source: object, pattern: RegExp) => assert.throws(() => parseSources({ sources: [source] }), pattern);
  const feed = { id: 'x', type: 'feed', format: 'ipk', url: 'https://x.test/f', key: USIGN };
  bad({ ...feed, id: 'Bad-Id' }, /sources\[0\]\.id/);
  bad({ ...feed, format: 'deb' }, /format/);
  bad({ ...feed, key: undefined }, /feeds must be signed/);
  bad({ ...feed, key: PEM_BODY }, /usign/);
  bad({ ...feed, url: 'https://x.test/f\nsrc/gz evil https://evil.test' }, /url/);
  bad({ ...feed, url: 'https://x.test/{nope}' }, /unknown placeholder/);
  bad({ ...feed, url: 'file:///etc' }, /url/);
  bad({ ...feed, series: ['25.12.2'] }, /series/);
  bad({ ...feed, featured: [{ name: 'a b' }] }, /featured/);
  bad({ ...feed, type: 'git' }, /type/);
  bad({ id: 'x', type: 'files', format: 'apk', files: [] }, /files/);
  bad({ id: 'x', type: 'files', format: 'apk', files: [{ url: 'https://f.test/a.apk', sha256: 'zz' }] }, /sha256/);
  assert.throws(() => parseSources({ sources: [feed, feed] }), /used twice/);
  assert.throws(() => parseSources([]), /JSON object/);
});

test('versions: releases, release-branch snapshots and the development snapshot', () => {
  for (const v of ['25.12.2', '25.12-SNAPSHOT', 'SNAPSHOT']) assert.ok(isVersion(v), v);
  for (const v of ['25.12', 'snapshot', '25.12.2-SNAPSHOT', '../SNAPSHOT', 'SNAPSHOT/..', '']) assert.ok(!isVersion(v), v);
  assert.equal(releasePath('25.12.2'), 'releases/25.12.2');
  assert.equal(releasePath('25.12-SNAPSHOT'), 'releases/25.12-SNAPSHOT');
  assert.equal(releasePath('SNAPSHOT'), 'snapshots');
  assert.equal(seriesOf('25.12.2'), '25.12');
  assert.equal(seriesOf('24.10-SNAPSHOT'), '24.10');
  assert.equal(seriesOf('SNAPSHOT'), 'snapshot');
  assert.equal(formatFor('24.10-SNAPSHOT'), 'ipk');
  assert.equal(formatFor('25.12-SNAPSHOT'), 'apk');
  assert.equal(formatFor('SNAPSHOT'), 'apk');
  assert.equal(formatFor('26.4.0'), 'apk');
});

test('SignatureVerifier refuses signatures it cannot vouch for', () => {
  const verifier = new SignatureVerifier(['RWQ/2QEfNAtQ3csOLH+4IytQyH3e+wOAn0rLo0iTGG5f7FTw/hfzfwVM']);
  const fromKey = (id: string) =>
    `untrusted comment: x\n${Buffer.concat([Buffer.from('Ed'), Buffer.from(id, 'hex'), Buffer.alloc(64)]).toString('base64')}\n`;
  assert.equal(verifier.check(Buffer.from('m'), fromKey('3fd9011f340b50dd')), 'the signature does not match');
  assert.match(verifier.check(Buffer.from('m'), fromKey('0000000000000000')) ?? '', /does not know \(0000000000000000\)/);
  assert.equal(verifier.check(Buffer.from('m'), 'garbage'), 'the signature file is malformed');
  assert.throws(() => new SignatureVerifier(['not a key']), /usign/);
});

test('chownFilter is a well-formed program for the architectures it knows', () => {
  for (const arch of ['x64', 'arm64']) {
    const program = chownFilter(arch, 1000, 1000)!;
    assert.equal(program.length % 8, 0);
    const count = program.length / 8;
    for (let i = 0; i < count; i++) {
      const code = program.readUInt16LE(i * 8);
      assert.ok([0x20, 0x15, 0x06].includes(code));
      // Every jump lands inside the program.
      if (code === 0x15) {
        assert.ok(i + 1 + program.readUInt8(i * 8 + 2) < count);
        assert.ok(i + 1 + program.readUInt8(i * 8 + 3) < count);
      }
    }
    // It ends by returning: deny (EPERM), then allow.
    assert.equal(program.readUInt32LE((count - 2) * 8 + 4), 0x00050001);
    assert.equal(program.readUInt32LE((count - 1) * 8 + 4), 0x7fff0000);
  }
  assert.equal(chownFilter('riscv64', 0, 0), undefined);
});

test('parseTokens validates a tokens file', () => {
  const tokens = parseTokens({
    tokens: [
      { name: 'alice', token: 'alice-token-0123456789', builds_per_hour: 3, files: true, expires: '2030-01-01' },
      { name: 'bob', sha256: 'a'.repeat(64) },
    ],
  });
  assert.equal(tokens[0]?.buildsPerHour, 3);
  assert.equal(tokens[0]?.files, true);
  // A bare date means the token works through the end of that day.
  assert.equal(tokens[0]?.expires, Date.parse('2030-01-02T00:00:00Z'));
  assert.equal(tokens[1]?.files, false);
  assert.equal(tokens[1]?.buildsPerHour, undefined);
  const bad = (entry: object, pattern: RegExp) => assert.throws(() => parseTokens({ tokens: [entry] }), pattern);
  bad({ token: 'alice-token-0123456789' }, /name/);
  bad({ name: 'x', token: 'short' }, /at least 16/);
  bad({ name: 'x' }, /exactly one/);
  bad({ name: 'x', token: 'alice-token-0123456789', sha256: 'a'.repeat(64) }, /exactly one/);
  bad({ name: 'x', sha256: 'zz' }, /sha256/);
  bad({ name: 'x', token: 'alice-token-0123456789', builds_per_hour: 0 }, /builds_per_hour/);
  bad({ name: 'x', token: 'alice-token-0123456789', expires: 'soon' }, /expires/);
  bad({ name: 'x', token: 'alice-token-0123456789', files: 'yes' }, /files/);
  assert.throws(() => parseTokens({ tokens: [{ name: 'x', sha256: 'a'.repeat(64) }, { name: 'x', sha256: 'b'.repeat(64) }] }), /used twice/);
  assert.throws(() => parseTokens([]), /tokens/);
});

test('parseTokenSpec validates what the administrator asks for', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  assert.deepEqual(parseTokenSpec({ name: ' alice ' }, now), { name: 'alice', files: false });
  assert.deepEqual(parseTokenSpec({ name: 'bob', builds_per_hour: 5, files: true, expires: '2027-01-01' }, now), {
    name: 'bob',
    buildsPerHour: 5,
    files: true,
    expires: Date.parse('2027-01-02T00:00:00Z'),
  });
  // null means "no limit" and "never", the same as leaving the field out.
  assert.deepEqual(parseTokenSpec({ name: 'c', builds_per_hour: null, expires: null }, now), { name: 'c', files: false });
  const bad = (body: unknown, pattern: RegExp) =>
    assert.throws(() => parseTokenSpec(body, now), (err: unknown) => err instanceof HttpError && err.status === 400 && pattern.test(err.message));
  bad(null, /JSON object/);
  bad({}, /name/);
  bad({ name: '../x' }, /name/);
  bad({ name: 'x'.repeat(65) }, /name/);
  bad({ name: 'a', builds_per_hour: 0 }, /builds_per_hour/);
  bad({ name: 'a', builds_per_hour: 1.5 }, /builds_per_hour/);
  bad({ name: 'a', files: 'yes' }, /files/);
  bad({ name: 'a', expires: 'soon' }, /expires/);
  bad({ name: 'a', expires: '2026-12-09' }, /in the future/);
  // A full timestamp is taken as it is.
  assert.equal(parseTokenSpec({ name: 'd', expires: '2027-01-01T08:00:00Z' }, now).expires, Date.parse('2027-01-01T08:00:00Z'));
});

test('ManagedTokens keeps only hashes, and survives a restart', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fwgen-tokens-'));
  const file = path.join(dir, 'tokens.json');
  const log = { info() {}, error() {} };
  try {
    const managed = new ManagedTokens(file);
    const store = new TokenStore(['env-token-0123456789'], '', log, managed);
    assert.deepEqual(managed.list(), []);
    const now = Date.parse('2026-12-11T10:00:30Z');
    const { token, entry } = managed.create({ name: 'alice', buildsPerHour: 3, files: true, expires: Date.now() + 3_600_000 }, new Set(['env-1']), now);
    assert.match(token, /^[0-9a-f]{48}$/);
    assert.match(entry.id, /^[0-9a-f]{16}$/);
    assert.equal(entry.created, '2026-12-11T10:00:30.000Z');
    assert.deepEqual(store.lookup(token), { name: 'alice', buildsPerHour: 3, files: true });
    assert.equal(store.lookup('f'.repeat(48)), undefined);

    // On disk: the hash, never the token; readable by the server only.
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(token));
    assert.ok(text.includes(createHash('sha256').update(token).digest('hex')));
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

    // Names are unique, also against the tokens from the configuration.
    const taken = (name: string) =>
      assert.throws(() => managed.create({ name, files: false }, new Set(['env-1'])), (err: unknown) => err instanceof HttpError && err.status === 409);
    taken('alice');
    taken('env-1');

    // Using a token is noted, to the minute.
    assert.equal(managed.list()[0]?.last_used?.slice(0, 16), new Date().toISOString().slice(0, 16));
    managed.flush();

    assert.equal(managed.setDisabled(entry.id, true)?.disabled, true);
    mkdirSync(`${file}.tmp`);
    assert.throws(() => managed.setDisabled(entry.id, false));
    assert.throws(() => managed.create({ name: 'failed', files: false }, new Set()));
    assert.throws(() => managed.remove(entry.id));
    assert.equal(managed.list().length, 1);
    assert.equal(managed.list()[0]?.disabled, true);
    rmSync(`${file}.tmp`, { recursive: true });
    assert.equal(store.lookup(token), undefined);
    assert.equal(managed.setDisabled('0'.repeat(16), true), undefined);

    // A new process reads the same tokens back.
    const again = new ManagedTokens(file);
    assert.equal(again.list()[0]?.disabled, true);
    assert.ok(again.list()[0]?.last_used);
    again.setDisabled(entry.id, false);
    assert.equal(new TokenStore([], '', log, again).lookup(token)?.name, 'alice');
    assert.equal(new TokenStore([], '', log, again).empty, false);

    assert.equal(again.remove(entry.id)?.name, 'alice');
    assert.equal(again.remove(entry.id), undefined);
    assert.equal(new TokenStore([], '', log, new ManagedTokens(file)).empty, true);

    // An expired token no longer signs in, but is still listed.
    const brief = again.create({ name: 'brief', files: false, expires: Date.now() - 1 }, new Set());
    assert.equal(new TokenStore([], '', log, again).lookup(brief.token), undefined);
    assert.equal(again.list().length, 1);

    // A file that cannot be understood stops the server rather than dropping every token.
    writeFileSync(file, '{ not json');
    assert.throws(() => new ManagedTokens(file), /cannot be read/);
    writeFileSync(file, JSON.stringify({ tokens: [{ id: 'x', name: 'a' }] }));
    assert.throws(() => new ManagedTokens(file), /tokens\[0\] is not a valid entry/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TokenStore lists the tokens that come from the configuration', () => {
  const store = new TokenStore(['env-token-0123456789'], '', { info() {}, error() {} });
  assert.deepEqual(store.configured(), [{ name: 'env-1', source: 'env', files: true }]);
});

test('FailureLimiter makes a client wait after repeated failures', () => {
  const limiter = new FailureLimiter(3, 60_000);
  assert.equal(limiter.retryAfter('a', 0), 0);
  limiter.fail('a', 0);
  limiter.fail('a', 10_000);
  assert.equal(limiter.retryAfter('a', 20_000), 0);
  limiter.fail('a', 20_000);
  // Until the oldest failure is a minute old.
  assert.equal(limiter.retryAfter('a', 20_000), 40);
  assert.equal(limiter.retryAfter('b', 20_000), 0);
  assert.equal(limiter.retryAfter('a', 60_000), 0);
  limiter.fail('a', 60_000);
  assert.equal(limiter.retryAfter('a', 60_000), 10);
});

test('BuildQuota takes a per-client limit', () => {
  const quota = new BuildQuota(1);
  quota.record('t', 1000);
  assert.ok(quota.retryAfter('t', 2000) > 0);
  assert.equal(quota.retryAfter('t', 2000, 2), 0);
  quota.record('t', 2000);
  assert.ok(quota.retryAfter('t', 3000, 2) > 0);
});

test('Stats counts outcomes per day and per device', () => {
  const stats = new Stats('/nonexistent');
  const day = new Date('2026-12-11T10:00:00Z');
  stats.finished(true, '25.12.2 x86/64 generic', 40, day);
  stats.finished(false, '25.12.2 x86/64 generic', 20, day);
  stats.finished(true, '24.10.7 a/b c', 30, new Date('2026-12-12T10:00:00Z'));
  stats.count('cached', day);
  const report = stats.report() as { totals: Record<string, number>; days: Record<string, { built: number }>; top_devices: object[] };
  assert.equal(report.totals.built, 2);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.totals.cached, 1);
  assert.equal(report.totals.average_build_seconds, 30);
  assert.equal(report.days['2026-12-11']?.built, 1);
  assert.deepEqual(report.top_devices[0], { device: '25.12.2 x86/64 generic', builds: 2 });
});

// ---------------------------------------------------------------- package sizes

test('an opkg index gives sizes, dependencies and what a package stands in for', () => {
  const text = [
    'Package: dnsmasq-full\nVersion: 2.90-r1\nDepends: libc, libubus20250102, kmod-ipt-ipset (>= 6.6)\nProvides: dnsmasq\nSize: 215000\nInstalled-Size: 400000',
    'Package: no-size\nVersion: 1',
    'Package: bad name!\nSize: 5',
    'Package: plain\nSize: 12',
  ].join('\n\n');
  const details = parseOpkgDetails(text);
  assert.deepEqual(Object.keys(details), ['dnsmasq-full', 'plain']);
  assert.deepEqual(details['dnsmasq-full'], {
    size: 215000,
    depends: ['libc', 'libubus20250102', 'kmod-ipt-ipset'],
    provides: ['dnsmasq'],
  });
  assert.deepEqual(details['plain'], { size: 12, depends: [], provides: [] });
});

test('an apk index is read in both its plain and its compressed form', () => {
  const packages = [
    { name: 'dockerd', size: 29_135_642, depends: ['libc', 'containerd', 'kmod-veth=6.12.1-r1', '!docker-old'], provides: ['dockerd-any'] },
    { name: 'containerd', size: 400_000_000, depends: ['runc>=1.3'] },
    { name: 'dnsmasq-full', size: 215_512, provides: ['dnsmasq=2.90', 'dnsmasq-full-any'] },
    { name: 'x'.repeat(300), size: 1 },
  ];
  for (const compressed of [true, false]) {
    const details = parseApkDetails(makeAdb(packages, compressed));
    assert.deepEqual(details['dockerd'], {
      size: 29_135_642,
      depends: ['libc', 'containerd', 'kmod-veth'],
      provides: ['dockerd-any'],
    });
    // Too large for an inline integer: stored apart and referred to.
    assert.equal(details['containerd']!.size, 400_000_000);
    assert.deepEqual(details['containerd']!.depends, ['runc']);
    assert.deepEqual(details['dnsmasq-full']!.provides, ['dnsmasq', 'dnsmasq-full-any']);
    assert.equal(details['x'.repeat(300)]!.size, 1);
  }
});

test('something that is not an apk index is refused rather than misread', () => {
  const good = makeAdb([{ name: 'vim', size: 5, depends: ['libc'] }], false);
  assert.throws(() => parseApkDetails(Buffer.from('<html>not found</html>')), /cannot read the apk index/);
  assert.throws(() => parseApkDetails(Buffer.alloc(0)), /cannot read the apk index/);
  assert.throws(() => parseApkDetails(Buffer.from('ADBdgarbage that does not inflate')), /./);
  assert.throws(() => parseApkDetails(good.subarray(0, good.length - 24)), /cannot read the apk index/);
  // Every offset pointing past the end: an error, never a read outside the buffer.
  const wild = Buffer.from(good);
  wild.writeUInt32LE(0xe0ffffff, 16);
  assert.throws(() => parseApkDetails(wild), /cannot read the apk index/);
});

test('the size index sent to the page keeps the first index a name appears in', () => {
  const index = toSizeIndex([
    { vim: { size: 10, depends: ['libc', 'libncurses6'], provides: ['vi', 'vim-any'] } },
    { vim: { size: 99, depends: [], provides: [] }, 'vim-full': { size: 30, depends: ['libc'], provides: ['vi'] } },
  ]);
  assert.deepEqual({ ...index.packages }, { vim: [10, 'libncurses6'], 'vim-full': [30, ''] });
  assert.deepEqual({ ...index.provides }, { vi: 'vim vim-full' });
  assert.equal(relationName('libfoo (>= 1.2)'), 'libfoo');
  assert.equal(relationName('libfoo>=1.2'), 'libfoo');
  assert.equal(relationName('!libfoo'), '');
  assert.equal(relationName('so:libc.so.6'), '');
});
