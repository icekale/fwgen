import { describe, expect, it } from 'vitest';
import { buildDefaults, scriptLength, shellQuote } from '../src/defaults';
import { sha512crypt } from '../src/sha512crypt';

describe('shellQuote', () => {
  it('wraps values in single quotes', () => {
    expect(shellQuote('abc')).toBe(`'abc'`);
    expect(shellQuote('')).toBe(`''`);
  });

  it('escapes embedded single quotes', () => {
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
    expect(shellQuote(`'`)).toBe(`''\\'''`);
  });

  it('leaves shell metacharacters inert inside the quotes', () => {
    expect(shellQuote('$(reboot) `id` "x" \\ ; &')).toBe(`'$(reboot) \`id\` "x" \\ ; &'`);
  });
});

describe('buildDefaults', () => {
  it('returns an empty string for an empty form', () => {
    expect(buildDefaults({})).toBe('');
    expect(buildDefaults({}, '   \n')).toBe('');
    expect(buildDefaults({ disableIpv6: false, httpsRedirect: false })).toBe('');
  });

  it('starts with a shebang and ends with exit 0', () => {
    const script = buildDefaults({ hostname: 'router' });
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script.endsWith('\nexit 0\n')).toBe(true);
  });

  it('sets the LAN address and netmask and commits network', () => {
    const script = buildDefaults({ lanIp: '192.168.5.1', netmask: '255.255.255.0' });
    expect(script).toContain(`uci set network.lan.ipaddr='192.168.5.1'`);
    expect(script).toContain(`uci set network.lan.netmask='255.255.255.0'`);
    expect(script).toContain('uci commit network');
    expect(script).not.toContain('uci commit dhcp');
  });

  it('only emits sections for options that were set', () => {
    const script = buildDefaults({ lanIp: '10.0.0.1' });
    expect(script).not.toContain('netmask');
    expect(script).not.toContain('hostname');
    expect(script).not.toContain('/etc/shadow');
    expect(script).not.toContain('wireless');
    expect(script).not.toContain('pppoe');
  });

  it('sets the hostname and commits system', () => {
    const script = buildDefaults({ hostname: 'my-router' });
    expect(script).toContain(`uci set system.@system[0].hostname='my-router'`);
    expect(script).toContain('uci commit system');
  });

  it('writes the password as a hash and never as plain text', () => {
    const password = 'S3cret-p@ss w0rd';
    const hash = sha512crypt(password, 'abcdefghijklmnop');
    const script = buildDefaults({ rootPasswordHash: hash });
    expect(script).toContain(`sed -i 's|^root:[^:]*:|root:${hash}:|' /etc/shadow`);
    expect(script).not.toContain(password);
  });

  it('rejects anything that is not a sha512-crypt hash', () => {
    expect(() => buildDefaults({ rootPasswordHash: 'plain-text' })).toThrow();
    expect(() => buildDefaults({ rootPasswordHash: `$6$salt$x'; reboot; '` })).toThrow();
    expect(() => buildDefaults({ rootPasswordHash: '$1$salt$abcdefghijklmnopqrstuv' })).toThrow();
  });

  it('sets the default theme', () => {
    const script = buildDefaults({ defaultTheme: 'argon' });
    expect(script).toContain(`uci set luci.main.mediaurlbase='/luci-static/argon'`);
    expect(script).toContain('uci commit luci');
  });

  it('configures bypass mode with DHCP disabled', () => {
    const script = buildDefaults({
      bypass: { gateway: '192.168.1.1', dns: ['223.5.5.5', '119.29.29.29'], keepDhcp: false },
    });
    expect(script).toContain(`uci set network.lan.gateway='192.168.1.1'`);
    expect(script).toContain('uci -q delete network.lan.dns');
    expect(script).toContain(`uci add_list network.lan.dns='223.5.5.5'`);
    expect(script).toContain(`uci add_list network.lan.dns='119.29.29.29'`);
    expect(script).toContain(`uci set dhcp.lan.ignore='1'`);
    expect(script).toContain('uci commit network');
    expect(script).toContain('uci commit dhcp');
  });

  it('keeps DHCP in bypass mode when asked', () => {
    const script = buildDefaults({
      bypass: { gateway: '192.168.1.1', dns: ['192.168.1.1'], keepDhcp: true },
    });
    expect(script).not.toContain('dhcp.lan.ignore');
    expect(script).not.toContain('uci commit dhcp');
  });

  it('sets PPPoE only when a wan interface exists', () => {
    const script = buildDefaults({ pppoe: { username: '0755user@163.gd', password: 'pw' } });
    expect(script).toContain('if uci -q get network.wan >/dev/null; then');
    expect(script).toContain(`  uci set network.wan.proto='pppoe'`);
    expect(script).toContain(`  uci set network.wan.username='0755user@163.gd'`);
    expect(script).toContain(`  uci set network.wan.password='pw'`);
    expect(script).toContain('uci commit network');
  });

  it('configures WiFi on every radio and skips when there is no wireless config', () => {
    const script = buildDefaults({ wifi: { ssid: 'Home WiFi', key: 'password123' } });
    expect(script).toContain('if [ -f /etc/config/wireless ]; then');
    expect(script).toContain(`wlan_ssid='Home WiFi'`);
    expect(script).toContain(`wlan_key='password123'`);
    expect(script).toContain('while uci -q get "wireless.@wifi-device[$i]" >/dev/null; do');
    expect(script).toContain('uci set "wireless.@wifi-device[$i].disabled=0"');
    expect(script).toContain('while uci -q get "wireless.@wifi-iface[$i]" >/dev/null; do');
    expect(script).toContain('uci set "wireless.@wifi-iface[$i].ssid=$wlan_ssid"');
    expect(script).toContain('uci set "wireless.@wifi-iface[$i].encryption=psk2"');
    expect(script).toContain('uci set "wireless.@wifi-iface[$i].key=$wlan_key"');
    expect(script).toContain('uci commit wireless');
  });

  it('disables IPv6', () => {
    const script = buildDefaults({ disableIpv6: true });
    for (const line of [
      'uci -q delete network.wan6',
      'uci -q delete network.lan.ip6assign',
      'uci -q delete network.globals.ula_prefix',
      'uci -q delete dhcp.lan.dhcpv6',
      'uci -q delete dhcp.lan.ra',
      'uci -q delete dhcp.lan.ndp',
      `uci set dhcp.@dnsmasq[0].filter_aaaa='1'`,
      'uci commit network',
      'uci commit dhcp',
    ]) {
      expect(script).toContain(line);
    }
  });

  it('redirects to HTTPS', () => {
    const script = buildDefaults({ httpsRedirect: true });
    expect(script).toContain(`uci set uhttpd.main.redirect_https='1'`);
    expect(script).toContain('uci commit uhttpd');
  });

  it('commits each touched config exactly once', () => {
    const script = buildDefaults({
      lanIp: '192.168.5.1',
      bypass: { gateway: '192.168.5.254', dns: ['192.168.5.254'], keepDhcp: false },
      pppoe: { username: 'u', password: 'p' },
      disableIpv6: true,
    });
    expect(script.match(/^uci commit network$/gm)).toHaveLength(1);
    expect(script.match(/^uci commit dhcp$/gm)).toHaveLength(1);
  });

  it('escapes single quotes in every free-text field', () => {
    const evil = `x'; reboot; echo '`;
    const quoted = `'x'\\''; reboot; echo '\\'''`;
    const script = buildDefaults({
      pppoe: { username: evil, password: evil },
      wifi: { ssid: evil, key: evil },
    });
    expect(script).toContain(`uci set network.wan.username=${quoted}`);
    expect(script).toContain(`uci set network.wan.password=${quoted}`);
    expect(script).toContain(`wlan_ssid=${quoted}`);
    expect(script).toContain(`wlan_key=${quoted}`);
    // 除了被正确转义的形式之外，原始字符串不应该以任何别的方式出现。
    expect(script.split(quoted).join('')).not.toContain('reboot');
  });

  it('keeps command substitutions and variables literal', () => {
    const script = buildDefaults({ pppoe: { username: '$(id)', password: '`id` $HOME "x"' } });
    expect(script).toContain(`uci set network.wan.username='$(id)'`);
    expect(script).toContain(`uci set network.wan.password='\`id\` $HOME "x"'`);
  });

  it('returns a custom script unchanged when no option is set', () => {
    expect(buildDefaults({}, 'echo hello\r\necho world\n\n')).toBe('echo hello\necho world\n');
  });

  it('inserts the custom script after the generated part and before exit 0', () => {
    const script = buildDefaults({ hostname: 'router' }, 'echo custom');
    const lines = script.trimEnd().split('\n');
    expect(lines[lines.length - 1]).toBe('exit 0');
    expect(script.indexOf('uci commit system')).toBeLessThan(script.indexOf('echo custom'));
    expect(script.indexOf('echo custom')).toBeLessThan(script.lastIndexOf('exit 0'));
    expect(script.match(/^exit 0$/gm)).toHaveLength(1);
  });
});

describe('scriptLength', () => {
  it('counts UTF-8 bytes', () => {
    expect(scriptLength('abc')).toBe(3);
    expect(scriptLength('中文')).toBe(6);
  });
});
