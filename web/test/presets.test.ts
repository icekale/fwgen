import { describe, expect, it } from 'vitest';
import { PRESETS, missingInPreset, presetChanges } from '../src/presets';
import { dailyBars } from '../src/admin';

const docker = PRESETS.find((p) => p.id === 'docker')!;
const bypass = PRESETS.find((p) => p.id === 'bypass')!;

describe('presets', () => {
  it('only picks packages the device has, and sets the root partition only where it can be set', () => {
    const index = { 'luci-app-dockerman': '1', 'luci-app-ttyd': '1' };
    expect(presetChanges(docker, { index, rootfs: true, maxRootfs: 512 })).toEqual({
      selected: ['luci-app-dockerman', 'luci-app-ttyd'],
      bypass: false,
      rootfsSize: 512,
    });
    expect(presetChanges(docker, { index, rootfs: false, maxRootfs: 4096 }).rootfsSize).toBeUndefined();
    expect(missingInPreset(docker, index)).toEqual(['luci-app-diskman', 'luci-app-samba4', 'luci-app-filemanager']);
    expect(presetChanges(bypass, { index: null, rootfs: false, maxRootfs: 1024 }).bypass).toBe(true);
  });

  it('every preset names packages that exist in the catalog spelling', () => {
    for (const preset of PRESETS) for (const name of preset.packages) expect(name).toMatch(/^luci-app-[a-z0-9-]+$/);
  });
});

describe('daily statistics', () => {
  it('fills the days without builds with zero, oldest first', () => {
    const now = Date.parse('2026-12-12T08:00:00Z');
    const bars = dailyBars({ '2026-12-12': { built: 3, failed: 1, cached: 9, rejected: 0, seconds: 1 } }, 3, now);
    expect(bars).toEqual([
      { date: '2026-12-10', builds: 0, failed: 0 },
      { date: '2026-12-11', builds: 0, failed: 0 },
      { date: '2026-12-12', builds: 4, failed: 1 },
    ]);
  });
});
