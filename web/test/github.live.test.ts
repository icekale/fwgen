// 在真的 GitHub 上走一遍：连接仓库、触发构建、等它完成、读回结果。
// 只在给了令牌时运行，会消耗几分钟 Actions 额度：
//   FWGEN_GITHUB_TOKEN=$(gh auth token) npx vitest run test/github.live.test.ts
// FWGEN_GITHUB_REPO 可以指定仓库（默认 fwgen-builder，没有会新建一个私有仓库）。
import { describe, expect, it } from 'vitest';
import { githubBuildStatus, githubConnect, githubDispatch, githubImageUrl } from '../src/github/client';
import type { BuildRequest } from '../src/types';

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const token = env.FWGEN_GITHUB_TOKEN ?? '';

const request: BuildRequest = {
  version: '25.12.2',
  target: 'x86/64',
  profile: 'generic',
  packages: ['luci', 'luci-app-ttyd', '-ppp', '-ppp-mod-pppoe'],
  diff_packages: false,
  defaults: "#!/bin/sh\nuci set system.@system[0].hostname='fwgen-live'\nuci commit system\nexit 0\n",
  rootfs_size_mb: 256,
  image: { filesystems: ['squashfs'], boot: ['efi'], formats: ['qcow2'] },
};

describe.skipIf(!token)('against the real GitHub', () => {
  it('builds a firmware in the connected repository and reads the result back', { timeout: 40 * 60_000 }, async () => {
    const connection = await githubConnect(token, env.FWGEN_GITHUB_REPO ?? '');
    console.log(`connected: ${connection.owner}/${connection.repo} private=${connection.private} created=${connection.created}`);
    expect(connection.private).toBe(true);
    // 再连一次不应该再改动什么。
    expect((await githubConnect(token, `${connection.owner}/${connection.repo}`)).created).toBe(false);

    const target = { token, owner: connection.owner, repo: connection.repo, branch: connection.branch };
    const started = Date.now();
    const posted = await githubDispatch(target, request);
    const id = posted.request_hash!;
    console.log(`dispatched ${id}`);

    let last = '';
    let response = posted;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      response = await githubBuildStatus(target, id);
      const state = `${response.status} ${response.imagebuilder_status ?? ''}`;
      if (state !== last) {
        console.log(`${Math.round((Date.now() - started) / 1000)}s: ${state} ${response.log_url ?? ''}`);
        last = state;
      }
      if (response.status !== 202) break;
    }

    expect(response.status, `${response.detail}\n${response.stderr ?? ''}`).toBe(200);
    expect(response.version_number).toBe('25.12.2');
    expect(response.manifest?.['luci-app-ttyd']).toBeTruthy();
    expect(response.manifest?.ppp).toBeUndefined();
    const names = (response.images ?? []).map((image) => image.name);
    console.log(`images: ${names.join(', ')}`);
    expect(names.some((name) => name.endsWith('combined-efi.img.gz'))).toBe(true);
    expect(names.some((name) => name.endsWith('.qcow2'))).toBe(true);
    // 没要的种类不应该出现。
    expect(names.some((name) => /ext4|vmdk/.test(name))).toBe(false);
    console.log(`download: ${githubImageUrl(target, response.bin_dir!, names[0]!)}`);
  });

  it('reports why a build with an unknown package failed', { timeout: 40 * 60_000 }, async () => {
    const connection = await githubConnect(token, env.FWGEN_GITHUB_REPO ?? '');
    const target = { token, owner: connection.owner, repo: connection.repo, branch: connection.branch };
    const posted = await githubDispatch(target, { ...request, packages: ['no-such-package-xyz'], image: undefined });
    let response = posted;
    do {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      response = await githubBuildStatus(target, posted.request_hash!);
    } while (response.status === 202);
    console.log(`failed build: ${response.status} ${response.detail}\n${response.stderr ?? ''}`);
    expect(response.status).toBe(500);
    expect(response.detail).toBe('The package selection could not be resolved');
    expect(response.stderr).toContain('no-such-package-xyz');
  });
});
