<script setup lang="ts">
// 本浏览器里最近发起的构建：关掉页面之后，从这里回到还没下载的固件。
import { onMounted } from 'vue';
import { clearRecentBuilds, loadRecentBuilds, recentBuilds, type RecentBuild } from '../build';
import { locale, t, type MessageKey } from '../i18n';
import type { BackendKind } from '../types';

const BACKEND: Record<BackendKind, MessageKey> = {
  self: 'backend.self',
  asu: 'backend.asu',
  github: 'backend.github',
};

// 每次回到表单页都重新读一遍：刚结束的那次构建要出现在列表里。
onMounted(() => loadRecentBuilds());

function when(at: number): string {
  return new Date(at).toLocaleString(locale.value === 'zh' ? 'zh-CN' : 'en-GB', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/** 版本 · 构建方式 · 时间。 */
function meta(item: RecentBuild): string {
  return [item.version, t(BACKEND[item.kind]), when(item.at)].filter(Boolean).join(' · ');
}
</script>

<template>
  <section v-if="recentBuilds.length" class="card recent">
    <div class="result-head">
      <h2>{{ t('recent.title') }}</h2>
      <button type="button" class="link" @click="clearRecentBuilds">{{ t('recent.clear') }}</button>
    </div>
    <p class="hint">{{ t('recent.hint') }}</p>
    <ul class="recent-list">
      <li v-for="item in recentBuilds" :key="item.address">
        <a :href="item.address">{{ item.deviceTitle || item.hash }}</a>
        <span class="muted">{{ meta(item) }}</span>
      </li>
    </ul>
  </section>
</template>
