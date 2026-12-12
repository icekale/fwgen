# fwgen — an online firmware builder for ImmortalWrt

[简体中文](README.md) | English

A website you host yourself: pick a device, tick packages, fill in a few system settings, and a few minutes
later download an [ImmortalWrt](https://immortalwrt.org) firmware built to that selection, configured from
the first boot.

Firmware is assembled with the ImageBuilder that ImmortalWrt publishes, and the device and package lists are
read from the official metadata, so every officially supported device can be chosen without any per-device
maintenance.

![The packages step](docs/images/packages.png)

The page is available in Chinese and English; the documentation under `docs/` is in Chinese.

## Features

- **Every official device**, searchable by name or model; releases, and optionally snapshots.
- **Packages**: common add-ons grouped by category, any other package by name, removal of default packages,
  themes. Each add-on shows roughly how much space it takes, the firmware size is estimated, and presets
  (main router, side router, soft router with Docker) fill in a common set in one click.
- **System settings**: LAN address, password, hostname, bypass-router mode, PPPoE, WiFi, IPv6 off, HTTPS for
  the web interface. They become a first-boot script that is written into the firmware and shown in full on
  the page; your own script can be appended.
- **Image options**: root partition size; for x86 the filesystem, boot method and VM disk formats.
- **Three ways to build**, switchable on the page (see below).
- **Third-party package sources** configured by the site; the example file sets up iStore and Nikki.
- **Administration page** behind a password: hand out and revoke access tokens, and see build counts,
  failure rate, the most built devices and disk use.
- **Save and share**: exports omit password fields and tokens. Review custom scripts for secrets before sharing and confirm them before use. Recent
  builds are remembered in the browser.

## Three ways to build

| | Self-hosted | Official ASU | GitHub Actions |
| --- | --- | --- | --- |
| Where the build runs | the server this project is deployed on | ImmortalWrt's `sysupgrade.immortalwrt.org` | a repository of the visitor's own |
| Whose resources | the site's | ImmortalWrt's | the visitor's Actions allowance |
| Official packages, first-boot script, root partition size | yes | yes | yes |
| x86 image options | yes | no | yes |
| Third-party package sources | yes | no | no |
| File packages | yes (with a token) | no | no |
| Live log | yes | no | no, but a link to the run |

With the last two, the visitor's browser talks to the official ASU or to GitHub directly; the request does not
pass through the site's server.

## Quick start

You need an x86-64 Linux server with Docker and Docker Compose; 2 cores, 4 GB of memory and 40 GB of disk are
a comfortable minimum (2 GB of memory works, see the deployment guide).

```sh
git clone https://github.com/icekale/fwgen.git
cd fwgen
cp .env.example .env      # adjust; every setting is explained in the file
docker compose pull       # fetch the published image
docker compose up -d
```

The service listens on `127.0.0.1:8787` only. Put an HTTPS reverse proxy in front of it, and read
[the deployment guide](docs/deploy.md) (Chinese) before going public: it covers the proxy settings that the
per-visitor limits depend on, what the build sandbox needs from the host, and the security notes.

## Security, briefly

- Every build runs in its own sandbox (bubblewrap): it sees neither the server's files and tokens nor other builds.
- ImmortalWrt signs its checksum lists; the server verifies the signature, then the ImageBuilder's checksum,
  so a tampered mirror cannot get into a firmware.
- The device password is hashed in the browser; the server never receives it in plain text.
- A GitHub token stays in the visitor's browser and is sent to GitHub only.
- Per-visitor limits, a queue ceiling, optional access tokens and optional verification (Cloudflare Turnstile).

## Status

Version 0.1.0. The Docker deployment has been run for real on Debian 13 with AppArmor: sandbox on, complete
builds for x86/64 and mediatek/filogic, the latter with third-party sources. On Ubuntu 24.04, CI starts the
service the documented way on every push and checks that the sandbox works.

This project is not affiliated with ImmortalWrt or OpenWrt. Flashing firmware carries risk: make sure the image
matches your device and keep a way to recover.

## Licence

[MIT](LICENSE). The software inside a generated firmware is under its own licences.
