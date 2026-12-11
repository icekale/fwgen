// Builds a real x86-64 firmware with a real ImageBuilder, through the HTTP API.
// Needs Linux, the network, and a few minutes. Run with: npm run test:e2e
//
//   FWGEN_E2E_UPSTREAM   download server to use (default: the official one)
//   FWGEN_TEST_SANDBOX   "off" to run without the build sandbox
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';

const MINUTE = 60_000;

test('a real firmware is built, signed data verified, and can be downloaded', { timeout: 30 * MINUTE }, async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'fwgen-e2e-'));
  const app = createApp(
    loadConfig({
      FWGEN_DATA_DIR: dataDir,
      FWGEN_SANDBOX: process.env.FWGEN_TEST_SANDBOX ?? 'on',
      ...(process.env.FWGEN_E2E_UPSTREAM ? { FWGEN_UPSTREAM_URL: process.env.FWGEN_E2E_UPSTREAM } : {}),
    }),
    fetch,
    false,
  );
  await app.init();
  try {
    const overview = (await app.server.inject({ method: 'GET', url: '/api/v1/overview' })).json();
    const posted = await app.server.inject({
      method: 'POST',
      url: '/api/v1/build',
      payload: {
        version: overview.default_version,
        target: 'x86/64',
        profile: 'generic',
        packages: ['luci-app-ttyd', '-ppp', '-ppp-mod-pppoe'],
        defaults: '#!/bin/sh\ntouch /etc/fwgen-e2e\n',
        image: { filesystems: ['squashfs'], boot: ['efi'], formats: [] },
      },
    });
    assert.equal(posted.statusCode, 202, posted.body);
    const hash = posted.json().request_hash;

    let result;
    for (;;) {
      result = await app.server.inject({ method: 'GET', url: `/api/v1/build/${hash}` });
      if (result.statusCode !== 202) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    const body = result.json();
    assert.equal(result.statusCode, 200, `${body.detail}\n${String(body.stderr).slice(-2000)}`);
    assert.ok(body.manifest['luci-app-ttyd'], 'the requested package is installed');
    assert.equal(body.manifest.ppp, undefined, 'the removed package is not');
    assert.equal(body.version_number, overview.default_version);

    const image = body.images.find((i: { type: string }) => i.type === 'combined-efi');
    assert.ok(image, `no combined-efi image among ${body.images.map((i: { name: string }) => i.name).join(', ')}`);
    assert.ok(image.size > 5 * 1024 * 1024);
    // The start of the file is a gzip header.
    const head = await app.server.inject({
      method: 'GET',
      url: `/store/${body.bin_dir}/${image.name}`,
      headers: { range: 'bytes=0-1' },
    });
    assert.equal(head.statusCode, 206);
    assert.deepEqual([...head.rawPayload], [0x1f, 0x8b]);
  } finally {
    await app.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
