<script setup lang="ts">
// 步骤栏：宽屏时竖排在左侧，窄屏时横排吸在页面顶部。
import { nextTick, ref, watch } from 'vue';
import { t } from '../i18n';
import { currentTab, deviceReady, goTab, tabSummary, tabs } from '../nav';

const nav = ref<HTMLElement | null>(null);

// 窄屏上步骤栏可以横向滚动，切换后把当前项带进视野。
watch(currentTab, async () => {
  await nextTick();
  const item = nav.value?.querySelector<HTMLElement>('[aria-current="step"]');
  const box = nav.value;
  if (!item || !box || box.scrollWidth <= box.clientWidth) return;
  box.scrollTo({ left: item.offsetLeft - (box.clientWidth - item.offsetWidth) / 2 });
});
</script>

<template>
  <nav ref="nav" class="steps" :aria-label="t('nav.label')">
    <button
      v-for="(tab, index) in tabs"
      :key="tab.id"
      type="button"
      class="step"
      :class="{
        on: tab.id === currentTab,
        bad: tab.errors > 0,
        done: tab.id === 'device' && deviceReady && tab.errors === 0,
      }"
      :disabled="!tab.enabled"
      :aria-current="tab.id === currentTab ? 'step' : undefined"
      @click="goTab(tab.id)"
    >
      <span class="step-mark" aria-hidden="true">{{ tab.errors > 0 ? '!' : index + 1 }}</span>
      <span class="step-text">
        <span class="step-title">{{ t(tab.label) }}</span>
        <span v-if="tab.errors > 0" class="step-sub">{{ t('nav.errors', { count: tab.errors }) }}</span>
        <span v-else-if="tab.enabled" class="step-sub">{{ tabSummary(tab.id) }}</span>
      </span>
    </button>
  </nav>
</template>
