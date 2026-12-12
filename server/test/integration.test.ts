// End-to-end tests of the HTTP API against a fake download server and a fake
// ImageBuilder, so the whole pipeline (download, verify, extract, make, store)
// runs for real without the network. Needs make, tar and zstd: Linux only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { type App, createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { ImagebuilderCache } from '../src/imagebuilder.ts';
import { checkArchive } from '../src/limits.ts';
import { Upstream } from '../src/upstream.ts';
import { makeAdb } from './adb.ts';

const UPSTREAM = 'https://upstream.test';
const TOKEN = 'integration-test-token';
const VERSION = '25.12.2';
const IB_NAME = `fake-imagebuilder-${VERSION}-fake-generic.Linux-x86_64.tar.zst`;

// A stand-in ImageBuilder: `make manifest` and `make image` behave like the
// real thing as far as the server can tell, and record what they were given.
const FAKE_MAKEFILE = `
BIN_DIR ?= bin
manifest:
	@case " $(PACKAGES) " in *" badpkg "*) \\
	  echo "ERROR: unable to select packages:" >&2; \\
	  echo "  badpkg (no such package):" >&2; \\
	  echo "    required by: world[badpkg]" >&2; exit 1;; esac
	@echo "base-files - 1.0"
	@for p in $(PACKAGES); do case $$p in -*) ;; *) echo "$$p - 2.0";; esac; done
image:
	@case " $(PACKAGES) " in *" slowpkg "*) sleep 3;; esac
	@case " $(PACKAGES) " in *" bigpkg "*) echo "image is too big" >&2; exit 1;; esac
	@mkdir -p $(BIN_DIR)
	@case " $(PACKAGES) " in *" lockdir "*) mkdir -p $(BIN_DIR)/locked/inner; chmod 000 $(BIN_DIR)/locked; echo "gave up" >&2; exit 1;; esac
	@case " $(PACKAGES) " in *" linkdl "*) rm -rf dl; ln -s /tmp/fwgen-linkdl-victim dl;; esac
	@echo "Building images for $(PROFILE)"
	@printf 'firmware %s rootfs=%s' "$(PROFILE)" "$(ROOTFS_PARTSIZE)" > $(BIN_DIR)/fake-$(PROFILE)-squashfs-sysupgrade.bin
	@echo "$(PACKAGES)" > $(BIN_DIR)/packages.txt
	@grep -c '^CONFIG_VMDK_IMAGES=y' .config > $(BIN_DIR)/vmdk.txt || true
	@cat repositories > $(BIN_DIR)/repositories.txt
	@ls packages > $(BIN_DIR)/packages-dir.txt 2>/dev/null || true
	@ls keys > $(BIN_DIR)/keys-dir.txt 2>/dev/null || true
	@env > $(BIN_DIR)/env.txt
	@pwd > $(BIN_DIR)/pwd.txt
	@ls / > $(BIN_DIR)/root.txt
	@ls -A /tmp > $(BIN_DIR)/tmp.txt
	@ps -e -o comm= 2>/dev/null | sort -u > $(BIN_DIR)/ps.txt || true
	@case " $(PACKAGES) " in *" probe "*) \
	  (echo tampered > Makefile.new && mv Makefile.new tampered-marker && echo ok) > $(BIN_DIR)/probe-write.txt 2>&1; \
	  ln -s /etc/hostname $(BIN_DIR)/leak.txt; \
	  (chown 0:0 $(BIN_DIR)/pwd.txt 2>&1; true) > $(BIN_DIR)/probe-chown.txt;; esac
	@ls > $(BIN_DIR)/ib-dir.txt
	@if [ -n "$(FILES)" ]; then (cd $(FILES) && find . -type f -exec stat -c '%a %n' {} + | sort) > $(BIN_DIR)/files.txt; \\
	  cat $(FILES)/etc/uci-defaults/99-fwgen-defaults > $(BIN_DIR)/defaults.txt 2>/dev/null || true; fi
	@printf '{"profiles":{"%s":{"images":[{"name":"fake-%s-squashfs-sysupgrade.bin","type":"sysupgrade","filesystem":"squashfs","sha256":"abc"}],"titles":[{"vendor":"Fake","model":"Router"}]}},"target":"fake/generic","version_code":"r1-abc","version_number":"${VERSION}"}' "$(PROFILE)" "$(PROFILE)" > $(BIN_DIR)/profiles.json
`;

const skip = process.platform !== 'linux';
const SANDBOX = process.env.FWGEN_TEST_SANDBOX ?? 'on';

interface Fixture {
  dataDir: string;
  archive: Buffer;
  fetches: string[];
  fetch: typeof fetch;
  /** Responses for URLs outside the fake download server, by full URL. */
  extra: Record<string, () => Response>;
}

function makeFixture(): Fixture {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'fwgen-test-'));
  const src = path.join(dataDir, 'src', 'fake-imagebuilder');
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, 'Makefile'), FAKE_MAKEFILE);
  writeFileSync(path.join(src, '.config'), 'CONFIG_TARGET_ROOTFS_SQUASHFS=y\nCONFIG_VMDK_IMAGES=y\n');
  writeFileSync(
    path.join(src, 'repositories'),
    'https://downloads.immortalwrt.org/releases/25.12.2/packages/fake/base/packages.adb\n',
  );
  const archivePath = path.join(dataDir, 'src', IB_NAME);
  execFileSync('tar', ['--zstd', '-cf', archivePath, '-C', path.join(dataDir, 'src'), 'fake-imagebuilder']);
  const archive = readFileSync(archivePath);
  const sha = createHash('sha256').update(archive).digest('hex');

  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const files: Record<string, () => Response> = {
    '/.versions.json': () => json({ stable_version: VERSION, versions_list: [VERSION, '24.10.7', '23.05.4'] }),
    [`/releases/${VERSION}/.overview.json`]: () =>
      json({
        release: VERSION,
        profiles: [{ id: 'fake_router', target: 'fake/generic', titles: [{ vendor: 'Fake', model: 'Router' }] }],
      }),
    [`/releases/${VERSION}/targets/fake/generic/profiles.json`]: () =>
      json({
        arch_packages: 'fake_arch',
        default_packages: ['base-files', 'dnsmasq'],
        linux_kernel: { version: '6.12.1', release: '1', vermagic: 'abcdef' },
        profiles: { fake_router: { device_packages: ['kmod-fake'], images: [], titles: [] } },
        target: 'fake/generic',
        version_code: 'r1-abc',
        version_number: VERSION,
      }),
    [`/releases/${VERSION}/packages/fake_arch/base/index.json`]: () => json({ packages: { vim: '9.1', luci: '26.1' } }),
    [`/releases/${VERSION}/targets/fake/generic/kmods/6.12.1-1-abcdef/index.json`]: () =>
      json({ packages: { 'kmod-fake': '6.12.1-r1' } }),
    [`/releases/${VERSION}/targets/fake/generic/sha256sums`]: () =>
      new Response(`${'0'.repeat(64)} *profiles.json\n${sha} *${IB_NAME}\n`, { status: 200 }),
    [`/releases/${VERSION}/targets/fake/generic/${IB_NAME}`]: () => new Response(new Uint8Array(archive), { status: 200 }),
  };

  const fetches: string[] = [];
  const extra: Record<string, () => Response> = {};
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (extra[url]) return extra[url]();
    if (!url.startsWith(UPSTREAM)) return new Response('not found', { status: 404 });
    const key = url.slice(UPSTREAM.length);
    fetches.push(key);
    const file = files[key];
    return file ? file() : new Response('not found', { status: 404 });
  }) as typeof fetch;

  return { dataDir, archive, fetches, fetch: fakeFetch, extra };
}

function makeApp(fx: Fixture, env: Record<string, string> = {}): App {
  const cfg = loadConfig({
    FWGEN_DATA_DIR: path.join(fx.dataDir, 'data'),
    FWGEN_UPSTREAM_URL: UPSTREAM,
    FWGEN_TOKENS: TOKEN,
    FWGEN_ALLOW_FILES: 'true',
    FWGEN_BUILDS_PER_HOUR: '1000',
    FWGEN_MAX_PENDING_PER_CLIENT: '1000',
    FWGEN_REQUESTS_PER_MINUTE: '1000000',
    FWGEN_VERIFY_SIGNATURES: 'false',
    FWGEN_CONCURRENCY: '1',
    FWGEN_SANDBOX: SANDBOX,
    ...env,
  });
  return createApp(cfg, fx.fetch, false);
}

const REQUEST = { version: VERSION, target: 'fake/generic', profile: 'fake_router' };

interface Reply {
  status: number;
  body: Record<string, any>;
  headers: Record<string, unknown>;
}

