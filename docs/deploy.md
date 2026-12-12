# 部署与运维

面向站点的部署者。访客怎么用页面见[使用指南](usage.md)，接口见 [api.md](api.md)，改代码和跑测试见[开发文档](development.md)。

## 部署到 Linux 服务器

需要 Docker 和 Docker Compose。建议至少 2 核、4 GB 内存、40 GB 磁盘。

```sh
cp .env.example .env      # 按注释修改
docker compose pull       # 拉取现成的镜像
docker compose up -d
```

这样用的是 CI 发布的现成镜像 `ghcr.io/icekale/fwgen:latest`（main 分支每次通过测试后更新）。
想用自己改过的代码，把最后两行换成 `docker compose up -d --build`，在服务器上从源码构建。
以后升级：`git pull && docker compose pull && docker compose up -d`。

服务器必须是 x86-64 的：ImmortalWrt 的 ImageBuilder 只有 x86-64 版本，ARM 服务器跑不了。

服务只监听本机的 `127.0.0.1:8787`，对外访问需要在前面放一个带 HTTPS 的反向代理。以 Caddy 为例：

```
fw.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

用 Nginx 时，`location` 里**必须**有下面这一行。没有它，访客自己发来的 `X-Forwarded-For` 会原样传给服务，
每个人都能随便自称是谁，限流就形同虚设：

```
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

8787 已被别的服务占用时，在 `.env` 里改 `FWGEN_HOST_PORT`。机器比较小、还跑着别的服务时，用 `FWGEN_MEM_LIMIT`
限制容器的内存，并把 `FWGEN_CONCURRENCY` 设为 1。实测在 2 核、2 GB 内存的机器上可以这样运行：
某个平台的第一次构建要 5 分钟左右（含下载 ImageBuilder 和软件包），之后同一平台的构建约 2 分钟，容器内存最高用到约 300 MB。

磁盘主要花在缓存的 ImageBuilder 上，各平台差别很大：x86/64 解压后约 230 MB，mediatek/filogic 约 2.4 GB。
磁盘不宽裕时把 `FWGEN_MAX_IMAGEBUILDERS` 调小（最少 1），代价是换平台时要重新下载。镜像本身解开后约 1 GB（下载约 250 MB）。

构建过程中还要临时占用磁盘，自定义根分区越大占得越多：实测 x86 在根分区 2048 MB、两种文件系统、两种引导方式、
全部虚拟机格式都选上时，一次构建最多临时占用约 5.3 GB，结束后只留下约 500 MB 的镜像。为了不让构建把磁盘写满
（那会连累同一台机器上的其他服务），服务做了两件事，下限由 `FWGEN_MIN_FREE_MB`（默认 2048）决定：

- 并发预留：每次构建预留根分区大小的 3 倍（至少 512 MiB）。冷缓存下载 ImageBuilder 另需 3072 MiB，空间不足时先按最近使用时间回收闲置 ImageBuilder 和对应软件包缓存。默认配置下，一次小型冷构建至少需要约 5.5 GiB 空闲空间。
- 运行时检查：下载、解压、工作区准备和构建共用磁盘预算，每秒检查可用空间，跌破下限一半时中止。上传和第三方包也会预留空间并预检解压总量。预留是进程内估算，不是文件系统硬配额；仍需留足余量。

磁盘小的机器上，可以再把 `FWGEN_MAX_ROOTFS_SIZE_MB` 调小，直接限制访客能填的根分区大小。

### 反向代理也在 Docker 里

反向代理是另一个容器（Caddy、Nginx Proxy Manager、Traefik 等）时，它访问不到宿主机的 `127.0.0.1:8787`。
让本服务加入代理所在的 Docker 网络即可。在 `docker-compose.yml` 旁边新建 `docker-compose.override.yml`：

```yaml
services:
  fwgen:
    networks: [default, proxy]
networks:
  proxy:
    external: true
    name: 代理所在的网络名   # docker network ls 里能看到
```

`docker compose up -d` 之后，代理里把上游写成 `fwgen:8787`（Caddy 是 `reverse_proxy fwgen:8787`）。
`.env.example` 里的 `FWGEN_TRUST_PROXY` 对这种方式同样适用。

