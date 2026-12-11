# fwgen — ImmortalWrt 固件在线定制

选机型、勾软件包、填系统选项，在线生成 ImmortalWrt 固件。固件由 ImmortalWrt 官方发布的
ImageBuilder 在服务器上生成，机型和软件包列表直接读官方元数据，所以官方支持的机型都能选。

页面里可以在三个构建后端之间切换：

- **自建后端**（本项目的 `server/`）：支持全部选项，包括镜像格式选择、第三方软件和自定义文件包。
- **官方 ASU**（`sysupgrade.immortalwrt.org`）：请求由浏览器直接发给官方服务器，不经过本站。
  只支持官方软件包、首次启动脚本和根分区大小。
- **GitHub Actions**：在访客自己的 GitHub 仓库里构建，用的是访客自己的 Actions 额度，见「用 GitHub Actions 构建」。

## 目录

| 路径 | 内容 |
| --- | --- |
| `server/` | 后端：Node.js 22 + Fastify，TypeScript 源码由 Node 直接运行，无需编译 |
| `web/` | 前端：Vue 3 + Vite，构建产物在 `web/dist`，由后端托管 |
| `docs/api.md` | HTTP 接口说明（与 OpenWrt ASU 兼容） |
| `config/` | 可选配置的示例：第三方软件源、访问令牌 |
| `docker/seccomp.json` | 容器用的 seccomp 配置，见「构建隔离」 |
| `Dockerfile`、`docker-compose.yml`、`.env.example` | 部署 |

## 部署到 Linux 服务器

需要 Docker 和 Docker Compose。建议至少 2 核、4 GB 内存、40 GB 磁盘。

```sh
cp .env.example .env      # 按注释修改
docker compose up -d --build
```

服务只监听本机的 `127.0.0.1:8787`，对外访问需要在前面放一个带 HTTPS 的反向代理。以 Caddy 为例：