async function call(app: App, method: 'GET' | 'POST', url: string, payload?: unknown, token?: string): Promise<Reply> {
  const res = await app.server.inject({
    method,
    url,
    payload: payload as object | undefined,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  let body: Record<string, any> = {};
  try {
    body = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, body, headers: res.headers };
}

async function waitFor(app: App, hash: string, token?: string): Promise<Reply> {
  for (let i = 0; i < 300; i++) {
    const res = await call(app, 'GET', `/api/v1/build/${hash}`, undefined, token);
    if (res.status !== 202) return res;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('build did not finish');
}

async function build(app: App, extra: object, token?: string): Promise<Reply> {
  const posted = await call(app, 'POST', '/api/v1/build', { ...REQUEST, ...extra }, token);
  if (posted.status !== 202) return posted;
  return waitFor(app, posted.body.request_hash, token);
}

async function artifact(app: App, hash: string, name: string): Promise<string> {
  const res = await app.server.inject({ method: 'GET', url: `/store/${hash}/${name}` });
  assert.equal(res.statusCode, 200, `${name}: ${res.body}`);
  return res.body;
}

describe('fwgen API', { skip }, () => {
  let fx: Fixture;
  let app: App;

  before(async () => {
    fx = makeFixture();
    app = makeApp(fx);
    await app.init();
  });

  after(async () => {
    await app.shutdown();
    rmSync(fx.dataDir, { recursive: true, force: true });
  });

  test('overview lists supported versions and server limits', async () => {
    const res = await call(app, 'GET', '/api/v1/overview');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.versions, [VERSION, '24.10.7']);
    assert.equal(res.body.default_version, VERSION);
    assert.equal(res.body.server.trusted, false);
    assert.equal(res.body.server.allow_files, true);
    assert.deepEqual(res.body.server.queue, { pending: 0, running: 0, max_pending: 20 });
    assert.equal((await call(app, 'GET', '/api/v1/overview', undefined, TOKEN)).body.server.trusted, true);
    assert.equal((await call(app, 'GET', '/api/v1/overview', undefined, 'wrong-token-wrong-token')).body.server.trusted, false);
  });

  test('metadata is proxied and package indexes are merged', async () => {
    const overview = await call(app, 'GET', `/api/v1/meta/${VERSION}/overview`);
    assert.equal(overview.body.profiles[0].id, 'fake_router');
    const profiles = await call(app, 'GET', `/api/v1/meta/${VERSION}/fake/generic/profiles`);
    assert.equal(profiles.body.arch_packages, 'fake_arch');
    const packages = await call(app, 'GET', `/api/v1/meta/${VERSION}/fake/generic/packages`);
    assert.deepEqual(packages.body, {
      architecture: 'fake_arch',
      packages: { vim: '9.1', luci: '26.1', 'kmod-fake': '6.12.1-r1' },
    });
  });

  test('metadata requests for unknown versions and targets never reach upstream', async () => {
    const before = fx.fetches.length;
    assert.equal((await call(app, 'GET', '/api/v1/meta/23.05.4/overview')).status, 400);
    assert.equal((await call(app, 'GET', `/api/v1/meta/${VERSION}/nope/generic/profiles`)).status, 400);
    assert.equal((await call(app, 'GET', `/api/v1/meta/${VERSION}/..%2f../generic/profiles`)).status, 400);
    assert.equal(fx.fetches.length, before);
  });

  test('a build runs to completion and its artifacts can be downloaded', async () => {
    const res = await build(app, {
      packages: ['vim', '-dnsmasq'],
      defaults: "#!/bin/sh\nuci set network.lan.ipaddr='10.0.0.1'\n",
      rootfs_size_mb: 512,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.detail, 'done');
    assert.equal(res.body.imagebuilder_status, 'done');
    assert.equal(res.body.id, 'fake_router');
    assert.equal(res.body.version_code, 'r1-abc');
    assert.deepEqual(res.body.titles, [{ vendor: 'Fake', model: 'Router' }]);
    assert.deepEqual(res.body.manifest, { 'base-files': '1.0', vim: '2.0' });
    assert.equal(res.body.images.length, 1);
    assert.equal(res.body.images[0].name, 'fake-fake_router-squashfs-sysupgrade.bin');
    assert.equal(res.body.images[0].size, 'firmware fake_router rootfs=512'.length);
    assert.ok(Date.parse(res.body.expires_at) > Date.now());
    assert.match(res.body.stdout, /Building images for fake_router/);
    // The first-boot script is not echoed back, and the command is shown without server paths.
    assert.ok(!JSON.stringify(res.body.build_cmd).includes(fx.dataDir));
    assert.ok(!JSON.stringify(res.body).includes('10.0.0.1'));

    const hash = res.body.bin_dir;
    assert.equal(await artifact(app, hash, res.body.images[0].name), 'firmware fake_router rootfs=512');
    assert.equal((await artifact(app, hash, 'packages.txt')).trim(), '-dnsmasq vim');
    assert.equal(await artifact(app, hash, 'defaults.txt'), "#!/bin/sh\nuci set network.lan.ipaddr='10.0.0.1'\n");
    assert.match(await artifact(app, hash, 'files.txt'), /^755 \.\/etc\/uci-defaults\/99-fwgen-defaults$/m);
    // VM formats are off unless asked for.
    assert.equal((await artifact(app, hash, 'vmdk.txt')).trim(), '0');
    // Packages come from the configured mirror.
    assert.match(await artifact(app, hash, 'repositories.txt'), /^https:\/\/upstream\.test\/releases/);
  });

  test('the build environment contains nothing from the server environment', async () => {
    process.env.FWGEN_TEST_SECRET = 'leak-canary';
    try {
      const res = await build(app, { packages: ['envcheck'] });
      assert.equal(res.status, 200);
      const env = await artifact(app, res.body.bin_dir, 'env.txt');
      assert.ok(!env.includes('leak-canary'));
      assert.ok(!env.includes(TOKEN));
      assert.match(env, /^PATH=\/usr\/local\/sbin:/m);
    } finally {
      delete process.env.FWGEN_TEST_SECRET;
    }
  });

  test('an identical request reuses the finished build', async () => {
    const first = await build(app, { packages: ['luci'] });
    const downloads = fx.fetches.filter((u) => u.endsWith(IB_NAME)).length;
    const again = await call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: ['luci', 'luci'] });
    assert.equal(again.status, 200);
    assert.equal(again.body.request_hash, first.body.request_hash);
    assert.equal(again.body.build_at, first.body.build_at);
    assert.equal(downloads, 1, 'the ImageBuilder is downloaded once');
  });

  test('requested VM formats are enabled', async () => {
    const res = await build(app, { image: { formats: ['vmdk'] } });
    assert.equal(res.status, 200);
    assert.equal((await artifact(app, res.body.bin_dir, 'vmdk.txt')).trim(), '1');
  });

  test('diff_packages removes default packages that were not listed', async () => {
    const res = await build(app, { packages: ['base-files', 'vim'], diff_packages: true });
    assert.equal(res.status, 200);
    assert.equal((await artifact(app, res.body.bin_dir, 'packages.txt')).trim(), '-dnsmasq -kmod-fake base-files vim');
  });

  test('a failed build reports why, and can be retried', async () => {
    const res = await build(app, { packages: ['badpkg'] });
    assert.equal(res.status, 500);
    assert.equal(res.body.imagebuilder_status, 'failed');
    assert.equal(res.body.detail, 'Impossible package selection: badpkg (no such package) required by: world[badpkg]');
    assert.match(res.body.stderr, /unable to select packages/);
    assert.ok(res.body.request_hash);

    const retry = await call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: ['badpkg'] });
    assert.equal(retry.status, 202);
    assert.equal(retry.body.request_hash, res.body.request_hash);
    assert.equal((await waitFor(app, retry.body.request_hash)).status, 500);
  });

  test('an oversized image is reported as such', async () => {
    const res = await build(app, { packages: ['bigpkg'] });
    assert.equal(res.status, 500);
    assert.match(res.body.detail, /does not fit/);
  });

  test('invalid requests are rejected before anything is queued', async () => {
    const post = (body: object) => call(app, 'POST', '/api/v1/build', body);
    assert.equal((await post({ ...REQUEST, packages: ['a;b'] })).status, 400);
    assert.equal((await post({ ...REQUEST, profile: 'nope' })).body.detail, 'Unsupported profile: nope');
    // Names every object has are not profiles.
    for (const inherited of ['constructor', 'toString', '__proto__']) {
      assert.equal((await post({ ...REQUEST, profile: inherited })).status, 400, inherited);
    }
    assert.equal((await post({ ...REQUEST, version: '23.05.4' })).body.detail, 'Unsupported version: 23.05.4');
    assert.equal((await post({ ...REQUEST, target: 'nope/generic' })).status, 400);
    assert.equal((await post({ ...REQUEST, repositories: { x: 'https://example.org' } })).status, 400);
    assert.equal((await post({ ...REQUEST, rootfs_size_mb: 999999 })).status, 400);
    assert.equal((await call(app, 'POST', '/api/v1/build', { ...REQUEST }, 'wrong-token-wrong-token')).status, 401);
    assert.equal((await call(app, 'GET', '/api/v1/build/nope')).status, 404);
    assert.equal((await call(app, 'GET', `/api/v1/build/${'0'.repeat(32)}`)).status, 404);
  });

  test('the live log can be read incrementally', async () => {
    const res = await build(app, { packages: ['logcheck'] });
    const hash = res.body.request_hash;
    const first = await call(app, 'GET', `/api/v1/build/${hash}/log?offset=0`);
    assert.equal(first.status, 200);
    assert.equal(first.body.done, true);
    assert.match(first.body.text, /\$ make manifest PROFILE=fake_router PACKAGES=logcheck/);
    assert.match(first.body.text, /\$ make image PROFILE=fake_router/);
    assert.equal(first.body.next_offset, Buffer.byteLength(first.body.text));
    const rest = await call(app, 'GET', `/api/v1/build/${hash}/log?offset=${first.body.next_offset - 5}`);
    assert.equal(rest.body.text.length, 5);
    assert.equal((await call(app, 'GET', `/api/v1/build/${hash}/log?offset=-1`)).status, 400);
    assert.equal((await call(app, 'GET', `/api/v1/build/${hash}/log?offset=99999999`)).body.text, '');
  });

  test('the store serves only finished artifacts, as downloads', async () => {
    const res = await build(app, { packages: ['storecheck'] });
    const hash = res.body.bin_dir;
    const ok = await app.server.inject({ method: 'GET', url: `/store/${hash}/profiles.json` });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['content-disposition'], 'attachment');
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    // Whatever the file is called, it is not given a type a browser would act on.
    assert.equal(ok.headers['content-type'], 'application/octet-stream');
    for (const url of [
      `/store/${hash}/`,
      `/store/${hash}/../../builds/${hash}/job.json`,
      `/store/${hash}/..%2f..%2fbuilds%2f${hash}%2fjob.json`,
      `/store/.tmp-${hash}/profiles.json`,
      '/store/',
    ]) {
      const denied = await app.server.inject({ method: 'GET', url });
      assert.ok([400, 403, 404].includes(denied.statusCode), `${url} -> ${denied.statusCode}`);
    }
  });

  test('file packages need a token, and are overlaid with sane permissions', async () => {
    const pkg = path.join(fx.dataDir, 'pkg');
    mkdirSync(path.join(pkg, 'files/etc/init.d'), { recursive: true });
    mkdirSync(path.join(pkg, 'files/etc/config'), { recursive: true });
    writeFileSync(path.join(pkg, 'files/etc/init.d/hello'), '#!/bin/sh /etc/rc.common\n', { mode: 0o644 });
    writeFileSync(path.join(pkg, 'files/etc/config/hello'), "config hello\n", { mode: 0o4777 });
    writeFileSync(path.join(pkg, 'files/etc/shadow'), 'root:x:0:0:99999:7:::\n', { mode: 0o644 });
    const tarball = path.join(fx.dataDir, 'files.tar.gz');
    execFileSync('tar', ['-czf', tarball, '-C', pkg, 'files']);
    const signal = new AbortController().signal;
    assert.equal(await checkArchive(tarball, 'tar', 1, 100, signal), false);
    assert.equal(await checkArchive(tarball, 'tar', 1024 ** 2, 1, signal), false);

    const upload = (token?: string, name = 'files.tar.gz', archive = tarball) => {
      const boundary = 'fwgenboundary';
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\n` +
            'content-type: application/octet-stream\r\n\r\n',
        ),
        readFileSync(archive),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return app.server.inject({
        method: 'POST',
        url: '/api/v1/files',
        payload,
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      });
    };

    assert.equal((await upload()).statusCode, 403);
    assert.equal((await upload('wrong-token-wrong-token')).statusCode, 401);
    assert.equal((await upload(TOKEN, 'files.rar')).statusCode, 400);
    const uploaded = await upload(TOKEN);
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    const { files_id: filesId, entries } = uploaded.json();
    assert.match(filesId, /^[0-9a-f]{32}$/);
    assert.equal(entries, 6);

    assert.equal((await call(app, 'POST', '/api/v1/build', { ...REQUEST, files_id: filesId })).status, 403);
    assert.equal(
      (await call(app, 'POST', '/api/v1/build', { ...REQUEST, files_id: 'f'.repeat(32) }, TOKEN)).status,
      400,
    );
    const res = await build(app, { files_id: filesId, defaults: 'echo hi\n' }, TOKEN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const listing = await artifact(app, res.body.bin_dir, 'files.txt');
    assert.deepEqual(listing.trim().split('\n'), [
      '600 ./etc/shadow',
      // setuid bit dropped
      '755 ./etc/config/hello',
      // init scripts made executable
      '755 ./etc/init.d/hello',
      '755 ./etc/uci-defaults/99-fwgen-defaults',
    ]);

    // A file package may contain links. Where the server writes the first-boot script, a
    // link must not send the write somewhere else on the server.
    const victim = path.join(fx.dataDir, 'victim.txt');
    writeFileSync(victim, 'untouched');
    const pack = (name: string, make: (dir: string) => void): string => {
      const dir = path.join(fx.dataDir, name);
      mkdirSync(path.join(dir, 'files'), { recursive: true });
      make(path.join(dir, 'files'));
      const file = path.join(fx.dataDir, `${name}.tar.gz`);
      execFileSync('tar', ['-czf', file, '-C', dir, 'files']);
      return file;
    };
    const linkedFile = pack('linked-file', (dir) => {
      mkdirSync(path.join(dir, 'etc/uci-defaults'), { recursive: true });
      symlinkSync(victim, path.join(dir, 'etc/uci-defaults/99-fwgen-defaults'));
    });
    const first = (await upload(TOKEN, 'files.tar.gz', linkedFile)).json();
    const replaced = await build(app, { files_id: first.files_id, defaults: 'echo replaced\n' }, TOKEN);
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(readFileSync(victim, 'utf8'), 'untouched');
    assert.equal(await artifact(app, replaced.body.bin_dir, 'defaults.txt'), 'echo replaced\n');

    const elsewhere = path.join(fx.dataDir, 'elsewhere');
    mkdirSync(elsewhere);
    const linkedDir = pack('linked-dir', (dir) => symlinkSync(elsewhere, path.join(dir, 'etc')));
    const second = (await upload(TOKEN, 'files.tar.gz', linkedDir)).json();
    const refused = await build(app, { files_id: second.files_id, defaults: 'echo refused\n' }, TOKEN);
    assert.equal(refused.status, 500);
    assert.match(refused.body.detail, /other than a directory at etc/);
    assert.deepEqual(readdirSync(elsewhere), []);
  });
});

describe('fwgen limits', { skip }, () => {
  test('new builds are limited per client, cached results are not, and tokens are exempt', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_BUILDS_PER_HOUR: '2' });
    await app.init();
    try {
      assert.equal((await build(app, { packages: ['a'] })).status, 200);
      assert.equal((await build(app, { packages: ['b'] })).status, 200);
      const limited = await call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: ['c'] });
      assert.equal(limited.status, 429);
      assert.ok(limited.body.retry_after > 3500 && limited.body.retry_after <= 3600);
      assert.equal(limited.headers['retry-after'], String(limited.body.retry_after));
      assert.equal((await call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: ['a'] })).status, 200);
      assert.equal((await build(app, { packages: ['c'] }, TOKEN)).status, 200);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a client cannot hold more than its share of the queue, and the queue has a ceiling', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_MAX_PENDING_PER_CLIENT: '2', FWGEN_MAX_PENDING: '3' });
    await app.init();
    try {
      const post = (pkg: string, token?: string) =>
        call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: ['slowpkg', pkg] }, token);
      const first = await post('a');
      assert.equal(first.status, 202);
      // Let the first build start, so what follows is all waiting behind it.
      for (let i = 0; i < 100; i++) {
        if ((await call(app, 'GET', `/api/v1/build/${first.body.request_hash}`)).body.detail === 'started') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const second = await post('b');
      assert.equal(second.status, 202);
      const third = await post('c');
      assert.equal(third.status, 429);
      assert.match(third.body.detail, /already have builds in progress/);
      // Trusted clients are only stopped by the queue ceiling.
      assert.equal((await post('d', TOKEN)).status, 202);
      assert.equal((await post('e', TOKEN)).status, 202);
      assert.equal((await post('f', TOKEN)).status, 529);
      // One build at a time here: the rest wait in order.
      const queued = await call(app, 'GET', `/api/v1/build/${second.body.request_hash}`);
      assert.equal(queued.body.detail, 'queued');
      assert.equal(queued.body.queue_position, 1);
      assert.equal((await waitFor(app, second.body.request_hash)).status, 200);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('limits follow X-Forwarded-For only when it comes from a trusted proxy', async () => {
    const post = (app: App, pkg: string, forwardedFor: string, remoteAddress: string) =>
      app.server.inject({
        method: 'POST',
        url: '/api/v1/build',
        payload: { ...REQUEST, packages: [pkg] },
        headers: { 'x-forwarded-for': forwardedFor },
        remoteAddress,
      });

    const fx = makeFixture();
    const behindProxy = makeApp(fx, { FWGEN_BUILDS_PER_HOUR: '1', FWGEN_TRUST_PROXY: 'loopback' });
    await behindProxy.init();
    try {
      // Two visitors behind the proxy each get their own allowance.
      assert.equal((await post(behindProxy, 'a', '198.51.100.1', '127.0.0.1')).statusCode, 202);
      assert.equal((await post(behindProxy, 'b', '198.51.100.2', '127.0.0.1')).statusCode, 202);
      assert.equal((await post(behindProxy, 'c', '198.51.100.1', '127.0.0.1')).statusCode, 429);
      // A direct connection cannot claim to be someone else.
      assert.equal((await post(behindProxy, 'd', '198.51.100.9', '203.0.113.5')).statusCode, 202);
      assert.equal((await post(behindProxy, 'e', '198.51.100.10', '203.0.113.5')).statusCode, 429);
    } finally {
      await behindProxy.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }

    // Cloudflare in front of the proxy: the header reads "visitor, Cloudflare's edge".
    const fx3 = makeFixture();
    const behindCloudflare = makeApp(fx3, { FWGEN_BUILDS_PER_HOUR: '1', FWGEN_TRUST_PROXY: 'loopback,cloudflare' });
    await behindCloudflare.init();
    try {
      assert.equal((await post(behindCloudflare, 'a', '198.51.100.1, 173.245.48.5', '127.0.0.1')).statusCode, 202);
      assert.equal((await post(behindCloudflare, 'b', '198.51.100.2, 2606:4700::1', '127.0.0.1')).statusCode, 202);
      assert.equal((await post(behindCloudflare, 'c', '198.51.100.1, 162.158.1.1', '127.0.0.1')).statusCode, 429);
      // An address in front of one that is not Cloudflare's is the visitor's own claim: not believed.
      assert.equal((await post(behindCloudflare, 'd', '198.51.100.3, 203.0.113.8', '127.0.0.1')).statusCode, 202);
      assert.equal((await post(behindCloudflare, 'e', '198.51.100.4, 203.0.113.8', '127.0.0.1')).statusCode, 429);
    } finally {
      await behindCloudflare.shutdown();
      rmSync(fx3.dataDir, { recursive: true, force: true });
    }

    const fx2 = makeFixture();
    const direct = makeApp(fx2, { FWGEN_BUILDS_PER_HOUR: '1' });
    await direct.init();
    try {
      assert.equal((await post(direct, 'a', '198.51.100.1', '127.0.0.1')).statusCode, 202);
      assert.equal((await post(direct, 'b', '198.51.100.2', '127.0.0.1')).statusCode, 429);
    } finally {
      await direct.shutdown();
      rmSync(fx2.dataDir, { recursive: true, force: true });
    }
  });

  test('requests for addresses that do not exist count against the request limit', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_REQUESTS_PER_MINUTE: '10' });
    await app.init();
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) statuses.push((await call(app, 'POST', `/no-such-thing-${i}`)).status);
      assert.deepEqual(statuses, [...new Array(10).fill(404), 429, 429]);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a build that the disk has no room for is refused, with the reason', async () => {
    const fx = makeFixture();
    // More than any test machine has free: every build is "too big" for this server.
    const app = makeApp(fx, { FWGEN_MIN_FREE_MB: '90000000' });
    await app.init();
    try {
      const plain = await build(app, {});
      assert.equal(plain.status, 500);
      assert.match(plain.body.detail, /low on disk space/);
      const large = await build(app, { rootfs_size_mb: 1024 });
      assert.equal(large.status, 500);
      assert.match(large.body.detail, /root partition of this size/);
      assert.equal((await call(app, 'GET', '/healthz')).status, 200);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('builds can require a token', async (context) => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_TOKEN_REQUIRED: 'true' });
    await app.init();
    try {
      assert.equal((await call(app, 'POST', '/api/v1/build', REQUEST)).status, 401);
      const result = await build(app, {}, TOKEN);
      assert.equal(result.status, 200);
      const hash = result.body.request_hash;
      const endpoint = `/api/v1/build/${hash}`;
      const url = `/store/${hash}/${result.body.images[0].name}`;
      for (const route of [endpoint, `${endpoint}/log`, url]) {
        assert.equal((await call(app, 'GET', route)).status, 401);
        assert.equal((await call(app, 'GET', route, undefined, TOKEN)).status, 200);
      }
      assert.equal((await call(app, 'POST', `${endpoint}/download-session`)).status, 401);
      const ticket = await call(app, 'POST', `${endpoint}/download-session`, undefined, TOKEN);
      assert.equal(ticket.status, 200);
      const cookie = String(ticket.headers['set-cookie']).split(';')[0]!;
      const image = await app.server.inject({ url, headers: { cookie, range: 'bytes=0-3' } });
      assert.equal(image.statusCode, 206);
      assert.match(String(image.headers['cache-control']), /no-store/);
      assert.equal((await app.server.inject({ url: url.replace(hash, '0'.repeat(32)), headers: { cookie } })).statusCode, 401);
      const sessionUrl = `${endpoint}/download-session`;
      const name = result.body.images[0].name;
      const shared = await call(app, 'POST', sessionUrl, { name }, TOKEN);
      assert.match(shared.body.share, /^[a-f0-9]{48}$/);
      const redeemed = await call(app, 'POST', '/api/v1/download', shared.body);
      assert.deepEqual(redeemed.body, { hash, name });
      const headers = { cookie: String(redeemed.headers['set-cookie']).split(';')[0]! };
      assert.equal((await app.server.inject({ url, method: 'HEAD', headers })).statusCode, 200);
      assert.equal((await app.server.inject({ url: `/store/${hash}/packages.txt`, headers })).statusCode, 401);
      assert.equal((await app.server.inject({ url: endpoint, headers })).statusCode, 401);
      assert.equal((await app.server.inject({ url: sessionUrl, method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } })).statusCode, 200);
      assert.equal((await call(app, 'POST', '/api/v1/download', shared.body)).status, 401);
      assert.equal((await app.server.inject({ url, headers })).statusCode, 401);
      const expiring = await call(app, 'POST', sessionUrl, { name }, TOKEN);
      const later = Date.now() + 301_000;
      const clock = context.mock.method(Date, 'now', () => later);
      assert.equal((await call(app, 'POST', '/api/v1/download', expiring.body)).status, 401);
      clock.mock.restore();
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

describe('fwgen persistence', { skip }, () => {
  test('cleanup of expired records cannot delete a replacement retry', async () => {
    const fx = makeFixture();
    const app = makeApp(fx);
    await app.init();
    try {
      const failed = await Promise.all(['one', 'two'].map((pkg) => build(app, { packages: ['badpkg', pkg] })));
      const [first, second] = failed.map((result) => app.queue.get(result.body.request_hash)!);
      assert.equal(first!.state, 'failed');
      assert.equal(second!.state, 'failed');
      first!.finished_at = second!.finished_at = new Date(0).toISOString();
      const cleaning = app.queue.cleanup();
      const retry = app.queue.submit(second!.hash, { ...second!.request }, 'test');
      await cleaning;
      assert.equal(app.queue.get(second!.hash), retry);
      assert.equal((await waitFor(app, retry.hash)).status, 500);
      assert.equal(app.queue.counts().pending, 0);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a cancelled waiter does not stop another build or allow pruning its ImageBuilder', async () => {
    const fx = makeFixture();
    const cfg = loadConfig({ FWGEN_DATA_DIR: fx.dataDir, FWGEN_UPSTREAM_URL: UPSTREAM, FWGEN_VERIFY_SIGNATURES: 'false' });
    const upstream = new Upstream(cfg, fx.fetch);
    const cache = new ImagebuilderCache(cfg, upstream, fx.fetch);
    const abort = new AbortController();
    try {
      await cache.init();
      let start!: () => void;
      const gate = new Promise<void>((resolve) => { start = resolve; });
      const lookup = upstream.imagebuilder.bind(upstream);
      let queries = 0;
      upstream.imagebuilder = async (...args) => {
        queries++;
        await gate;
        return lookup(...args);
      };
      let joined!: () => void;
      const both = new Promise<void>((resolve) => { joined = resolve; });
      let waiters = 0;
      const waiting = () => { if (++waiters === 2) joined(); };
      const first = cache.acquire(VERSION, REQUEST.target, waiting, abort.signal);
      const second = cache.acquire(VERSION, REQUEST.target, waiting);
      await both;
      abort.abort();
      await assert.rejects(first, /abort/i);
      start();
      const lease = await second;
      assert.equal(queries, 1);
      await cache.prune(async () => false);
      assert.ok(existsSync(lease.dir));
      lease.release();
      await cache.prune(async () => false);
      assert.ok(!existsSync(lease.dir));
    } finally {
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('finished builds survive a restart and interrupted ones run again', async () => {
    const fx = makeFixture();
    const first = makeApp(fx);
    await first.init();
    const done = await build(first, { packages: ['kept'] });
    assert.equal(done.status, 200);
    const interrupted = await call(first, 'POST', '/api/v1/build', { ...REQUEST, packages: ['slowpkg'], defaults: 'echo 1\n' });
    assert.equal(interrupted.status, 202);
    await new Promise((r) => setTimeout(r, 300));
    await first.shutdown();

    const second = makeApp(fx);
    await second.init();
    try {
      const kept = await call(second, 'GET', `/api/v1/build/${done.body.request_hash}`);
      assert.equal(kept.status, 200);
      assert.equal(kept.body.build_at, done.body.build_at);
      const resumed = await waitFor(second, interrupted.body.request_hash);
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.equal(await artifact(second, resumed.body.bin_dir, 'defaults.txt'), 'echo 1\n');
    } finally {
      await second.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a corrupted ImageBuilder download is refused', async () => {
    const fx = makeFixture();
    const tampered = (async (input: string | URL | Request) => {
      const res = await fx.fetch(input);
      return String(input).endsWith(IB_NAME) ? new Response('not the real archive', { status: 200 }) : res;
    }) as typeof fetch;
    const app = createApp(
      loadConfig({
        FWGEN_DATA_DIR: path.join(fx.dataDir, 'data'),
        FWGEN_UPSTREAM_URL: UPSTREAM,
        FWGEN_VERIFY_SIGNATURES: 'false',
        FWGEN_SANDBOX: SANDBOX,
      }),
      tampered,
      false,
    );
    await app.init();
    try {
      const res = await build(app, {});
      assert.equal(res.status, 500);
      assert.match(res.body.detail, /checksum mismatch/);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

const PEM_BODY =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAETOwt83tzTFqyvjwimjuuvslR40t6XnROMwxZsC0iQAr2hHjuXX8qyhf5WaD2Hd897+Gc1/+4W4DMqroNp5w2Dg==';
const USIGN = 'RWSlbxYnTG1Ia0BvB+xd7YdP7QDQACljfpve7sx9KYq94QgIqtlljuME';

function writeSources(fx: Fixture, sources: object[]): string {
  const file = path.join(fx.dataDir, 'sources.json');
  writeFileSync(file, JSON.stringify({ sources }));
  return file;
}

const lines = (text: string) => text.split('\n').filter(Boolean);

describe('fwgen extra sources', { skip }, () => {
  test('extra sources add packages, repositories and keys to a build, and are taken out again', async () => {
    const fx = makeFixture();

    // An installer in makeself format: a shell script followed by a tar.gz. It must be unpacked, never run.
    const content = path.join(fx.dataDir, 'installer');
    mkdirSync(path.join(content, 'sub'), { recursive: true });
    writeFileSync(path.join(content, 'sub/extra-one-1.0-r1.apk'), 'one');
    writeFileSync(path.join(content, 'other_1.0_all.ipk'), 'wrong package format');
    writeFileSync(path.join(content, 'install.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const tarball = path.join(fx.dataDir, 'installer.tar.gz');
    execFileSync('tar', ['-czf', tarball, '-C', content, '.']);
    const payload = readFileSync(tarball);
    const canary = path.join(fx.dataDir, 'installer-was-executed');
    const installer = Buffer.concat([
      Buffer.from(`#!/bin/sh\nlabel="test"\nfilesizes="${payload.length}"\ntouch ${canary}\nexit 0\n`),
      payload,
    ]);
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    fx.extra['https://files.test/pkgs.run'] = () => new Response(new Uint8Array(installer), { status: 200 });
    fx.extra['https://files.test/extra-two-2.0.apk'] = () => new Response('two', { status: 200 });
    fx.extra['https://feed.test/fake_arch/x/index.json'] = () => json({ packages: { 'feed-pkg': '3.0', vim: '9.2' } });
    fx.extra['https://feed.test/fake_arch/x/packages.adb'] = () =>
      new Response(new Uint8Array(makeAdb([{ name: 'feed-pkg', size: 3000, depends: ['libc', 'vim'] }, { name: 'vim', size: 1 }])));
    fx.extra[`${UPSTREAM}/releases/${VERSION}/packages/fake_arch/base/packages.adb`] = () =>
      new Response(
        new Uint8Array(
          makeAdb([
            { name: 'vim', size: 1000, depends: ['libc', 'libncurses6'], provides: ['vi', 'vim-any'] },
            { name: 'luci', size: 50 },
          ]),
        ),
      );

    const sourcesFile = writeSources(fx, [
      {
        id: 'loose',
        type: 'files',
        format: 'apk',
        files: [
          {
            url: 'https://files.test/pkgs.run',
            sha256: createHash('sha256').update(installer).digest('hex'),
            unpack: true,
          },
          'https://files.test/extra-two-2.0.apk',
        ],
        featured: [{ name: 'extra-one', title: { zh: '一号', en: 'One' } }, 'not-in-this-source'],
      },
      { id: 'feed', type: 'feed', format: 'apk', url: 'https://feed.test/{arch}/x', key: PEM_BODY, featured: ['feed-pkg'] },
      // Neither of these applies to a 25.12 build for fake_arch.
      { id: 'old', type: 'feed', format: 'ipk', url: 'https://old.test/x', key: USIGN, featured: ['old-pkg'] },
      { id: 'elsewhere', type: 'files', format: 'apk', architectures: ['mips'], files: ['https://files.test/nope-1.0.apk'] },
      // A download that does not match its pinned checksum is refused.
      { id: 'tampered', type: 'files', format: 'apk', files: [{ url: 'https://files.test/extra-two-2.0.apk', sha256: '0'.repeat(64) }] },
    ]);

    const app = makeApp(fx, { FWGEN_SOURCES_FILE: sourcesFile });
    await app.init();
    let hash: string;
    try {
      const overview = await call(app, 'GET', '/api/v1/overview');
      assert.deepEqual(
        overview.body.extra_sources.map((x: { id: string }) => x.id),
        ['loose', 'feed', 'old', 'elsewhere', 'tampered'],
      );

      const packages = await call(app, 'GET', `/api/v1/meta/${VERSION}/fake/generic/packages`);
      assert.equal(packages.status, 200);
      assert.deepEqual(packages.body.packages, { vim: '9.1', luci: '26.1', 'kmod-fake': '6.12.1-r1' });
      // Only what the official feeds lack is listed as extra.
      assert.deepEqual(packages.body.extra_packages, { 'extra-one': '1.0-r1', 'extra-two': '2.0', 'feed-pkg': '3.0' });
      assert.deepEqual(packages.body.featured, [
        { name: 'extra-one', title: { zh: '一号', en: 'One' }, source: 'loose' },
        { name: 'feed-pkg', title: { zh: 'feed-pkg', en: 'feed-pkg' }, source: 'feed' },
      ]);

      // Sizes: the official index first, then the feeds; package files by their own size.
      const sizes = await call(app, 'GET', `/api/v1/meta/${VERSION}/fake/generic/sizes`);
      assert.equal(sizes.status, 200, JSON.stringify(sizes.body));
      assert.deepEqual(sizes.body.packages.vim, [1000, 'libncurses6']);
      assert.deepEqual(sizes.body.packages.luci, [50, '']);
      assert.deepEqual(sizes.body.packages['feed-pkg'], [3000, 'vim']);
      assert.deepEqual(sizes.body.packages['extra-two'], [3, '']);
      assert.equal(typeof sizes.body.packages['extra-one'][0], 'number');
      assert.deepEqual(sizes.body.provides, { vi: 'vim' });
      assert.equal((await call(app, 'GET', `/api/v1/meta/${VERSION}/nope/generic/sizes`)).status, 400);

      const res = await build(app, { packages: ['extra-one', 'feed-pkg'] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      hash = res.body.bin_dir;
      assert.deepEqual(lines(await artifact(app, hash, 'packages-dir.txt')), ['extra-one-1.0-r1.apk', 'extra-two-2.0.apk']);
      assert.deepEqual(lines(await artifact(app, hash, 'keys-dir.txt')), ['fwgen-feed.pem']);
      assert.deepEqual(lines(await artifact(app, hash, 'repositories.txt')), [
        'https://upstream.test/releases/25.12.2/packages/fake/base/packages.adb',
        'https://feed.test/fake_arch/x/packages.adb',
      ]);
      const log = await call(app, 'GET', `/api/v1/build/${res.body.request_hash}/log`);
      assert.match(log.body.text, /Extra package feed "feed": https:\/\/feed\.test\/fake_arch\/x/);
      assert.match(log.body.text, /Extra packages from "loose": extra-one/);
      assert.match(log.body.text, /Extra package source "tampered" is unavailable/);
      assert.ok(!existsSync(canary), 'the installer must not be executed');
    } finally {
      await app.shutdown();
    }

    // The same ImageBuilder, on a server without extra sources: everything added is gone.
    const plain = makeApp(fx);
    await plain.init();
    try {
      const packages = await call(plain, 'GET', `/api/v1/meta/${VERSION}/fake/generic/packages`);
      assert.equal(packages.body.extra_packages, undefined);
      const res = await build(plain, { packages: ['plain'] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(lines(await artifact(plain, res.body.bin_dir, 'packages-dir.txt')), []);
      assert.deepEqual(lines(await artifact(plain, res.body.bin_dir, 'keys-dir.txt')), []);
      assert.deepEqual(lines(await artifact(plain, res.body.bin_dir, 'repositories.txt')), [
        'https://upstream.test/releases/25.12.2/packages/fake/base/packages.adb',
      ]);
    } finally {
      await plain.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a broken sources file stops the server from starting', () => {
    const fx = makeFixture();
    try {
      const file = writeSources(fx, [{ id: 'x', type: 'feed', format: 'apk', url: 'https://feed.test/x' }]);
      assert.throws(() => makeApp(fx, { FWGEN_SOURCES_FILE: file }), /feeds must be signed/);
      assert.throws(() => makeApp(fx, { FWGEN_SOURCES_FILE: path.join(fx.dataDir, 'missing.json') }), /cannot read/);
    } finally {
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

describe('fwgen download servers', { skip }, () => {
  test('of several download servers, one that works and answers fastest is used', async () => {
    const fx = makeFixture();
    const routed = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('https://dead.test')) throw new Error('unreachable');
      if (url.startsWith('https://slow.test')) {
        await new Promise((r) => setTimeout(r, 400));
        return fx.fetch(UPSTREAM + url.slice('https://slow.test'.length));
      }
      return fx.fetch(input);
    }) as typeof fetch;
    const start = (urls: string) =>
      createApp(
        loadConfig({
          FWGEN_DATA_DIR: path.join(fx.dataDir, 'data'),
          FWGEN_UPSTREAM_URL: urls,
          FWGEN_REQUESTS_PER_MINUTE: '1000000',
          FWGEN_VERIFY_SIGNATURES: 'false',
          FWGEN_SANDBOX: SANDBOX,
        }),
        routed,
        false,
      );

    const app = start(`https://dead.test, https://slow.test, ${UPSTREAM}`);
    await app.init();
    try {
      assert.equal((await call(app, 'GET', '/api/v1/overview')).body.upstream_url, UPSTREAM);
      const res = await build(app, {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.match(await artifact(app, res.body.bin_dir, 'repositories.txt'), /^https:\/\/upstream\.test\/releases/);
    } finally {
      await app.shutdown();
    }

    // With nothing reachable the first server stays configured, and cached metadata keeps the site up.
    const offline = start('https://dead.test, https://dead.test/mirror');
    await offline.init();
    try {
      const overview = await call(offline, 'GET', '/api/v1/overview');
      assert.equal(overview.status, 200);
      assert.equal(overview.body.upstream_url, 'https://dead.test');
      assert.deepEqual(overview.body.versions, [VERSION, '24.10.7']);
    } finally {
      await offline.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

describe('fwgen build isolation', { skip }, () => {
  test('a build gets a private copy of the ImageBuilder and cannot alter the shared one', async () => {
    const fx = makeFixture();
    const app = makeApp(fx);
    await app.init();
    try {
      const first = await build(app, { packages: ['probe'] });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.match(await artifact(app, first.body.bin_dir, 'probe-write.txt'), /ok/);
      // What the first build wrote into its ImageBuilder directory is gone for the next one.
      const second = await build(app, { packages: ['after'] });
      assert.equal(second.status, 200, JSON.stringify(second.body));
      const listing = lines(await artifact(app, second.body.bin_dir, 'ib-dir.txt'));
      assert.ok(listing.includes('Makefile'));
      assert.ok(!listing.includes('tampered-marker'));
      // A link left in the output directory is not served.
      const leak = await app.server.inject({ method: 'GET', url: `/store/${first.body.bin_dir}/leak.txt` });
      assert.equal(leak.statusCode, 404);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a sandboxed build sees neither the server\'s files nor its processes', { skip: SANDBOX !== 'on' }, async () => {
    const fx = makeFixture();
    const app = makeApp(fx);
    await app.init();
    try {
      // A build with a first-boot script: its job record holds the script.
      const secret = await build(app, { packages: ['holder'], defaults: 'echo top-secret-script\n' });
      assert.equal(secret.status, 200);
      const res = await build(app, { packages: ['probe'] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const hash = res.body.bin_dir;
      assert.equal((await artifact(app, hash, 'pwd.txt')).trim(), '/build/ib');
      const root = lines(await artifact(app, hash, 'root.txt'));
      assert.ok(root.includes('build'));
      for (const hidden of ['home', 'root', 'srv', 'var', 'opt', 'run']) assert.ok(!root.includes(hidden), hidden);
      // The data directory lives under /tmp here; the build has a /tmp of its own.
      assert.ok(!(await artifact(app, hash, 'tmp.txt')).includes('fwgen-test-'));
      // Only the build's own processes exist in there.
      const processes = lines(await artifact(app, hash, 'ps.txt'));
      assert.ok(!processes.some((p) => /node/i.test(p)), processes.join(','));
      // Changing a file's owner fails the way it does for an ordinary user.
      assert.match(await artifact(app, hash, 'probe-chown.txt'), /Operation not permitted/);
      assert.deepEqual(res.body.build_cmd, ['make', 'image', 'PROFILE=fake_router', 'PACKAGES=probe', 'BIN_DIR=/build/out']);
      assert.ok(!(await artifact(app, hash, 'env.txt')).includes(fx.dataDir));
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('what a build leaves behind neither reaches outside it nor stops the server', async () => {
    const fx = makeFixture();
    const outside = '/tmp/fwgen-linkdl-victim';
    rmSync(outside, { recursive: true, force: true });
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'secret-1.0.apk'), 'not a package', { mode: 0o600 });
    let app = makeApp(fx);
    await app.init();
    try {
      // The build swaps its download directory for a link to a directory of the server's.
      const linked = await build(app, { packages: ['linkdl'] });
      assert.equal(linked.status, 200, JSON.stringify(linked.body));
      const cached = execFileSync('find', [path.join(fx.dataDir, 'data'), '-name', 'secret-1.0.apk']).toString();
      assert.equal(cached, '', 'nothing from outside the build is taken into the shared package cache');
      assert.equal(statSync(path.join(outside, 'secret-1.0.apk')).mode & 0o777, 0o600);

      // The build fails and leaves a directory nobody can enter in its output.
      const locked = await build(app, { packages: ['lockdir'] });
      assert.equal(locked.status, 500, JSON.stringify(locked.body));
      assert.equal((await call(app, 'GET', '/healthz')).status, 200);
      assert.deepEqual(readdirSync(path.join(fx.dataDir, 'data', 'store')).filter((name) => name.startsWith('.tmp-')), []);
      // The server still builds, and still starts.
      assert.equal((await build(app, { packages: ['afterwards'] })).status, 200);
      await app.shutdown();
      app = makeApp(fx);
      await app.init();
      assert.equal((await call(app, 'GET', '/healthz')).status, 200);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('builds for the same ImageBuilder run side by side', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_CONCURRENCY: '3' });
    await app.init();
    try {
      const started = Date.now();
      const posted = await Promise.all(
        ['a', 'b', 'c'].map((p) => call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: ['slowpkg', p] })),
      );
      const results = await Promise.all(posted.map((p) => waitFor(app, p.body.request_hash)));
      assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
      // Each takes three seconds; one after another would be nine.
      assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
      assert.equal(fx.fetches.filter((u) => u.endsWith(IB_NAME)).length, 1, 'the ImageBuilder is downloaded once');
      for (const [i, r] of results.entries()) {
        assert.equal((await artifact(app, r.body.bin_dir, 'packages.txt')).trim(), `${['a', 'b', 'c'][i]} slowpkg`);
      }
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

describe('fwgen upstream signatures', { skip }, () => {
  // A usign key pair: "Ed", an 8-byte key id, then the raw Ed25519 key or signature.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = Buffer.from('0102030405060708', 'hex');
  const rawPublic = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const usignPublic = Buffer.concat([Buffer.from('Ed'), keyId, rawPublic]).toString('base64');
  const usignSign = (message: Buffer) =>
    `untrusted comment: signed by key 0102030405060708\n${Buffer.concat([Buffer.from('Ed'), keyId, sign(null, message, privateKey)]).toString('base64')}\n`;

  const SUMS = `/releases/${VERSION}/targets/fake/generic/sha256sums`;
  const PROFILES = `/releases/${VERSION}/targets/fake/generic/profiles.json`;

  /** A fixture whose checksum list covers profiles.json and is signed. */
  async function signedFixture(): Promise<Fixture & { sums: Buffer }> {
    const fx = makeFixture();
    const profiles = Buffer.from(await (await fx.fetch(UPSTREAM + PROFILES)).arrayBuffer());
    const original = await (await fx.fetch(UPSTREAM + SUMS)).text();
    const ibLine = original.split('\n').find((l) => l.includes(IB_NAME));
    const sums = Buffer.from(`${createHash('sha256').update(profiles).digest('hex')} *profiles.json\n${ibLine}\n`);
    fx.extra[UPSTREAM + SUMS] = () => new Response(new Uint8Array(sums), { status: 200 });
    fx.extra[`${UPSTREAM}${SUMS}.sig`] = () => new Response(usignSign(sums), { status: 200 });
    return Object.assign(fx, { sums });
  }
  const verifying = { FWGEN_VERIFY_SIGNATURES: 'true', FWGEN_UPSTREAM_KEYS: usignPublic };

  test('a correctly signed checksum list is accepted', async () => {
    const fx = await signedFixture();
    const app = makeApp(fx, verifying);
    await app.init();
    try {
      const res = await build(app, {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a checksum list that was altered, is unsigned, or is signed by a stranger is refused', async () => {
    for (const [name, corrupt, pattern] of [
      [
        'altered',
        (fx: Fixture & { sums: Buffer }) => {
          const altered = Buffer.from(fx.sums.toString().replace(/[0-9a-f]{64} \*fake/, `${'1'.repeat(64)} *fake`));
          fx.extra[UPSTREAM + SUMS] = () => new Response(new Uint8Array(altered), { status: 200 });
        },
        /cannot be trusted: the signature does not match/,
      ],
      [
        'unsigned',
        (fx: Fixture) => {
          fx.extra[`${UPSTREAM}${SUMS}.sig`] = () => new Response('not found', { status: 404 });
        },
        /is not signed/,
      ],
      [
        'stranger',
        (fx: Fixture & { sums: Buffer }) => {
          const other = generateKeyPairSync('ed25519').privateKey;
          const sig = Buffer.concat([Buffer.from('Ed'), Buffer.from('1111111111111111', 'hex'), sign(null, fx.sums, other)]);
          fx.extra[`${UPSTREAM}${SUMS}.sig`] = () => new Response(`untrusted comment: x\n${sig.toString('base64')}\n`, { status: 200 });
        },
        /a key this server does not know \(1111111111111111\)/,
      ],
    ] as const) {
      const fx = await signedFixture();
      corrupt(fx);
      const app = makeApp(fx, verifying);
      await app.init();
      try {
        const res = await call(app, 'POST', '/api/v1/build', REQUEST);
        assert.equal(res.status, 502, `${name}: ${JSON.stringify(res.body)}`);
        assert.match(res.body.detail, pattern, name);
        assert.equal(fx.fetches.filter((u) => u.endsWith(IB_NAME)).length, 0, 'nothing is downloaded');
      } finally {
        await app.shutdown();
        rmSync(fx.dataDir, { recursive: true, force: true });
      }
    }
  });

  test('profiles.json must match the signed checksum list', async () => {
    const fx = await signedFixture();
    const original = await (await fx.fetch(UPSTREAM + PROFILES)).text();
    fx.extra[UPSTREAM + PROFILES] = () => new Response(original.replace('kmod-fake', 'kmod-evil'), { status: 200 });
    const app = makeApp(fx, verifying);
    await app.init();
    try {
      const res = await call(app, 'GET', `/api/v1/meta/${VERSION}/fake/generic/profiles`);
      assert.equal(res.status, 502);
      assert.match(res.body.detail, /Checksum mismatch/);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

describe('fwgen operations', { skip }, () => {
  test('tokens from a file carry their own limits and can be revoked without a restart', async () => {
    const fx = makeFixture();
    const file = path.join(fx.dataDir, 'tokens.json');
    const write = (tokens: object[]) => {
      writeFileSync(file, JSON.stringify({ tokens }));
      // Make sure the change is noticed even within the same millisecond.
      const t = new Date(Date.now() + Math.random() * 1e6);
      utimesSync(file, t, t);
    };
    const alice = 'alice-token-0123456789';
    const bob = 'bob-token-0123456789ab';
    write([
      { name: 'alice', token: alice, builds_per_hour: 1 },
      { name: 'bob', sha256: createHash('sha256').update(bob).digest('hex'), files: true },
      { name: 'gone', token: 'expired-token-012345', expires: '2020-01-01' },
    ]);
    const app = makeApp(fx, { FWGEN_TOKENS_FILE: file, FWGEN_TOKEN_REQUIRED: 'true', FWGEN_TOKENS: '' });
    await app.init();
    try {
      const post = (pkg: string, token?: string) =>
        call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: [pkg] }, token);
      assert.equal((await post('a')).status, 401);
      assert.equal((await post('a', 'expired-token-012345')).status, 401);
      // Alice may start one build an hour, wherever she connects from.
      assert.equal((await post('a', alice)).status, 202);
      const second = await post('b', alice);
      assert.equal(second.status, 429);
      assert.ok(second.body.retry_after > 3500);
      // Bob has no limit of his own, and may use file packages; Alice may not.
      assert.equal((await post('c', bob)).status, 202);
      assert.equal((await post('d', bob)).status, 202);
      assert.equal((await post('e', alice)).status, 429);
      const filesId = 'f'.repeat(32);
      assert.equal((await call(app, 'POST', '/api/v1/build', { ...REQUEST, files_id: filesId }, alice)).status, 403);
      assert.equal((await call(app, 'POST', '/api/v1/build', { ...REQUEST, files_id: filesId }, bob)).status, 400);

      // Revoke Bob. The file is looked at again within a few seconds.
      assert.equal((await call(app, 'GET', '/api/v1/overview', undefined, alice)).body.server.can_upload, false);
      assert.equal((await call(app, 'GET', '/api/v1/overview', undefined, bob)).body.server.can_upload, true);
      const done = await build(app, {}, bob);
      const ticket = await call(app, 'POST', `/api/v1/build/${done.body.request_hash}/download-session`, { name: done.body.images[0].name }, bob);
      assert.equal(ticket.status, 200);
      write([{ name: 'alice', token: alice, builds_per_hour: 5 }]);
      let revoked = false;
      for (let i = 0; i < 80 && !revoked; i++) {
        await new Promise((r) => setTimeout(r, 100));
        revoked = (await post('f', bob)).status === 401;
      }
      assert.ok(revoked, 'the removed token stops working');
      assert.equal((await call(app, 'POST', '/api/v1/download', ticket.body)).status, 401);
      assert.equal((await post('g', alice)).status, 202, 'the raised limit applies');

      // A file that becomes unreadable keeps the tokens that worked before.
      writeFileSync(file, '{ not json');
      await new Promise((r) => setTimeout(r, 5500));
      assert.equal((await call(app, 'GET', '/api/v1/overview', undefined, alice)).body.server.trusted, true);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a broken tokens file stops the server from starting', () => {
    const fx = makeFixture();
    try {
      const file = path.join(fx.dataDir, 'tokens.json');
      writeFileSync(file, JSON.stringify({ tokens: [{ name: 'x', token: 'short' }] }));
      assert.throws(() => makeApp(fx, { FWGEN_TOKENS_FILE: file }), /at least 16 characters/);
    } finally {
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('build allowances survive a restart', async () => {
    const fx = makeFixture();
    const first = makeApp(fx, { FWGEN_BUILDS_PER_HOUR: '1' });
    await first.init();
    assert.equal((await call(first, 'POST', '/api/v1/build', { ...REQUEST, packages: ['a'] })).status, 202);
    assert.equal((await call(first, 'POST', '/api/v1/build', { ...REQUEST, packages: ['b'] })).status, 429);
    await first.shutdown();

    const second = makeApp(fx, { FWGEN_BUILDS_PER_HOUR: '1' });
    await second.init();
    try {
      assert.equal((await call(second, 'POST', '/api/v1/build', { ...REQUEST, packages: ['c'] })).status, 429);
    } finally {
      await second.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('statistics and the health check', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_BUILDS_PER_HOUR: '3' });
    assert.equal((await app.server.inject({ method: 'GET', url: '/healthz' })).statusCode, 503, 'not ready before init');
    await app.init();
    try {
      const health = await app.server.inject({ method: 'GET', url: '/healthz' });
      assert.equal(health.statusCode, 200);
      assert.deepEqual(health.json(), { status: 'ok' });

      assert.equal((await build(app, { packages: ['one'] })).status, 200);
      assert.equal((await build(app, { packages: ['one'] })).status, 200); // served from cache
      assert.equal((await build(app, { packages: ['badpkg'] })).status, 500);
      assert.equal((await build(app, { packages: ['two'] })).status, 200);
      assert.equal((await call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: ['three'] })).status, 429);

      assert.equal((await call(app, 'GET', '/api/v1/stats')).status, 403);
      assert.equal((await call(app, 'GET', '/api/v1/stats', undefined, 'wrong-token-wrong-token')).status, 401);
      const res = await call(app, 'GET', '/api/v1/stats', undefined, TOKEN);
      assert.equal(res.status, 200);
      const { totals, top_devices: top, days } = res.body;
      assert.equal(totals.built, 2);
      assert.equal(totals.failed, 1);
      assert.equal(totals.cached, 1);
      assert.equal(totals.rejected, 1);
      assert.equal(totals.failure_rate, 0.333);
      assert.deepEqual(top, [{ device: `${VERSION} fake/generic fake_router`, builds: 3 }]);
      assert.equal(Object.values(days as Record<string, { built: number }>)[0]?.built, 2);
      // Nothing in there identifies a visitor.
      assert.ok(!JSON.stringify(res.body).includes('127.0.0.1'));
    } finally {
      await app.shutdown();
    }

    // The counters are still there after a restart.
    const again = makeApp(fx);
    await again.init();
    try {
      assert.equal((await call(again, 'GET', '/api/v1/stats', undefined, TOKEN)).body.totals.built, 2);
    } finally {
      await again.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('visitors must pass the verification before a new build; token holders and cached results need not', async () => {
    const fx = makeFixture();
    const seen: { secret: string | null; response: string | null }[] = [];
    let reachable = true;
    const withCaptcha = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return fx.fetch(input, init);
      if (!reachable) throw new Error('unreachable');
      const form = init?.body as URLSearchParams;
      seen.push({ secret: form.get('secret'), response: form.get('response') });
      return new Response(JSON.stringify({ success: form.get('response') === 'good' }), { status: 200 });
    }) as typeof fetch;
    const app = createApp(
      loadConfig({
        FWGEN_DATA_DIR: path.join(fx.dataDir, 'data'),
        FWGEN_UPSTREAM_URL: UPSTREAM,
        FWGEN_TOKENS: TOKEN,
        FWGEN_VERIFY_SIGNATURES: 'false',
        FWGEN_SANDBOX: SANDBOX,
        FWGEN_REQUESTS_PER_MINUTE: '1000000',
        FWGEN_BUILDS_PER_HOUR: '1000',
        FWGEN_MAX_PENDING_PER_CLIENT: '1000',
        FWGEN_TURNSTILE_SITE_KEY: 'site-key',
        FWGEN_TURNSTILE_SECRET: 'the-secret',
        FWGEN_WEB_DIR: fx.dataDir,
      }),
      withCaptcha,
      false,
    );
    await app.init();
    try {
      const post = (pkg: string, captcha?: string, token?: string) =>
        app.server.inject({
          method: 'POST',
          url: '/api/v1/build',
          payload: { ...REQUEST, packages: [pkg] },
          headers: {
            ...(captcha === undefined ? {} : { 'x-captcha-token': captcha }),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        });
      const overview = await call(app, 'GET', '/api/v1/overview');
      assert.deepEqual(overview.body.server.captcha, { provider: 'turnstile', site_key: 'site-key' });
      assert.ok(!JSON.stringify(overview.body).includes('the-secret'));

      const missing = await post('a');
      assert.equal(missing.statusCode, 403);
      assert.equal(missing.json().captcha_required, true);
      assert.equal(seen.length, 0, 'nothing is sent to the verification service without a response to check');
      assert.equal((await post('a', 'bad')).json().captcha_required, true);
      const ok = await post('a', 'good');
      assert.equal(ok.statusCode, 202);
      assert.deepEqual(seen, [
        { secret: 'the-secret', response: 'bad' },
        { secret: 'the-secret', response: 'good' },
      ]);
      // The same request again is answered from the queue, no verification needed.
      assert.equal((await post('a')).statusCode, 202);
      // Token holders are not asked.
      assert.equal((await post('b', undefined, TOKEN)).statusCode, 202);
      assert.equal(seen.length, 2);
      // An invalid request is turned away before the verification is spent.
      assert.equal(
        (await app.server.inject({ method: 'POST', url: '/api/v1/build', payload: { ...REQUEST, profile: 'nope' }, headers: { 'x-captcha-token': 'good' } })).statusCode,
        400,
      );
      assert.equal(seen.length, 2);
      // If the verification service is down, nothing is built.
      reachable = false;
      assert.equal((await post('c', 'good')).statusCode, 503);

      // The page is allowed to load the verification widget.
      writeFileSync(path.join(fx.dataDir, 'index.html'), '<!doctype html>');
      const page = await app.server.inject({ method: 'GET', url: '/' });
      const csp = String(page.headers['content-security-policy']);
      assert.match(csp, /script-src 'self' https:\/\/challenges\.cloudflare\.com/);
      assert.match(csp, /frame-src https:\/\/challenges\.cloudflare\.com/);
      // ...and to reach GitHub's API, for builds on the visitor's own Actions.
      assert.match(csp, /connect-src 'self'[^;]* https:\/\/api\.github\.com/);
      assert.deepEqual((await app.server.inject({ method: 'GET', url: '/api/v1/overview' })).json().github, { enabled: true });
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('requests sent together cannot get past the limits while their verification is checked', async () => {
    const fx = makeFixture();
    const slowCaptcha = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return fx.fetch(input, init);
      await new Promise((r) => setTimeout(r, 100));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;
    const app = createApp(
      loadConfig({
        FWGEN_DATA_DIR: path.join(fx.dataDir, 'data'),
        FWGEN_UPSTREAM_URL: UPSTREAM,
        FWGEN_VERIFY_SIGNATURES: 'false',
        FWGEN_SANDBOX: SANDBOX,
        FWGEN_REQUESTS_PER_MINUTE: '1000000',
        FWGEN_BUILDS_PER_HOUR: '2',
        FWGEN_MAX_PENDING_PER_CLIENT: '1000',
        FWGEN_TURNSTILE_SITE_KEY: 'site-key',
        FWGEN_TURNSTILE_SECRET: 'the-secret',
      }),
      slowCaptcha,
      false,
    );
    await app.init();
    try {
      // Warm the metadata so that every request reaches the verification at the same moment.
      await call(app, 'POST', '/api/v1/build', { ...REQUEST, profile: 'nope' });
      const replies = await Promise.all(
        ['a', 'b', 'c', 'd', 'e', 'f'].map((pkg) =>
          app.server.inject({
            method: 'POST',
            url: '/api/v1/build',
            payload: { ...REQUEST, packages: [`burst-${pkg}`] },
            headers: { 'x-captcha-token': `good-${pkg}` },
          }),
        ),
      );
      const statuses = replies.map((r) => r.statusCode).sort();
      assert.deepEqual(statuses, [202, 202, 429, 429, 429, 429]);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('configured targets are built at startup', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_PREWARM: 'fake/generic, nope/generic' });
    await app.init();
    try {
      let done = false;
      for (let i = 0; i < 200 && !done; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const { running, pending } = app.queue.counts();
        done = fx.fetches.some((u) => u.endsWith(IB_NAME)) && running === 0 && pending === 0;
      }
      assert.ok(done, 'the ImageBuilder was fetched without anyone asking');
      // The same request from a visitor is then answered at once.
      const res = await call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: [] });
      assert.equal(res.status, 200);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('snapshots are offered when enabled, and kept per upstream build', async () => {
    const fx = makeFixture();
    // The snapshot branch mirrors the release in this fixture.
    const snapshot = (async (input: string | URL | Request, init?: RequestInit) =>
      fx.fetch(String(input).replace('/releases/25.12-SNAPSHOT/', `/releases/${VERSION}/`), init)) as typeof fetch;
    const start = (env: Record<string, string>) =>
      createApp(
        loadConfig({
          FWGEN_DATA_DIR: path.join(fx.dataDir, 'data'),
          FWGEN_UPSTREAM_URL: UPSTREAM,
          FWGEN_VERIFY_SIGNATURES: 'false',
          FWGEN_SANDBOX: SANDBOX,
          FWGEN_REQUESTS_PER_MINUTE: '1000000',
          ...env,
        }),
        snapshot,
        false,
      );

    const off = start({});
    await off.init();
    try {
      assert.deepEqual((await call(off, 'GET', '/api/v1/overview')).body.versions, [VERSION, '24.10.7']);
      assert.equal((await call(off, 'POST', '/api/v1/build', { ...REQUEST, version: '25.12-SNAPSHOT' })).status, 400);
    } finally {
      await off.shutdown();
    }

    const on = start({ FWGEN_SNAPSHOTS: 'true' });
    await on.init();
    try {
      const overview = await call(on, 'GET', '/api/v1/overview');
      assert.deepEqual(overview.body.versions, [VERSION, '24.10.7', '25.12-SNAPSHOT', '24.10-SNAPSHOT', 'SNAPSHOT']);
      assert.equal(overview.body.default_version, VERSION);
      assert.equal((await call(on, 'GET', '/api/v1/meta/25.12-SNAPSHOT/overview')).status, 200);
      const res = await build(on, { version: '25.12-SNAPSHOT', packages: ['vim'] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const kept = readdirSync(path.join(fx.dataDir, 'data', 'ib', '25.12-SNAPSHOT'));
      assert.equal(kept.length, 1);
      assert.match(kept[0]!, /^fake-generic@[0-9a-f]{16}$/);
    } finally {
      await on.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

describe('fwgen snapshots on mirrors', { skip }, () => {
  test('a snapshot is taken from a download server that has it', async () => {
    const fx = makeFixture();
    const MIRROR = 'https://releases-only.test';
    const routed = (async (input: string | URL | Request, init?: RequestInit) => {
      let url = String(input);
      if (url.startsWith(MIRROR)) {
        // This mirror carries releases but no snapshots.
        if (url.includes('-SNAPSHOT/')) return new Response('not found', { status: 404 });
        url = UPSTREAM + url.slice(MIRROR.length);
      }
      return fx.fetch(url.replace('/releases/25.12-SNAPSHOT/', `/releases/${VERSION}/`), init);
    }) as typeof fetch;
    const app = createApp(
      loadConfig({
        FWGEN_DATA_DIR: path.join(fx.dataDir, 'data'),
        FWGEN_UPSTREAM_URL: `${MIRROR}, ${UPSTREAM}`,
        FWGEN_VERIFY_SIGNATURES: 'false',
        FWGEN_SANDBOX: SANDBOX,
        FWGEN_SNAPSHOTS: 'true',
        FWGEN_REQUESTS_PER_MINUTE: '1000000',
      }),
      routed,
      false,
    );
    await app.init();
    try {
      assert.equal((await call(app, 'GET', '/api/v1/overview')).body.upstream_url, MIRROR);
      const release = await build(app, { packages: ['vim'] });
      assert.equal(release.status, 200, JSON.stringify(release.body));
      assert.match(await artifact(app, release.body.bin_dir, 'repositories.txt'), /^https:\/\/releases-only\.test\/releases/);
      const snapshot = await build(app, { version: '25.12-SNAPSHOT', packages: ['vim'] });
      assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
      // Its packages come from the server that has the snapshot, not from the mirror.
      assert.match(await artifact(app, snapshot.body.bin_dir, 'repositories.txt'), /^https:\/\/upstream\.test\/releases/);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});

describe('fwgen administration', { skip }, () => {
  const ADMIN = 'admin-password-0123456789';
  type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
  const admin = async (app: App, method: Method, url: string, payload?: unknown, password: string | null = ADMIN) => {
    const res = await app.server.inject({
      method,
      url: `/api/v1/admin${url}`,
      payload: payload as object | undefined,
      headers: password === null ? {} : { authorization: `Bearer ${password}` },
    });
    return { status: res.statusCode, body: res.json() as Record<string, any>, headers: res.headers };
  };
  const trusted = async (app: App, token: string) =>
    (await call(app, 'GET', '/api/v1/overview', undefined, token)).body.server.trusted as boolean;

  test('is not there unless a password is configured', async () => {
    const fx = makeFixture();
    const app = makeApp(fx);
    await app.init();
    try {
      assert.equal((await call(app, 'GET', '/api/v1/overview')).body.admin, null);
      assert.equal((await admin(app, 'GET', '/tokens')).status, 404);
      assert.equal((await admin(app, 'POST', '/tokens', { name: 'x' })).status, 404);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('shows usage and disk figures behind the password', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_ADMIN_PASSWORD: ADMIN });
    await app.init();
    try {
      assert.equal((await admin(app, 'GET', '/stats', undefined, null)).status, 401);
      assert.equal((await admin(app, 'GET', '/stats', undefined, TOKEN)).status, 401);
      const res = await build(app, { packages: ['vim'] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const stats = await admin(app, 'GET', '/stats');
      assert.equal(stats.status, 200, JSON.stringify(stats.body));
      assert.equal(stats.headers['cache-control'], 'no-store');
      assert.equal(stats.body.totals.built, 1);
      assert.deepEqual(stats.body.top_devices, [{ device: `${VERSION} fake/generic fake_router`, builds: 1 }]);
      assert.ok(stats.body.disk.free_mb > 0 && stats.body.disk.total_mb >= stats.body.disk.free_mb);
      assert.equal(typeof stats.body.disk.used_mb.imagebuilders, 'number');
      assert.equal(typeof stats.body.disk.used_mb.results, 'number');
      assert.deepEqual(stats.body.queue, { pending: 0, running: 0, max_pending: stats.body.queue.max_pending });
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('creates, disables and deletes tokens, which work at once and survive a restart', async () => {
    const fx = makeFixture();
    const env = { FWGEN_ADMIN_PASSWORD: ADMIN };
    let app = makeApp(fx, env);
    await app.init();
    try {
      assert.deepEqual((await call(app, 'GET', '/api/v1/overview')).body.admin, { enabled: true });

      // Nothing without the password; an access token is not the password.
      assert.equal((await admin(app, 'GET', '/tokens', undefined, null)).status, 401);
      assert.equal((await admin(app, 'GET', '/tokens', undefined, TOKEN)).status, 401);
      assert.equal((await admin(app, 'POST', '/tokens', { name: 'x' }, 'wrong-password-000')).status, 401);

      const empty = await admin(app, 'GET', '/tokens');
      assert.equal(empty.status, 200);
      assert.equal(empty.headers['cache-control'], 'no-store');
      assert.deepEqual(empty.body.tokens, []);
      assert.deepEqual(empty.body.configured, [{ name: 'env-1', source: 'env', files: true }]);
      assert.equal(empty.body.allow_files, true);

      const made = await admin(app, 'POST', '/tokens', { name: 'alice', builds_per_hour: 1, files: true });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const alice = made.body.token as string;
      assert.match(alice, /^[0-9a-f]{48}$/);
      assert.equal(made.body.entry.name, 'alice');
      assert.equal(made.body.entry.sha256, undefined);
      const id = made.body.entry.id as string;

      // It works straight away, with its own allowance.
      assert.equal(await trusted(app, alice), true);
      const post = (pkg: string) => call(app, 'POST', '/api/v1/build', { ...REQUEST, packages: [pkg] }, alice);
      assert.equal((await post('a')).status, 202);
      assert.equal((await post('b')).status, 429);

      // The list never gives the token or its hash back, and shows when it was last used.
      const listed = await admin(app, 'GET', '/tokens');
      assert.equal(listed.body.tokens.length, 1);
      assert.ok(!JSON.stringify(listed.body).includes(alice));
      assert.equal(listed.body.tokens[0].sha256, undefined);
      assert.equal(listed.body.tokens[0].builds_per_hour, 1);
      assert.ok(listed.body.tokens[0].last_used);

      assert.equal((await admin(app, 'POST', '/tokens', { name: 'alice' })).status, 409);
      assert.equal((await admin(app, 'POST', '/tokens', { name: 'env-1' })).status, 409);
      assert.equal((await admin(app, 'POST', '/tokens', { name: '' })).status, 400);
      assert.equal((await admin(app, 'POST', '/tokens', { name: 'x', expires: '2020-01-01' })).status, 400);

      // Switched off and on again.
      assert.equal((await admin(app, 'PATCH', `/tokens/${id}`, { disabled: true })).body.entry.disabled, true);
      assert.equal(await trusted(app, alice), false);
      assert.equal((await admin(app, 'PATCH', `/tokens/${id}`, { disabled: false })).status, 200);
      assert.equal(await trusted(app, alice), true);
      assert.equal((await admin(app, 'PATCH', `/tokens/${id}`, { disabled: 'yes' })).status, 400);
      assert.equal((await admin(app, 'PATCH', '/tokens/0000000000000000', { disabled: true })).status, 404);

      // A restart keeps it; the file holds no token.
      await app.shutdown();
      const file = path.join(fx.dataDir, 'data', 'tokens.json');
      assert.ok(!readFileSync(file, 'utf8').includes(alice));
      app = makeApp(fx, env);
      await app.init();
      assert.equal(await trusted(app, alice), true);

      assert.equal((await admin(app, 'DELETE', `/tokens/${id}`)).status, 200);
      assert.equal(await trusted(app, alice), false);
      assert.equal((await admin(app, 'DELETE', `/tokens/${id}`)).status, 404);
      assert.deepEqual((await admin(app, 'GET', '/tokens')).body.tokens, []);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('makes a client wait after repeated wrong passwords', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_ADMIN_PASSWORD: ADMIN });
    await app.init();
    try {
      for (let i = 0; i < 5; i++) {
        assert.equal((await admin(app, 'GET', '/tokens', undefined, `wrong-password-${i}`)).status, 401);
      }
      // Now even the right password has to wait.
      const blocked = await admin(app, 'GET', '/tokens');
      assert.equal(blocked.status, 429);
      assert.ok(blocked.body.retry_after > 800 && blocked.body.retry_after <= 900);
      assert.equal(blocked.headers['retry-after'], String(blocked.body.retry_after));
      // The rest of the site is unaffected.
      assert.equal((await call(app, 'GET', '/api/v1/overview')).status, 200);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });

  test('a private site may start without tokens when they can be created on the page', async () => {
    const fx = makeFixture();
    const app = makeApp(fx, { FWGEN_ADMIN_PASSWORD: ADMIN, FWGEN_TOKEN_REQUIRED: 'true', FWGEN_TOKENS: '' });
    await app.init();
    try {
      assert.equal((await call(app, 'POST', '/api/v1/build', REQUEST)).status, 401);
      const made = await admin(app, 'POST', '/tokens', { name: 'first' });
      assert.equal((await call(app, 'POST', '/api/v1/build', REQUEST, made.body.token)).status, 202);
    } finally {
      await app.shutdown();
      rmSync(fx.dataDir, { recursive: true, force: true });
    }
  });
});
