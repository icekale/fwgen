// 常用插件清单。界面上只显示当前机型包索引里存在的项。

export type CatalogCategory =
  | 'network'
  | 'vpn'
  | 'storage'
  | 'download'
  | 'system'
  | 'monitor'
  | 'security'
  | 'media'
  | 'wifi';

export interface CatalogItem {
  name: string;
  zh: string;
  en: string;
  category: CatalogCategory;
}

export const CATEGORY_ORDER: CatalogCategory[] = [
  'network',
  'vpn',
  'storage',
  'download',
  'system',
  'monitor',
  'security',
  'media',
  'wifi',
];

const item = (category: CatalogCategory, name: string, zh: string, en: string): CatalogItem => ({
  name,
  zh,
  en,
  category,
});

export const CATALOG: CatalogItem[] = [
  item('network', 'luci-app-upnp', 'UPnP 端口自动映射', 'UPnP port mapping'),
  item('network', 'luci-app-ddns', '动态域名解析 (DDNS)', 'Dynamic DNS'),
  item('network', 'luci-app-ddns-go', 'DDNS-Go 动态域名', 'DDNS-Go dynamic DNS'),
  item('network', 'luci-app-smartdns', 'SmartDNS 解析加速', 'SmartDNS resolver'),
  item('network', 'luci-app-adguardhome', 'AdGuard Home 去广告 DNS', 'AdGuard Home DNS'),
  item('network', 'luci-app-https-dns-proxy', 'DNS over HTTPS 代理', 'DNS over HTTPS proxy'),
  item('network', 'luci-app-mwan3', '多线负载均衡', 'Multi-WAN load balancing'),
  item('network', 'luci-app-syncdial', '多拨', 'Multi-dial on one line'),
  item('network', 'luci-app-sqm', 'SQM 智能队列 (QoS)', 'SQM queue management'),
  item('network', 'luci-app-eqos', '按 IP 限速', 'Per-IP speed limit'),
  item('network', 'luci-app-pbr', '策略路由', 'Policy-based routing'),
  item('network', 'luci-app-arpbind', 'IP/MAC 绑定', 'IP/MAC binding'),
  item('network', 'luci-app-wol', '网络唤醒', 'Wake on LAN'),
  item('network', 'luci-app-timewol', '定时网络唤醒', 'Scheduled Wake on LAN'),
  item('network', 'luci-app-natmap', 'NATMap 全锥 NAT 打洞', 'NATMap port mapping'),
  item('network', 'luci-app-appfilter', '应用过滤 (OpenAppFilter)', 'Application filter'),
  item('network', 'luci-app-xlnetacc', '迅雷快鸟', 'Xunlei line accelerator'),
  item('network', 'luci-app-keepalived', 'Keepalived 高可用', 'Keepalived VRRP'),
  item('network', 'luci-app-rp-pppoe-server', 'PPPoE 服务器', 'PPPoE server'),
  item('network', 'luci-app-squid', 'Squid 代理缓存', 'Squid caching proxy'),

  item('vpn', 'luci-proto-wireguard', 'WireGuard', 'WireGuard'),
  item('vpn', 'luci-app-zerotier', 'ZeroTier 虚拟组网', 'ZeroTier'),
  item('vpn', 'luci-app-tailscale-community', 'Tailscale 虚拟组网', 'Tailscale'),
  item('vpn', 'luci-app-openvpn', 'OpenVPN', 'OpenVPN'),
  item('vpn', 'luci-app-ipsec-vpnd', 'IPsec VPN 服务器', 'IPsec VPN server'),
  item('vpn', 'luci-app-softethervpn', 'SoftEther VPN', 'SoftEther VPN'),
  item('vpn', 'luci-app-strongswan-swanctl', 'strongSwan 状态', 'strongSwan status'),
  item('vpn', 'luci-app-n2n', 'N2N 组网', 'N2N overlay network'),
  item('vpn', 'luci-app-frpc', 'frp 内网穿透客户端', 'frp client'),
  item('vpn', 'luci-app-frps', 'frp 内网穿透服务端', 'frp server'),
  item('vpn', 'luci-app-nps', 'NPS 内网穿透客户端', 'NPS client'),
  item('vpn', 'luci-app-cloudflared', 'Cloudflare Tunnel', 'Cloudflare Tunnel'),
  item('vpn', 'luci-app-gost', 'GOST 隧道', 'GOST tunnel'),

  item('storage', 'luci-app-diskman', '磁盘管理', 'Disk manager'),
  item('storage', 'luci-app-filemanager', '文件管理器', 'File manager'),
  item('storage', 'luci-app-samba4', 'Samba 文件共享', 'Samba file sharing'),
  item('storage', 'luci-app-ksmbd', 'KSMBD 内核级文件共享', 'KSMBD in-kernel SMB server'),
  item('storage', 'luci-app-nfs', 'NFS 共享', 'NFS shares'),
  item('storage', 'luci-app-cifs-mount', '挂载 SMB/CIFS 共享', 'Mount SMB/CIFS shares'),
  item('storage', 'luci-app-vsftpd', 'FTP 服务器', 'FTP server'),
  item('storage', 'luci-app-dufs', 'Dufs 文件服务器 (WebDAV)', 'Dufs file server (WebDAV)'),
  item('storage', 'luci-app-openlist', 'OpenList 多网盘文件列表', 'OpenList cloud file listing'),
  item('storage', 'luci-app-rclone', 'Rclone 云盘挂载同步', 'Rclone cloud storage'),
  item('storage', 'luci-app-hd-idle', '硬盘休眠', 'Hard disk spin-down'),
  item('storage', 'luci-app-usb-printer', 'USB 打印服务器', 'USB print server'),
  item('storage', 'luci-app-p910nd', 'p910nd 打印服务器', 'p910nd print server'),

  item('download', 'luci-app-qbittorrent', 'qBittorrent 下载', 'qBittorrent'),
  item('download', 'luci-app-aria2', 'Aria2 下载', 'Aria2'),
  item('download', 'luci-app-transmission', 'Transmission 下载', 'Transmission'),

  item('system', 'luci-app-ttyd', '网页终端', 'Web terminal'),
  item('system', 'luci-app-dockerman', 'Docker 管理', 'Docker manager'),
  item('system', 'luci-app-package-manager', '软件包管理界面', 'Package manager UI'),
  item('system', 'luci-app-autoreboot', '定时重启', 'Scheduled reboot'),
  item('system', 'luci-app-ramfree', '释放内存', 'Free memory'),
  item('system', 'luci-app-cpulimit', 'CPU 占用限制', 'CPU usage limit'),
  item('system', 'luci-app-watchcat', '断网检测与自动重启', 'Connectivity watchdog'),
  item('system', 'luci-app-acme', 'ACME 证书申请', 'ACME certificates'),
  item('system', 'luci-app-uhttpd', 'uHTTPd 配置界面', 'uHTTPd settings'),
  item('system', 'luci-app-vlmcsd', 'KMS 激活服务器', 'KMS activation server'),
  item('system', 'luci-app-wechatpush', '消息推送通知', 'Push notifications'),
  item('system', 'luci-app-snmpd', 'SNMP 服务', 'SNMP daemon'),
  item('system', 'btop', 'btop 终端资源监视器', 'btop resource monitor'),
  item('system', 'open-vm-tools', 'VMware 虚拟机工具', 'VMware guest tools'),
  item('system', 'qemu-ga', 'QEMU/PVE 虚拟机代理', 'QEMU guest agent'),

  item('monitor', 'luci-app-nlbwmon', '按设备流量统计', 'Per-host traffic accounting'),
  item('monitor', 'luci-app-netdata', 'Netdata 实时监控', 'Netdata monitoring'),
  item('monitor', 'luci-app-statistics', 'collectd 统计图表', 'collectd statistics'),
  item('monitor', 'luci-app-vnstat2', 'vnStat 流量统计', 'vnStat traffic monitor'),

  item('security', 'luci-app-adblock', '广告过滤', 'Ad blocking'),
  item('security', 'luci-app-adblock-fast', '广告过滤（轻量版）', 'Ad blocking (fast)'),
  item('security', 'luci-app-banip', 'banIP 封禁 IP', 'banIP address blocking'),

  item('media', 'luci-app-rtp2httpd', 'rtp2httpd IPTV 组播/RTSP 转 HTTP', 'rtp2httpd IPTV multicast/RTSP to HTTP'),
  item('media', 'luci-app-udpxy', 'udpxy 组播转 HTTP', 'udpxy multicast to HTTP'),
  item('media', 'luci-app-msd_lite', 'msd_lite 组播转 HTTP', 'msd_lite multicast to HTTP'),
  item('media', 'luci-app-omcproxy', 'omcproxy 组播代理', 'omcproxy multicast proxy'),
  item('media', 'luci-app-minidlna', 'DLNA 媒体服务器', 'DLNA media server'),
  item('media', 'luci-app-airplay2', 'AirPlay 2 音频接收', 'AirPlay 2 audio receiver'),
  item('media', 'luci-app-unblockneteasemusic', '解锁网易云音乐', 'Unblock NetEase Music'),

  item('wifi', 'luci-app-wifischedule', 'WiFi 定时开关', 'WiFi schedule'),
  item('wifi', 'luci-app-usteer', 'usteer 漫游引导', 'usteer band/AP steering'),
  item('wifi', 'luci-app-dawn', 'DAWN 漫游引导', 'DAWN AP steering'),
];

/** 代理类插件，界面上单独一组。 */
export const PROXY_CATALOG: { name: string; label: string }[] = [
  { name: 'luci-app-passwall', label: 'PassWall' },
  { name: 'luci-app-homeproxy', label: 'HomeProxy' },
  { name: 'luci-app-openclash', label: 'OpenClash' },
  { name: 'luci-app-daed', label: 'daed' },
  { name: 'luci-app-dae', label: 'dae' },
  { name: 'luci-app-v2raya', label: 'v2rayA' },
];

const THEME_PREFIX = 'luci-theme-';

/** 从包索引里找出主题包，按名称排序。 */
export function findThemes(index: Record<string, string> | null): string[] {
  if (!index) return [];
  return Object.keys(index)
    .filter((name) => name.startsWith(THEME_PREFIX))
    .sort();
}

/** `luci-theme-argon` → `argon`。 */
export function themeName(pkg: string): string {
  return pkg.startsWith(THEME_PREFIX) ? pkg.slice(THEME_PREFIX.length) : pkg;
}