### 前面还有 Cloudflare

域名开了 Cloudflare 代理（橙色云朵）时，到达反向代理的连接来自 Cloudflare 的节点，访客的地址在
`X-Forwarded-For` 里再往前一位。要让服务认出真正的访客，两处都要信任 Cloudflare：

1. **本服务**：`FWGEN_TRUST_PROXY=loopback,uniquelocal,cloudflare`。`cloudflare` 代表 Cloudflare 公布的节点地址段
   （内置的是 2026 年 12 月的列表）。
2. **反向代理**：要把 Cloudflare 传来的 `X-Forwarded-For` 接着往后传，并在末尾加上连接它的那个地址。Nginx 的
   `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 就是这样。Caddy 默认会丢掉不信任的来源传来的
   这个头，需要在 Caddyfile 开头的全局选项里列出 Cloudflare 的地址段（<https://www.cloudflare.com/ips/>）：

   ```
   {
       servers {
           trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32
       }
   }
   ```

`cloudflare` 里特意不含 `2a06:98c0::/29`：Cloudflare Workers 发出的请求以这一段里的地址作为访客地址，
信任它的话，任何人都能借一个 Worker 冒充别的地址。

不这样配的后果：所有访客被算成少数几个 Cloudflare 节点，共用限流额度，一个人用完大家都得等。
配完后可以在服务日志里核对：`docker compose logs fwgen | grep remoteAddress` 里应当是访客自己的地址。

用 Cloudflare Tunnel（cloudflared 直接连到 `127.0.0.1:8787`）时不需要这些，`.env.example` 里的默认值就对。

上线前要确认的几项：

- **`FWGEN_TRUST_PROXY`**。限流按访客 IP 计算，服务要靠它知道该相信谁传来的 `X-Forwarded-For`。
  没设对的话，所有访客会被当成同一个人，共用一份额度。`.env.example` 里的值适用于上面这种部署方式；
  前面还有 Cloudflare 时要加上 `cloudflare`，见下面的「前面还有 Cloudflare」。
- **`FWGEN_UPSTREAM_URL`**。可以填多个下载服务器让服务自己选，见「上游下载服务器」。
- **`FWGEN_PREWARM`**。某个平台第一次构建要先下载 ImageBuilder 和两百多个软件包，需要两到五分钟。
  把常用平台写在这里（如 `x86/64`），服务启动后会先自己构建一次，访客就不用等这一趟。
- **`FWGEN_SOURCES_FILE`**。要不要提供 iStore 等第三方软件，见「第三方软件源」。
- **`FWGEN_ADMIN_PASSWORD`**。想在页面上发放和停用令牌，就设一个管理员密码，见「访问令牌」。
- **`FWGEN_TOKENS`**。也可以直接在配置里给自己留一个访问令牌，见「访问令牌」。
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
- 已下载的软件包缓存对构建是只读的，里面只有软件包文件；软件包索引每次构建都重新取，不经过缓存。
  包管理器安装前会按签名过的索引校验每个包；发现坏包时服务会清空缓存。
- 构建输出目录里只保留普通文件，链接之类的一律丢弃后才对外提供下载。

沙箱不隔离网络：构建要下载软件包，所以也能访问服务器能访问的内网地址。部署在云上时，
建议在主机防火墙里禁止容器访问云厂商的元数据地址（`169.254.169.254`）。

在 Docker 里创建沙箱需要几样默认被禁止的东西，`docker-compose.yml` 为此做了三件事：

- 用 `docker/seccomp.json` 代替默认的 seccomp 配置。它是 Docker 默认配置加上创建命名空间和挂载所需的那几个调用。
- 对这个容器关闭 AppArmor 限制（Docker 默认的 AppArmor 配置禁止挂载）。
- 让 Docker 不遮盖这个容器的 `/proc`（`systempaths=unconfined`）。沙箱要给每次构建一个独立的 `/proc`，
  而容器自己的 `/proc` 被部分遮盖时，内核不允许这样做，服务会启动失败并报
  `Can't mount proc on /proc: Operation not permitted`。

