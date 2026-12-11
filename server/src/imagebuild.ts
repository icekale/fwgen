import type { BuildRequest, ImageOptions } from './request.ts';

const FILESYSTEM_SYMBOLS: Record<string, string> = {
  squashfs: 'CONFIG_TARGET_ROOTFS_SQUASHFS',
  ext4: 'CONFIG_TARGET_ROOTFS_EXT4FS',
  targz: 'CONFIG_TARGET_ROOTFS_TARGZ',
};

const BOOT_SYMBOLS: Record<string, string> = {
  bios: 'CONFIG_GRUB_IMAGES',
  efi: 'CONFIG_GRUB_EFI_IMAGES',
};

const FORMAT_SYMBOLS: Record<string, string> = {
  qcow2: 'CONFIG_QCOW2_IMAGES',
  vdi: 'CONFIG_VDI_IMAGES',
  vmdk: 'CONFIG_VMDK_IMAGES',
  vhdx: 'CONFIG_VHDX_IMAGES',
  iso: 'CONFIG_ISO_IMAGES',
};

function enabledSymbols(config: string): Set<string> {
  const enabled = new Set<string>();
  for (const line of config.split('\n')) {
    const m = /^(CONFIG_[A-Za-z0-9_]+)=y$/.exec(line);
    if (m) enabled.add(m[1]!);
  }
  return enabled;
}

/**
 * Narrows an ImageBuilder `.config` to the image kinds a request asked for.
 *
 * Only symbols the ImageBuilder shipped enabled are ever touched, and they are
 * only ever switched off: an ImageBuilder cannot be relied on to produce an
 * image kind it was not built with. Within the filesystem and boot groups a
 * selection that would switch off everything the target has is ignored, since
 * that would leave no image at all.
 */
export function applyImageOptions(originalConfig: string, image: ImageOptions | undefined): string {
  const enabled = enabledSymbols(originalConfig);
  const disable = new Set<string>();

  const narrow = (symbols: Record<string, string>, selected: string[] | undefined, keepSome: boolean) => {
    if (!selected) return;
    const available = Object.entries(symbols).filter(([, sym]) => enabled.has(sym));
    const dropped = available.filter(([name]) => !selected.includes(name));
    if (keepSome && dropped.length === available.length) return;
    for (const [, sym] of dropped) disable.add(sym);
  };

  narrow(FILESYSTEM_SYMBOLS, image?.filesystems, true);
  narrow(BOOT_SYMBOLS, image?.boot, true);
  narrow(FORMAT_SYMBOLS, image?.formats, false);

  if (disable.size === 0) return originalConfig;
  return originalConfig
    .split('\n')
    .map((line) => {
      const m = /^(CONFIG_[A-Za-z0-9_]+)=y$/.exec(line);
      return m && disable.has(m[1]!) ? `# ${m[1]} is not set` : line;
    })
    .join('\n');
}

/**
 * Builds the PACKAGES list for make. With `diff_packages` the request lists
 * everything that should be installed, so every default package it leaves out
 * is removed explicitly.
 */
export function resolvePackages(
  request: Pick<BuildRequest, 'packages' | 'diff_packages'>,
  defaultPackages: string[],
  devicePackages: string[],
): string[] {
  if (!request.diff_packages) return request.packages;
  const wanted = new Set(request.packages.filter((p) => !p.startsWith('-')));
  const removed = new Set(request.packages.filter((p) => p.startsWith('-')));
  for (const p of [...defaultPackages, ...devicePackages]) {
    // device_packages may itself contain removals such as "-kmod-foo".
    if (p.startsWith('-')) continue;
    if (!wanted.has(p)) removed.add(`-${p}`);
  }
  return [...wanted, ...removed].sort();
}

/** Parses `make manifest` output ("name - version" per line). */
export function parseManifest(text: string): Record<string, string> {
  const manifest: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^(\S+) - (\S+)$/.exec(line.trim());
    if (m) manifest[m[1]!] = m[2]!;
  }
  return manifest;
}

/** Pulls the lines that explain a failed package selection out of make's stderr. */
export function packageError(stderr: string): string | undefined {
  const lines = stderr.split('\n').map((l) => l.trimEnd());
  // apk: "ERROR: unable to select packages:" followed by indented details.
  const apk = lines.findIndex((l) => /^ERROR: unable to select packages/.test(l));
  if (apk >= 0) {
    const details: string[] = [];
    for (const l of lines.slice(apk + 1)) {
      if (!/^\s+\S/.test(l)) break;
      details.push(l.trim());
      if (details.length >= 20) break;
    }
    const summary = details.map((d) => d.replace(/:$/, '')).join(' ');
    return `Impossible package selection: ${summary || 'see the build log'}`;
  }
  // opkg: one line per problem.
  const opkg = lines.filter(
    (l) => /Unknown package '/.test(l) || /Cannot install package/.test(l) || /cannot find dependency/.test(l) ||
      /check_data_file_clashes/.test(l),
  );
  if (opkg.length > 0) {
    const unique = [...new Set(opkg.map((l) => l.replace(/^\s*\*\s*/, '').replace(/^Collected errors:\s*/, '').trim()))];
    return `Impossible package selection: ${unique.slice(0, 20).join('; ')}`;
  }
  return undefined;
}