```
fw.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

上线前要确认的几项：

- **`FWGEN_TRUST_PROXY`**。限流按访客 IP 计算，服务要靠它知道该相信谁传来的 `X-Forwarded-For`。
  没设对的话，所有访客会被当成同一个人，共用一份额度。`.env.example` 里的值适用于上面这种部署方式。
- **`FWGEN_UPSTREAM_URL`**。可以填多个下载服务器让服务自己选，见「上游下载服务器」。
- **`FWGEN_PREWARM`**。某个平台第一次构建要先下载 ImageBuilder 和两百多个软件包，需要两到五分钟。
  把常用平台写在这里（如 `x86/64`），服务启动后会先自己构建一次，访客就不用等这一趟。
- **`FWGEN_SOURCES_FILE`**。要不要提供 iStore 等第三方软件，见「第三方软件源」。
- **`FWGEN_TOKENS`**。给自己留一个访问令牌，见「访问令牌」。
- **`FWGEN_CONCURRENCY`**。同时进行的构建数，默认 2。同一机型的构建也可以并行。

数据都在 `fwgen-data` 卷里：ImageBuilder 缓存、下载过的软件包、构建记录、生成的固件、限流记录和统计。
重启不会丢失已完成的构建，被打断的构建会在启动后重新排队。

容器带健康检查（`/healthz`），`docker compose ps` 里能看到状态。

如果容器启动后马上退出，先看 `docker compose logs`：最常见的原因是宿主机不允许创建沙箱，见下一节。

## 构建隔离

每次构建都在自己的沙箱（bubblewrap）里进行：

- 看不到服务的文件、令牌和进程，也看不到别的构建。
- 用的是 ImageBuilder 的一份私有副本，构建结束就丢弃。缓存的 ImageBuilder 始终保持上游发布时的原样，
  一次构建留不下任何东西给下一次。
- 已下载的软件包缓存对构建是只读的。包管理器安装前会按签名过的索引校验每个包；发现坏包时服务会清空缓存。
- 构建输出目录里只保留普通文件，链接之类的一律丢弃后才对外提供下载。

沙箱不隔离网络：构建要下载软件包，所以也能访问服务器能访问的内网地址。部署在云上时，
建议在主机防火墙里禁止容器访问云厂商的元数据地址（`169.254.169.254`）。

在 Docker 里创建沙箱需要几个默认被禁止的系统调用，`docker-compose.yml` 为此做了两件事：

- 用 `docker/seccomp.json` 代替默认的 seccomp 配置。它是 Docker 默认配置加上创建命名空间和挂载所需的那几个调用。
- 对这个容器关闭 AppArmor 限制（Docker 默认的 AppArmor 配置禁止挂载）。

容器里的服务仍然以普通用户运行，没有任何特权能力。

沙箱依赖宿主机允许「非特权用户命名空间」。Ubuntu 23.10 及以后的宿主机默认限制它，需要先放开：

```sh
echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-fwgen.conf
sudo sysctl --system
```

沙箱起不来时服务会拒绝启动，并在日志里说明原因。这套配置在没有 AppArmor 的 Docker 主机上验证过；
带 AppArmor 的主机（Ubuntu、Debian）上还没有验证。

不用 Docker 时需要自己安装 bubblewrap 0.11 或更新的版本（Ubuntu 24.04 自带的是 0.9，要从源码编译，
做法见 `Dockerfile`）。`FWGEN_SANDBOX=off` 可以关掉沙箱，只适合开发：这时每次构建要完整复制一份
ImageBuilder，第三方软件包和文件包里的脚本也会以服务自身的权限运行。

## 上游下载服务器

机型列表、ImageBuilder 和软件包都从 `FWGEN_UPSTREAM_URL` 指向的下载服务器取。可以只写一个，
也可以写多个（逗号分隔），由服务器自己挑：

```sh
FWGEN_UPSTREAM_URL=https://downloads.immortalwrt.org,https://mirror.nju.edu.cn/immortalwrt,https://mirrors.ustc.edu.cn/immortalwrt
```

- 启动时和之后每小时测一次。启动时先用排在最前面的；正在用的那个连不上、缺少最新版本或明显比别的慢时，才换成最快的。
- 全都连不上时保持原来的选择，已缓存的机型和软件包列表继续可用。
- 当前实际用的是哪个，看启动日志里的 `download servers measured`，或 `/api/v1/overview` 的 `upstream_url`。
- 每个地址都必须是 `downloads.immortalwrt.org` 的镜像，目录结构相同。
- 镜像站可能比官方晚一点同步（测试时南京大学镜像的 luci 源比官方少 14 个包）。
- 有的镜像不带快照版本。开了快照时，服务会在列表里找一个有的来用。

**来源校验**：ImmortalWrt 用自己的密钥给每个平台的校验和清单签名。服务内置了 24.10、25.12 和快照三把公钥，
下载 ImageBuilder 前先验签名，再按清单核对 ImageBuilder 和机型数据的校验和；软件包则由 ImageBuilder
自带的密钥校验。所以镜像站即使被篡改，改过的内容也进不了固件。将来新的版本系列换了密钥而本项目还没更新时，
把新公钥填进 `FWGEN_UPSTREAM_KEYS` 即可。

## 用 GitHub Actions 构建

访客可以不用本站的构建队列，改在自己的 GitHub 账号里构建：在页面上选「GitHub Actions」，填一个 GitHub 访问令牌，
之后每次构建都是他自己仓库里的一次 Actions 运行，消耗的是他自己的额度。

- **令牌不经过本站。** 它只保存在访客的浏览器里，由浏览器直接发给 `api.github.com`。
- **连接时做的事**：核对令牌；在访客账号下找名为 `fwgen-builder` 的仓库（名字可改），没有就新建一个**私有**仓库；
  把构建流程文件 `.github/workflows/fwgen-build.yml` 放进去。流程文件随本站更新：每次构建前页面都会核对仓库里的那份，不一致就替换。
- **令牌需要的权限**：经典令牌要 `repo` 和 `workflow`。细粒度令牌不能自动建仓库，要先手工建好，
  再授予该仓库 Actions、Contents、Workflows 的读写权限。
- **构建过程**和自建后端一样：从 `downloads.immortalwrt.org` 下载 ImageBuilder，校验 ImmortalWrt 的签名和校验和，
  再生成固件。结果发布成仓库里的一个 Release（标签 `fwgen-<标识>`），只保留最近 10 次；
  清理时只动标签形如 `fwgen-<16 位十六进制>` 的 Release，仓库里别的发布不受影响，构建也不会成为仓库的「Latest release」。
- **支持的选项**：官方源里的软件包、首次启动脚本、根分区大小、x86 的镜像选项。第三方软件源和自定义文件包不支持。
- **私有仓库**：下载固件前要在浏览器里登录 GitHub。私有仓库的 Actions 用的是账号的免费额度（免费账号每月 2000 分钟，
  一次构建约 3 到 5 分钟）；公开仓库不限额度，但固件所有人都能下载，其中包括写进去的宽带和 WiFi 密码，页面上会提醒。
- 构建请求（含首次启动脚本）是作为运行的输入交给 GitHub 的，流程从不把它打印到日志里。
- 页面上看不到实时日志，但有到 GitHub 运行页面的链接；失败原因会显示在页面上。
- 构建页面的地址里带着仓库名（`#/build/github/<所有者>/<仓库>/<标识>`），以后换了连接的仓库，旧地址仍然指向原来的仓库。
  查看它需要一个看得到该仓库的令牌；令牌失效时页面会提示重新连接。

