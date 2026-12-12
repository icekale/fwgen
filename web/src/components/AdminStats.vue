<script setup lang="ts">
// 管理页面上的统计：几个总数、最近 30 天每天的构建数、热门机型、磁盘占用。
import { computed } from 'vue';
import { admin, dailyBars, durationText } from '../admin';
import { locale, t, type MessageKey } from '../i18n';
import { formatServerTime } from '../time';

const stats = computed(() => admin.stats);
const bars = computed(() => (stats.value ? dailyBars(stats.value.days) : []));
const peak = computed(() => Math.max(1, ...bars.value.map((bar) => bar.builds)));
const recentTotal = computed(() => bars.value.reduce((sum, bar) => sum + bar.builds, 0));

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const gb = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
const shortDate = (date: string): string => date.slice(5);

const lowDisk = computed(() => !!stats.value && stats.value.disk.free_mb < stats.value.disk.min_free_mb * 2);

const DISK_LABELS: Record<string, MessageKey> = {
  imagebuilders: 'admin.stats.diskIb',
  results: 'admin.stats.diskResults',
  packages: 'admin.stats.diskPackages',
  sources: 'admin.stats.diskSources',
  work: 'admin.stats.diskWork',
};
const diskParts = computed(() =>
  Object.entries(stats.value?.disk.used_mb ?? {})
    .filter(([name]) => name in DISK_LABELS)
    .sort((a, b) => b[1] - a[1]),
);

/** "25.12.2 x86/64 generic" → 版本和机型分开显示。 */
function splitDevice(device: string): { version: string; rest: string } {
  const space = device.indexOf(' ');
  return space < 0 ? { version: '', rest: device } : { version: device.slice(0, space), rest: device.slice(space + 1) };
}

function barTitle(bar: { date: string; builds: number; failed: number }): string {
  return t('admin.stats.barTitle', { date: bar.date, builds: bar.builds, failed: bar.failed });
}
</script>

<template>
  <section v-if="stats" class="card">
    <h2>{{ t('admin.stats.title') }}</h2>
    <p class="hint">{{ t('admin.stats.since', { time: formatServerTime(stats.since, locale) }) }}</p>

    <div class="stat-tiles">
      <div class="stat-tile">
        <span class="stat-label">{{ t('admin.stats.built') }}</span>
        <strong class="stat-value">{{ stats.totals.built + stats.totals.failed }}</strong>
        <small>{{ t('admin.stats.builtSub', { cached: stats.totals.cached, rejected: stats.totals.rejected }) }}</small>
      </div>
      <div class="stat-tile">
        <span class="stat-label">{{ t('admin.stats.failureRate') }}</span>
        <strong class="stat-value">{{ percent(stats.totals.failure_rate) }}</strong>
        <small>{{ t('admin.stats.failedSub', { failed: stats.totals.failed }) }}</small>
      </div>
      <div class="stat-tile">
        <span class="stat-label">{{ t('admin.stats.average') }}</span>
        <strong class="stat-value">{{ durationText(stats.totals.average_build_seconds) }}</strong>
        <small>{{ t('admin.stats.queueSub', stats.queue) }}</small>
      </div>
      <div class="stat-tile">
        <span class="stat-label">{{ t('admin.stats.disk') }}</span>
        <strong class="stat-value">{{ gb(stats.disk.free_mb) }}</strong>
        <small :class="{ 'warn-text': lowDisk }">
          {{ t(lowDisk ? 'admin.stats.diskLow' : 'admin.stats.diskSub', { total: gb(stats.disk.total_mb) }) }}
        </small>
      </div>
    </div>

    <div class="block">
      <div class="block-head">
        <h3>{{ t('admin.stats.daily') }}</h3>
        <span class="badge">{{ t('admin.stats.dailyTotal', { count: recentTotal }) }}</span>
      </div>
      <div class="day-chart" role="img" :aria-label="t('admin.stats.dailyAria', { count: recentTotal })">
        <span class="day-peak">{{ peak }}</span>
        <div class="day-bars">
          <div v-for="bar in bars" :key="bar.date" class="day-col" :title="barTitle(bar)">
            <span v-if="bar.builds" class="day-bar" :style="{ height: `${(bar.builds / peak) * 100}%` }"></span>
          </div>
        </div>
        <div class="day-axis">
          <span>{{ shortDate(bars[0]?.date ?? '') }}</span>
          <span>{{ shortDate(bars[bars.length - 1]?.date ?? '') }}</span>
        </div>
      </div>
      <details class="fold day-table">
        <summary>{{ t('admin.stats.table') }}</summary>
        <div class="admin-table">
          <table>
            <thead>
              <tr>
                <th scope="col">{{ t('admin.stats.colDate') }}</th>
                <th scope="col">{{ t('admin.stats.colBuilds') }}</th>
                <th scope="col">{{ t('admin.stats.colFailed') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="bar in [...bars].reverse()" :key="bar.date">
                <th scope="row">{{ bar.date }}</th>
                <td>{{ bar.builds }}</td>
                <td>{{ bar.failed }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>
    </div>

    <div class="block">
      <h3>{{ t('admin.stats.devices') }}</h3>
      <p v-if="!stats.top_devices.length" class="muted">{{ t('admin.stats.noDevices') }}</p>
      <div v-else class="admin-table stat-devices">
        <table>
          <thead>
            <tr>
              <th scope="col">{{ t('admin.stats.colDevice') }}</th>
              <th scope="col">{{ t('admin.stats.colVersion') }}</th>
              <th scope="col">{{ t('admin.stats.colBuilds') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in stats.top_devices.slice(0, 15)" :key="row.device">
              <th scope="row"><code>{{ splitDevice(row.device).rest }}</code></th>
              <td>{{ splitDevice(row.device).version }}</td>
              <td>{{ row.builds }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="diskParts.length" class="block">
      <h3>{{ t('admin.stats.diskUse') }}</h3>
      <div class="admin-table">
        <table>
          <tbody>
            <tr v-for="[name, mb] in diskParts" :key="name">
              <th scope="row">{{ t(DISK_LABELS[name]!) }}</th>
              <td>{{ gb(mb) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>
