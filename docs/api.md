# fwgen HTTP API

接口形状与 [OpenWrt ASU](https://github.com/openwrt/asu) 保持兼容，前端因此可以用同一套
提交/轮询逻辑对接「自建后端」和「官方 ASU（sysupgrade.immortalwrt.org）」。
标注 **[扩展]** 的字段和接口只有自建后端支持，发给官方 ASU 时必须省略。

所有响应都是 JSON，并带有与 HTTP 状态码相同的 `status` 字段和文字说明 `detail`。

身份：可选请求头 `Authorization: Bearer <token>`。持有有效令牌的请求称为「受信」请求。

## GET /api/v1/overview

```json
{
  "site": { "title": "ImmortalWrt 固件在线定制", "title_en": "ImmortalWrt Firmware Builder", "notice": "" },
  "server": {
    "name": "fwgen",
    "version": "0.1.0",
    "allow_defaults": true,
    "max_defaults_length": 20480,
    "max_custom_rootfs_size_mb": 2048,
    "allow_files": true,
    "can_upload": false,
    "max_files_size_mb": 50,
    "token_required": false,
    "trusted": false,
    "result_ttl_hours": 24,
    "captcha": { "provider": "turnstile", "site_key": "0x4AAA…" },
    "sandbox": true,
    "queue": { "pending": 0, "running": 0, "max_pending": 20 }
  },
  "upstream_url": "https://downloads.immortalwrt.org",
  "extra_sources": [ { "id": "istore", "type": "feed", "format": "apk" } ],
  "versions": ["25.12.2", "25.12.1", "25.12.0", "24.10.7"],
  "default_version": "25.12.2",
  "asu": { "url": "https://sysupgrade.immortalwrt.org" },
  "github": { "enabled": true },
  "admin": null
}
```

- `server.trusted`：本次请求携带的令牌是否有效。
- `server.allow_files`：服务器是否启用了自定义文件包；即使为 `true`，也只有受信请求可以上传。
- `server.can_upload`：本次请求是否同时满足服务器已开启文件包、令牌有效且具有文件权限。
- `server.token_required`：为 `true` 时，提交构建、查询状态、读取日志和直接下载均需有效令牌；下载也可以使用下面的临时授权。
- `asu`：未配置官方 ASU 时为 `null`，前端应隐藏后端切换。
- `github`：**[扩展]** 是否提供「用自己的 GitHub Actions 构建」，关闭时为 `null`。这种构建完全在浏览器和 GitHub 之间进行，
  不经过本文档里的构建接口。
- `admin`：**[扩展]** 开启了管理页面时为 `{ "enabled": true }`，否则为 `null`。
- `upstream_url`：当前实际使用的下载服务器（配置了多个时由服务器选出）。
- `versions`：正式版本从新到旧；开启快照后，后面依次跟各发布分支的快照（如 `25.12-SNAPSHOT`）和开发分支的 `SNAPSHOT`。
  这些名字原样用在下面各接口的 `{version}` 和请求体的 `version` 里。`default_version` 始终是正式版本。
- `site.title_en`：**[扩展]** 英文界面用的标题。
- `server.captcha`：**[扩展]** 没开人机验证时为 `null`。开了之后，不受信的请求发起新构建时要带验证结果，见 POST。
- `server.sandbox`：**[扩展]** 构建是否在沙箱里进行。
- `extra_sources`：**[扩展]** 本站配置的第三方软件源，没有配置时为空数组。

## 元数据（代理并缓存上游，结构与上游一致）

| 接口 | 上游文件 |
| --- | --- |
| `GET /api/v1/meta/{version}/overview` | `releases/{version}/.overview.json` |
| `GET /api/v1/meta/{version}/{target}/{subtarget}/profiles` | `releases/{version}/targets/{target}/{subtarget}/profiles.json` |
| `GET /api/v1/meta/{version}/{target}/{subtarget}/packages` | 各软件源 `index.json` 的合并结果 |
| `GET /api/v1/meta/{version}/{target}/{subtarget}/sizes`　[扩展] | 各软件源 `packages.adb`（25.12 起）或 `Packages.gz`（24.10）里的文件大小和依赖 |

`sizes` 给页面估算固件体积用：

```json
{
  "packages": { "dockerd": [29135642, "ca-certificates containerd iptables …"], "luci": [777, "luci-app-package-manager luci-light"] },
  "provides": { "dnsmasq": "dnsmasq-full", "libopenssl": "libopenssl3" }
}
```

`packages` 的值是 [包文件的字节数, 依赖的包名（空格分隔，略去 libc）]；`provides` 是虚拟包名到提供它的包。
同名的包以目标平台自己的软件源为准，其次是内核模块、各软件源，最后是本站的额外软件源
（文件形式的额外软件只有文件大小，不知道依赖）。读不到的索引直接略过，所以这只是参考，不决定实际装什么。

`overview`：

```json
{ "release": "25.12.2",
  "profiles": [ { "id": "generic", "target": "x86/64",
                  "titles": [ { "vendor": "ASUS", "model": "RT-AC59U", "variant": "v2" } ] } ] }
```

`titles` 的元素要么是 `{vendor, model, variant?}`，要么是 `{title}`。

`profiles`（节选）：

```json
{ "arch_packages": "x86_64",
  "default_packages": ["base-files", "dnsmasq-full"],
  "linux_kernel": { "version": "6.12.103", "release": "1", "vermagic": "0413…" },
  "target": "x86/64", "version_number": "25.12.2", "version_code": "r38135-0c4cd0f9920a",
  "profiles": { "generic": { "device_packages": ["kmod-e1000"],
                             "image_prefix": "immortalwrt-25.12.2-x86-64-generic",
                             "titles": [ { "title": "Generic x86/64" } ],
                             "images": [ { "name": "…-squashfs-combined-efi.img.gz",
                                           "type": "combined-efi", "filesystem": "squashfs",
                                           "sha256": "…" } ] } } }
```

`packages`：

```json
{ "architecture": "x86_64", "packages": { "luci-app-ttyd": "26.298.29275~c84adb9" } }
```

合并范围：`base`、`luci`、`packages`、`routing`、`telephony`、target 专属包和 kmods。

**[扩展]** 配置了第三方软件源时，响应里多两个字段：

```json
{ "architecture": "x86_64", "packages": { "…": "…" },
  "extra_packages": { "luci-app-store": "0.2.1-r1" },
  "featured": [ { "name": "luci-app-store", "source": "istore",
                  "title": { "zh": "iStore 应用商店", "en": "iStore app store" } } ] }
```

- `extra_packages`：只有第三方软件源提供的包（官方源里已有的不重复列出）。这些包只有自建后端能装，
  发给官方 ASU 的请求里不能包含。软件源没有发布可读的索引时，版本号为空字符串。
- `featured`：站点推荐的第三方包，供前端做成一键勾选。只包含当前机型可用的项。
- 某个软件源暂时连不上时，它的包不出现在这两个字段里，接口照常返回。

## POST /api/v1/build

```json
{
  "version": "25.12.2",
  "target": "x86/64",
  "profile": "generic",
  "packages": ["luci-app-ttyd", "-kmod-e1000"],
  "diff_packages": false,
  "defaults": "#!/bin/sh\nuci set network.lan.ipaddr='192.168.5.1'\nuci commit network\n",
  "rootfs_size_mb": 1024,
  "client": "fwgen-web/0.1.0",

  "image": { "filesystems": ["squashfs"], "boot": ["efi"], "formats": ["vmdk"] },
  "files_id": "9f2c…"
}
```

- `packages`：要追加的包；以 `-` 开头表示从默认包中去除。包名须匹配 `^-?[A-Za-z0-9][A-Za-z0-9._+-]*$`。
- `diff_packages`：`true` 时 `packages` 是完整清单，默认包里没列出的都会被去除。
- `defaults`：首次启动时执行的 shell 脚本，写入 `/etc/uci-defaults/99-fwgen-defaults`，上限为 `server.max_defaults_length` 个 UTF-8 字节。
- `rootfs_size_mb`：根分区大小（MB），上限见 overview。
- **[扩展]** `image`：限制产出的镜像种类，三项都可省略（省略表示用服务器默认值）。
  - `filesystems`：`squashfs`、`ext4`、`targz`
  - `boot`：`bios`、`efi`（仅 x86）
  - `formats`：额外的虚拟机格式 `qcow2`、`vdi`、`vmdk`、`vhdx`、`iso`（仅 x86）
- **[扩展]** `files_id`：`POST /api/v1/files` 返回的文件包标识，仅允许文件包的令牌可用。

**[扩展]** 人机验证：overview 的 `server.captcha` 不为 `null` 时，不受信的请求要把 Turnstile 控件给出的结果放在
请求头 `X-Captcha-Token` 里。只有真的要开始一次新构建时才会校验它（命中已有结果、请求不合法、触发限流都不消耗）。
缺失或无效时返回 403，响应体带 `"captcha_required": true`；验证服务连不上时返回 503。验证结果只能用一次。

内容相同的请求得到相同的 `request_hash`，已有结果会直接返回，不会重复构建。

### 响应

排队或构建中（HTTP 202）：

```json
{ "status": 202, "detail": "queued", "imagebuilder_status": "queued",
  "queue_position": 2, "request_hash": "5b1c…", "enqueued_at": "2026-12-11T07:00:00.000Z" }
```

`imagebuilder_status` 依次为：`queued` → `init` → `download_imagebuilder` →
`validate_manifest` → `building_image` → `done`，失败时为 `failed`。
排队时 `detail` 为 `queued`，开始后为 `started`。

成功（HTTP 200）：

```json
{ "status": 200, "detail": "done", "imagebuilder_status": "done",
  "request_hash": "5b1c…", "bin_dir": "5b1c…",
  "enqueued_at": "…", "build_at": "2026-12-11T07:03:10.000Z", "expires_at": "…",
  "id": "generic", "target": "x86/64", "version_number": "25.12.2",
  "version_code": "r38135-0c4cd0f9920a",
  "titles": [ { "title": "Generic x86/64" } ],
  "images": [ { "name": "…-squashfs-combined-efi.img.gz", "type": "combined-efi",
                "filesystem": "squashfs", "sha256": "…", "size": 123456789 } ],
  "manifest": { "base-files": "1688~0c4cd0f9920a" },
  "build_cmd": ["make", "image", "PROFILE=generic"],
  "stdout": "…", "stderr": "…" }
```

镜像下载地址是 `/store/{bin_dir}/{name}`（官方 ASU 是 `{asu_url}/store/{bin_dir}/{name}`）。
`size` 和 `expires_at` 是 **[扩展]**，官方 ASU 没有。

失败（HTTP 500）：

```json
{ "status": 500, "detail": "Impossible package selection: …", "imagebuilder_status": "failed",
  "request_hash": "5b1c…", "stdout": "…", "stderr": "…" }
```

其他状态码：

| 状态码 | 含义 |
| --- | --- |
| 400 | 请求不合法，`detail` 说明原因 |
| 401 | 需要令牌或令牌无效 |
| 403 | 该功能仅限受信请求（例如 `files_id`）；或需要人机验证（带 `captcha_required: true`） |
| 404 | `request_hash` 不存在或已过期 |
| 429 | 触发限流，响应里带 `retry_after`（秒） |
| 502 | 上游数据取不到，或没有通过签名、校验和检查 |
| 503 | 人机验证服务暂时连不上 |
| 529 | 队列已满 |

## GET /api/v1/build/{request_hash}

返回与 POST 相同的结构，用于轮询。

## GET /api/v1/build/{request_hash}/log?offset=N　[扩展]

增量读取构建日志（stdout 与 stderr 合并，按时间顺序）。

```json
{ "status": 200, "offset": 0, "next_offset": 2048, "text": "…", "done": false }
```

下次请求把 `next_offset` 作为 `offset` 传回。`done` 为 `true` 表示构建已结束且日志读完。

## POST /api/v1/files　[扩展，仅受信请求]

`multipart/form-data`，字段名 `file`，接受 `.tar.gz`、`.tgz`、`.zip`。压缩包内容会覆盖到固件根目录
（例如包内的 `etc/config/network` 对应固件里的 `/etc/config/network`）。

```json
{ "status": 200, "files_id": "9f2c…", "size": 20480, "entries": 12 }
```

## GET /store/{bin_dir}/{name}

下载构建产物，支持 `Range`，响应为 `private, no-store`。私有站点可直接发送 `Authorization: Bearer <token>`，不要把令牌放在 URL 中。

### 临时下载授权（仅私有站点）

- `POST /api/v1/build/{hash}/download-session`：携带有效令牌，不传请求体时为已完成构建签发浏览器下载 Cookie（`HttpOnly; SameSite=Strict`，仅限 `/store/{hash}/`，HTTPS 下加 `Secure`）。
- 同一接口传 JSON `{ "name": "镜像文件名" }` 则返回 `{ "share": "…" }`，仅可下载此镜像。分享地址为 `#/download/{share}`，片段不会随网页请求发送。
- `POST /api/v1/download`：传 `{ "share": "…" }` 换取下载 Cookie 和 `{ "hash", "name" }`。无需站点令牌，不能据此读取状态或日志。
- `DELETE /api/v1/build/{hash}/download-session`：携带签发时的令牌，撤销该令牌对此构建签发的全部链接和下载 Cookie。

授权自签发起最长 5 分钟，兑换不续期。请求时复查令牌和构建；服务重启、结果清理或内存中的授权被淘汰也会使授权失效。撤销不会收回已下载的内容。

## GET /api/v1/stats　[扩展，仅受信请求]

```json
{ "status": 200,
  "queue": { "pending": 0, "running": 1, "max_pending": 20 },
  "since": "2026-12-11T09:09:25.939Z",
  "totals": { "built": 120, "failed": 6, "cached": 340, "rejected": 12, "seconds": 5040,
              "average_build_seconds": 40, "failure_rate": 0.048 },
  "days": { "2026-12-11": { "built": 9, "failed": 1, "cached": 30, "rejected": 2, "seconds": 400 } },
  "top_devices": [ { "device": "25.12.2 x86/64 generic", "builds": 57 } ] }
```

- `built`、`failed`：跑到结束的构建；`cached`：直接返回已有结果或已在队列里的请求；`rejected`：被限流、队列满或人机验证拒绝的请求。
- `days` 最多返回最近 30 天，`top_devices` 最多 30 项。不包含任何访客信息。

## 管理接口　[扩展，需要管理员密码]

只有配置了 `FWGEN_ADMIN_PASSWORD` 才存在，否则一律 404。每个请求都要带 `Authorization: Bearer <管理员密码>`
（访问令牌不行）。没带或密码不对返回 401；同一个访客连续 5 次密码不对后返回 429 和 `retry_after`（秒），
期间密码正确也不放行。

- `GET /api/v1/admin/tokens`：列出令牌。

  ```json
  {
    "status": 200,
    "tokens": [
      { "id": "19b30246aea5ee3d", "name": "alice", "builds_per_hour": 20, "expires": "2027-01-10T00:00:00.000Z",
        "files": false, "created": "2026-12-11T10:00:00.000Z", "disabled": false, "last_used": "2026-12-11T11:00:00.000Z" }
    ],
    "configured": [{ "name": "env-1", "source": "env", "files": true }],
    "token_required": false,
    "allow_files": true
  }
  ```

  `tokens` 是在管理页面上创建的；`configured` 是写在配置里的（`source` 为 `env` 或 `file`），只读。
  令牌本身和它的哈希都不会返回。
- `POST /api/v1/admin/tokens`：创建。请求体 `{ "name", "builds_per_hour"?, "expires"?, "files"? }`；
  `builds_per_hour` 省略表示不限，`expires` 是日期或完整时间，省略表示不过期；只写日期时，那一天（UTC）结束前仍然有效。
  成功返回 201 `{ "status": 201, "token": "<48 位十六进制>", "entry": { … } }`，`token` 只在这里出现一次。
  名称已被占用返回 409。
- `PATCH /api/v1/admin/tokens/{id}`：请求体 `{ "disabled": true | false }`，停用或启用。
- `DELETE /api/v1/admin/tokens/{id}`：删除。
- `GET /api/v1/admin/stats`：统计，内容同下面的 `GET /api/v1/stats`，另加磁盘情况：

  ```json
  "disk": { "free_mb": 9681, "total_mb": 40188, "min_free_mb": 2048,
            "used_mb": { "imagebuilders": 2253, "results": 2458, "packages": 203, "sources": 1, "work": 1 } }
  ```

  `used_mb` 是数据目录里各部分的大小，量不出来（例如超过几秒）的那一项会缺省。

## GET /healthz　[扩展]

服务就绪且数据目录可写时返回 200 `{"status":"ok"}`，否则 503。不需要令牌。