不想提供这个功能时设 `FWGEN_GITHUB_ACTIONS=false`。构建脚本在 `web/src/github/build.sh`，可以在本机直接运行，
用法见文件开头和「测试」一节。

## 快照版本

`FWGEN_SNAPSHOTS=true` 后，版本列表里会多出各发布分支的快照（如 `25.12-SNAPSHOT`）和开发分支的 `SNAPSHOT`。
快照每天由上游重新编译，软件包随时在变，可能无法使用，页面上选中时会有提示。
服务按上游的每次编译分别缓存 ImageBuilder，旧的自然淘汰。

## 第三方软件源

默认只提供 ImmortalWrt 官方源里的包。要加 iStore 这类第三方软件，把 `config/sources.example.json`
复制成 `config/sources.json`，按需修改，再设置 `FWGEN_SOURCES_FILE=/config/sources.json`
（不用 Docker 时写实际路径）。改完重启服务生效；文件有错服务会拒绝启动并指出是哪一项。

示例文件里配好了 iStore 和 Nikki。页面上会多出「第三方软件」一组，勾选即可；这些包也可以在「自定义软件包」里手写。
它们只有自建后端能装，切到官方 ASU 时这一组会隐藏，勾选的第三方包也不会发给官方 ASU。

软件源有两种：

| 类型 | 用途 | 来源可信靠什么 |
| --- | --- | --- |
| `feed` | 一个带签名的软件仓库，始终安装仓库里的最新版 | 必须提供仓库的公钥，签名不对的仓库会被忽略 |
| `files` | 按网址下载的包文件，或装着包文件的压缩包（tar.gz、zip、makeself 的 `.run`） | 建议写 `sha256` 锁定内容 |

每一项的字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 小写字母、数字、下划线，不能重复 |
| `type` | `feed` 或 `files` |
| `format` | `apk`（25.12 及以后）或 `ipk`（24.10）。一个软件源只对包格式相符的版本生效 |
| `series` | 可选，限定版本系列，如 `["25.12"]` |
| `architectures` | 可选，限定软件包架构，如 `["x86_64"]`。包与架构有关时一定要写 |
| `url` | 仅 `feed`：仓库目录的网址 |
| `key` | 仅 `feed`：公钥内容。`apk` 用 PEM，`ipk` 用 usign 公钥（`RW` 开头的那一行） |
| `files` | 仅 `files`：网址列表，或 `{ "url", "sha256", "unpack" }`。压缩包要写 `"unpack": true` |
| `featured` | 可选，页面上做成一键勾选的包：包名，或 `{ "name", "title": { "zh", "en" } }` |

网址里可以用 `{arch}`、`{version}`、`{series}`、`{target}`、`{subtarget}`，构建时换成当前机型的值，
例如 `https://example.org/openwrt-{series}/{arch}/feed`。

几点说明：