容器里的服务仍然以普通用户运行，没有任何特权能力，所以 Docker 原本遮盖的那些内核文件
（`/proc/kcore`、`/proc/sysrq-trigger`、`/proc/sys` 等）它照样读不了、写不了。

沙箱依赖宿主机允许「非特权用户命名空间」。Ubuntu 23.10 及以后的宿主机默认限制它，需要先放开：

```sh
echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-fwgen.conf
sudo sysctl --system
```

沙箱起不来时服务会拒绝启动，并在日志里说明原因。

这套配置实际验证过的环境：Debian 13（内核 6.12，AppArmor 开启）上的 Docker 29，沙箱开启，完整构建了 x86/64 和
mediatek/filogic（GL-MT6000）的固件，后者还装了示例里的第三方软件源（iStore、Nikki）。
Ubuntu 24.04 上每次 CI 都会按本文的方式（docker compose、放开上面那条 sysctl、沙箱开启）启动一次服务并确认沙箱可用，
但没有在那里做过完整构建。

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

访客可以不用本站的构建队列，改在自己的 GitHub 账号里构建（访客一侧的步骤见[使用指南](usage.md#用-github-actions-构建)）：在页面上选「GitHub Actions」，填一个 GitHub 访问令牌，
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
  一次构建约 3 到 5 分钟）。每次提交前重新检查默认分支与仓库状态，包含首次启动脚本的请求只允许发往私有仓库。
- 构建请求（含首次启动脚本）是作为运行的输入交给 GitHub 的，流程从不把它打印到日志里。
- 页面上看不到实时日志，但有到 GitHub 运行页面的链接；失败原因会显示在页面上。
- 构建页面的地址里带着仓库名（`#/build/github/<所有者>/<仓库>/<标识>`），以后换了连接的仓库，旧地址仍然指向原来的仓库。
  查看它需要一个看得到该仓库的令牌；令牌失效时页面会提示重新连接。

不想提供这个功能时设 `FWGEN_GITHUB_ACTIONS=false`。构建脚本在 `web/src/github/build.sh`，可以在本机直接运行，
用法见文件开头和[开发文档](development.md)。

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

页面上叫「本站令牌」：由站长发放，访客填在页面右上角。它和 GitHub 令牌没有关系。

持有令牌的请求不受访客限流约束、不需要人机验证、可以看统计；令牌允许时还能上传文件包。有三种给法：

- **管理页面**：设了 `FWGEN_ADMIN_PASSWORD` 之后，在页面上创建、停用和删除令牌，立即生效，见下面的「管理页面」。
- **`FWGEN_TOKENS`**：写在环境变量里，逗号分隔，没有额度限制，可以用文件包。改动要重启。
- **`FWGEN_TOKENS_FILE`**：一个 JSON 文件，格式见 `config/tokens.example.json`。每个令牌有名字，可以单独设
  每小时构建次数（`builds_per_hour`）、到期日（`expires`，只写日期时那一天结束前仍然有效，按 UTC 算）、是否允许文件包（`files`）。
  文件改动后几秒内生效，增删令牌不用重启；改坏了会保留上一次的内容并在日志里报错；把文件删掉，里面的令牌随即失效。
  `token` 可以换成 `sha256`，这样文件里不出现令牌本身。

后两种给法要自己生成令牌：`openssl rand -hex 24`。`FWGEN_TOKEN_REQUIRED=true` 时，构建、结果、日志和直接下载都需要有效令牌。
这是站点级授权，不按创建者隔离；知道构建地址的其他有效令牌持有人也可读取结果。访客只能凭临时分享链接下载指定镜像。
私有站点应使用 HTTPS，反向代理需转发 `Authorization`、Cookie、`Set-Cookie` 和正确的请求协议，不可缓存 `/store/` 或构建接口。

### 管理页面

在 `.env` 里设置管理员密码并重启，页面底部会出现「管理」链接，地址是 `/#/admin`。
密码至少 12 个字符，只能用英文字母、数字和标点（不能有空格和中文），建议直接生成一个随机的：

```sh
openssl rand -hex 16        # 把输出填到 FWGEN_ADMIN_PASSWORD=
```

用这个密码登录后可以：

- **创建令牌**：填名称（给谁用的），可选每小时构建次数、有效期、是否允许上传文件包。
  创建后令牌**只显示一次**，复制下来发给对方；丢了只能删掉重建。
- **停用、启用、删除**：立即生效，不用重启。
- **查看**：每个令牌的状态、到期时间、最近一次使用的时间；写在配置里的令牌（`FWGEN_TOKENS`、`FWGEN_TOKENS_FILE`）
  也列出来，但只能看，要改得改配置。

安全上的安排：

- 不设 `FWGEN_ADMIN_PASSWORD` 就没有管理页面，相关接口一律返回 404。
- 服务器只保存每个令牌的 SHA-256（在数据目录的 `tokens.json` 里，仅服务自己可读），拿到这个文件也登录不了。
- 同一个访客连续输错 5 次密码后，要等 15 分钟才能再试（IPv6 按 /48 算一个访客）。这依赖 `FWGEN_TRUST_PROXY` 设对，
  否则所有人会被算成同一个访客。这只能拖慢猜密码，挡不住手里有大量地址的人，所以密码要用随机生成的；
  也可以在反向代理上只允许自己的地址访问 `/api/v1/admin/`。
- 密码只保存在浏览器当前标签页里，关掉标签页就要重新输入；它只发给本站的管理接口。
- 不想把密码明文写进 `.env` 时，可以写它的哈希：`FWGEN_ADMIN_PASSWORD=sha256:<64 位十六进制>`
  （`printf %s '你的密码' | sha256sum`）。
- 管理页面必须通过 HTTPS 访问，否则密码会在网络上明文传输。按「部署到 Linux 服务器」的方式放在反向代理后面即可。
- 管理员密码只能管理令牌，不能当作访问令牌用。

## 防滥用

没有令牌的访客受这些限制（都可以在 `.env` 里调）：

- 每个访客每小时最多发起 6 次新构建。内容完全相同的请求直接返回已有结果，不计数。重启服务不会清零。
- 每个访客同时最多有 2 个构建在排队或进行中。
- 队列满 20 个后拒绝新请求。
- 默认单次构建限时 20 分钟（含下载和解压，不含排队；中止后的清理可能另需时间），根分区最大 2048 MB，首次启动脚本最长 20480 个 UTF-8 字节。
- 生成的固件保留 24 小时，总量超过 20 GB 时先删最旧的。

IPv6 访客按 /64 归并。

这些限制都是按地址算的，挡得住普通的滥用，挡不住手里有很多地址的人：他们可以一直占着构建队列。
遇到这种情况，开人机验证，或者用 `FWGEN_TOKEN_REQUIRED=true` 改成只有持令牌的人能构建。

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
- 沙箱不隔离网络，所以一次构建里运行的代码（文件包里的脚本、第三方软件包的安装脚本）可以像本机的反向代理一样
  访问服务自己的端口，并自称任何访客地址：按地址计算的限制，包括管理页面的输错次数限制，对它不起作用。
  这是文件包只该开放给信得过的人、第三方软件源只该加信得过的来源、管理员密码要用随机生成的另一个原因。
- 上游的校验和清单要通过签名校验才被采信，见「上游下载服务器」。
- 首次启动脚本只在刷入固件的设备上执行，不在服务器上执行。
- 自定义文件包里的启动脚本会在组装固件时执行（在沙箱里）。这个功能默认关闭，开启后也只对允许的令牌开放。
- 后台密码在浏览器里算成 sha512-crypt 哈希后才提交，服务器收不到明文。
  PPPoE 和 WiFi 密码会以明文写进首次启动脚本（固件里本来也是明文保存的），构建结束后服务器会把脚本从记录里删掉。
- 分享配置和导出时排除密码字段和令牌，但不会过滤自定义脚本里的秘密。固件下载链接与配置分享链接不同，前者可以取得整个镜像。
