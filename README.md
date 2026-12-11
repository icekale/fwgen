# fwgen — ImmortalWrt 固件在线定制

简体中文 | [English](README.en.md)

一个可以自己部署的网站：在页面上选机型、勾软件包、填系统选项，几分钟后下载一份按你的选择生成的
[ImmortalWrt](https://immortalwrt.org) 固件，刷进去就是配置好的。

固件由 ImmortalWrt 官方发布的 ImageBuilder 生成，机型和软件包列表直接读官方元数据，
所以官方支持的机型都能选，不需要为每个机型单独维护配置。

![软件包页面](docs/images/packages.png)

## 功能

- **全部官方机型**：按名称或型号搜索，支持正式版本，也可以开启快照版本。
- **软件包**：常用插件按分类列出并带中文说明，可以跨分类搜索；软件源里的其他包直接输入包名；
  出厂自带的包可以去除；可选主题和默认主题。
- **系统选项**：后台地址、后台密码、主机名、旁路由模式、PPPoE 拨号、WiFi、禁用 IPv6、HTTPS 后台。
  这些选项会变成一段首次启动脚本写进固件，页面上能看到脚本全文，也可以追加自己的脚本。
- **镜像选项**：根分区大小；x86 可以选文件系统、引导方式和虚拟机磁盘格式（VMDK、QCOW2、VHDX、VDI）。
- **三种构建方式**，页面上随时切换，见下表。
- **第三方软件**：站点可以配置额外的软件源，示例里配好了 iStore 和 Nikki。
- **令牌管理**：站长可以在页面上给信任的人发放令牌，免除限流和人机验证，随时停用。
- **保存与分享**：配置可以导出成文件，或生成分享链接；其中不含密码和令牌。最近的构建记在浏览器里，关掉页面也找得回来。
- **中英文界面**，桌面和手机都能用。

## 三种构建方式

| | 自建后端 | 官方 ASU | GitHub Actions |
| --- | --- | --- | --- |
| 在哪里构建 | 部署本项目的服务器 | ImmortalWrt 官方的 `sysupgrade.immortalwrt.org` | 访客自己的 GitHub 仓库 |
| 占用谁的资源 | 站点 | ImmortalWrt 官方 | 访客自己的 Actions 额度 |
| 官方软件包、首次启动脚本、根分区大小 | 支持 | 支持 | 支持 |
| x86 镜像选项 | 支持 | 不支持 | 支持 |
| 第三方软件源 | 支持 | 不支持 | 不支持 |
| 自定义文件包 | 支持（需要令牌） | 不支持 | 不支持 |
| 实时日志 | 有 | 没有 | 没有，有到运行页面的链接 |

后两种方式下，请求由访客的浏览器直接发给官方 ASU 或 GitHub，不经过站点的服务器。

## 快速开始

需要一台装了 Docker 和 Docker Compose 的 x86-64 Linux 服务器，建议至少 2 核、4 GB 内存、40 GB 磁盘
（2 核 2 GB 也能跑，见部署文档）。

```sh
git clone https://github.com/icekale/fwgen.git
cd fwgen
cp .env.example .env      # 按注释修改
docker compose pull       # 拉取现成的镜像
docker compose up -d
```

服务只监听本机的 `127.0.0.1:8787`，对外访问要在前面放一个带 HTTPS 的反向代理。
上线前要确认的配置项、沙箱对宿主机的要求和常见启动问题，都在[部署与运维](docs/deploy.md)里。

## 文档

| 文档 | 给谁看 | 内容 |
| --- | --- | --- |
| [使用指南](docs/usage.md) | 用页面生成固件的人 | 每一步怎么选、怎么用自己的 GitHub Actions 构建、下载哪个文件、常见问题 |
| [部署与运维](docs/deploy.md) | 部署站点的人 | 部署、构建隔离、下载服务器、第三方软件源、访问令牌、防滥用、安全说明 |
| [接口说明](docs/api.md) | 想用程序调用的人 | HTTP 接口，与 OpenWrt ASU 兼容 |
| [开发文档](docs/development.md) | 改代码的人 | 本地运行、测试 |

## 安全上做了什么

- 每次构建都在独立的沙箱里进行，看不到服务的文件、令牌和别的构建。
- ImmortalWrt 给校验和清单做了签名；服务先验签名，再核对 ImageBuilder 的校验和，所以镜像站被篡改也进不了固件。
- 后台密码在浏览器里算成哈希后才提交，服务器收不到明文。
- GitHub 令牌只保存在访客的浏览器里，只发给 GitHub。
- 访客限流、队列上限、可选的访问令牌和人机验证（Cloudflare Turnstile）。
- 访问令牌可以在带密码的管理页面上发放和停用；服务器只保存令牌的哈希。

细节和已知的限制见[部署与运维](docs/deploy.md#安全说明)。

## 目录

| 路径 | 内容 |
| --- | --- |
| `server/` | 后端：Node.js 22 + Fastify，TypeScript 源码由 Node 直接运行，无需编译 |
| `web/` | 前端：Vue 3 + Vite，构建产物在 `web/dist`，由后端托管 |
| `docs/` | 文档 |
| `config/` | 可选配置的示例：第三方软件源、访问令牌 |
| `docker/seccomp.json` | 容器用的 seccomp 配置 |
| `Dockerfile`、`docker-compose.yml`、`.env.example` | 部署 |

## 现状

版本 0.1.0。Docker 部署在 Debian 13（AppArmor 开启）上实际验证过：沙箱开启，完整构建了 x86/64 和 mediatek/filogic 的固件
（后者带第三方软件源）。
Ubuntu 24.04 上由 CI 验证沙箱能启动，见[部署与运维](docs/deploy.md#构建隔离)。

本项目与 ImmortalWrt、OpenWrt 官方没有隶属关系。刷机有风险，刷入前请确认固件与设备型号相符，并留好恢复手段。

## 许可证

[MIT](LICENSE)。生成的固件里的软件各有自己的许可证，以 ImmortalWrt 和各软件包为准。