- **第三方软件包会被装进固件、以 root 运行。** 另外，ImageBuilder 组装固件时会在服务器上运行每个已安装包的
  安装后脚本和启动脚本；这一步在沙箱里进行，碰不到服务和别人的构建，但那一次构建出的固件完全由这些包决定。
  只加你信得过的来源。
- `.run` 文件只会被解包，里面的安装脚本不会运行。
- `files` 不写 `sha256` 时每 12 小时重新下载一次，内容变了就用新的；写了就只接受完全相同的文件。
- 某个软件源连不上时，它的包暂时从页面上消失，其他构建不受影响。
- 示例里 25.12 的 iStore 用的是 iStore 官方的签名仓库，会跟随它更新；24.10 的 iStore 仓库没有公布签名公钥，
  所以改用锁定校验和的固定文件（版本 0.2.0-r3，装好后可以在 iStore 里自行升级）。
- 改了软件源文件之后，旧的构建结果不会再被复用。

## 访问令牌

持有令牌的请求不受访客限流约束、不需要人机验证、可以看统计；令牌允许时还能上传文件包。有两种给法：

- **`FWGEN_TOKENS`**：写在环境变量里，逗号分隔，没有额度限制，可以用文件包。改动要重启。
- **`FWGEN_TOKENS_FILE`**：一个 JSON 文件，格式见 `config/tokens.example.json`。每个令牌有名字，可以单独设
  每小时构建次数（`builds_per_hour`）、到期日（`expires`）、是否允许文件包（`files`）。
  文件改动后几秒内生效，增删令牌不用重启；改坏了会保留上一次的内容并在日志里报错。
  `token` 可以换成 `sha256`，这样文件里不出现令牌本身。

生成令牌：`openssl rand -hex 24`。`FWGEN_TOKEN_REQUIRED=true` 时没有令牌不能构建，站点变成私有。

## 防滥用

没有令牌的访客受这些限制（都可以在 `.env` 里调）：

- 每个访客每小时最多发起 6 次新构建。内容完全相同的请求直接返回已有结果，不计数。重启服务不会清零。
- 每个访客同时最多有 2 个构建在排队或进行中。
- 队列满 20 个后拒绝新请求。
- 单次构建最长 20 分钟，根分区最大 2048 MB，首次启动脚本最长 20480 字符。
- 生成的固件保留 24 小时，总量超过 20 GB 时先删最旧的。

IPv6 访客按 /64 归并。

**人机验证**：填上 `FWGEN_TURNSTILE_SITE_KEY` 和 `FWGEN_TURNSTILE_SECRET`（在 Cloudflare 后台免费申请 Turnstile）后，
没有令牌的访客每次发起新构建前要通过一次验证；取已有结果不需要。验证服务连不上时不放行。
访客的浏览器需要能访问 `challenges.cloudflare.com`。

## 运行状况

- `GET /healthz`：服务就绪且数据目录可写时返回 200，供负载均衡和容器健康检查用。
- `GET /api/v1/stats`（需要令牌）：构建成功、失败、命中缓存、被拒绝的次数，按天的明细，平均构建时长和最常构建的机型。
  只统计构建本身，不记录访客信息。

```sh
curl -H "Authorization: Bearer <令牌>" https://fw.example.com/api/v1/stats
```

## 安全说明

- 软件包只能来自上游软件源和站点自己配置的第三方软件源，访客不能指定软件源。包名、机型、版本在进入构建命令前
  都按白名单校验，构建命令不经过 shell。
- 构建在沙箱里进行，拿不到服务的环境变量和文件，见「构建隔离」。
- 上游的校验和清单要通过签名校验才被采信，见「上游下载服务器」。
- 首次启动脚本只在刷入固件的设备上执行，不在服务器上执行。
- 自定义文件包里的启动脚本会在组装固件时执行（在沙箱里）。这个功能默认关闭，开启后也只对允许的令牌开放。
- 后台密码在浏览器里算成 sha512-crypt 哈希后才提交，服务器收不到明文。
  PPPoE 和 WiFi 密码会以明文写进首次启动脚本（固件里本来也是明文保存的），构建结束后服务器会把脚本从记录里删掉。
- 分享链接和导出的配置文件不包含密码和令牌。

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
