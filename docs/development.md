# 开发文档

## 本地开发

后端要在 Linux 上运行（ImageBuilder 只有 Linux 版），需要 Node.js 22.18 以上、OpenWrt 的常规构建依赖
和 bubblewrap 0.11 以上（都见 `Dockerfile`）。

```sh
cd web && npm install && npm run build
cd ../server && npm install
FWGEN_DATA_DIR=/srv/fwgen/data FWGEN_WEB_DIR=../web/dist npm start
```

数据目录的路径不能含空格（make 处理不了），也不要放在 Windows 挂载的盘上。

前端单独开发时用 `npm run dev`，它会把 `/api` 和 `/store` 代理到 `127.0.0.1:8787`。

命令行提交一次构建并等待结果：

```sh
node server/scripts/build-cli.mjs '{"version":"25.12.2","target":"x86/64","profile":"generic","packages":["luci-app-ttyd"]}'
```

## 测试

```sh
cd server && npm run typecheck && npm test   # 集成测试需要 Linux（用到 make、tar、zstd、bwrap）
cd web && npm run build && npm test
```

后端的集成测试用一个假的上游和假的 ImageBuilder 把下载、校验、解压、沙箱、构建、存储整条链路跑一遍，不访问网络。
`FWGEN_TEST_SANDBOX=off npm test` 在没有 bubblewrap 的机器上跳过沙箱。

`npm run test:e2e`（在 `server/` 里）用真的 ImageBuilder 构建一个 x86-64 固件，要联网，耗时几分钟；
可以用 `FWGEN_E2E_UPSTREAM` 指定下载服务器。

GitHub Actions 里跑的构建脚本可以在本机试（要联网，需要 jq 和 ImageBuilder 的那些依赖）：

```sh
export FWGEN_WORK=/tmp/fwgen-gh FWGEN_REQUEST_FILE=request.json FWGEN_REQUEST_ID=0123456789abcdef FWGEN_DRY_RUN=1
for step in prepare manifest image publish; do bash web/src/github/build.sh $step; done
```

`request.json` 是一份构建请求，格式同 `POST /api/v1/build` 的请求体。`FWGEN_DRY_RUN` 让最后一步不去发布 Release。

在真的 GitHub 上走一遍（会在令牌所属账号下建私有仓库 `fwgen-builder`，跑两次构建，消耗几分钟 Actions 额度）：

```sh
cd web && FWGEN_GITHUB_TOKEN=$(gh auth token) npx vitest run test/github.live.test.ts
```

不给令牌时这个测试自动跳过。

`.github/workflows/ci.yml` 在每次推送时跑类型检查、两边的测试和 Docker 镜像构建。

## 目录

| 路径 | 内容 |
| --- | --- |
| `server/src` | 后端源码：接口、队列、ImageBuilder 的下载校验与缓存、沙箱、软件源、限流、统计 |
| `server/test` | 后端测试：单元测试、不联网的集成测试、联网的端到端测试 |
| `web/src` | 前端源码：页面组件、表单状态、首次启动脚本生成、三个构建后端的访问 |
| `web/src/github` | GitHub Actions 后端：GitHub 接口访问、流程文件、在 Actions 里运行的构建脚本 |
| `web/test` | 前端测试 |
