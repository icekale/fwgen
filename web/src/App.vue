<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { build, syncFromLocation } from './build';
import BuildView from './components/BuildView.vue';
import CaptchaBox from './components/CaptchaBox.vue';
import ConfigTools from './components/ConfigTools.vue';
import DeviceSearch from './components/DeviceSearch.vue';
import FilesUpload from './components/FilesUpload.vue';
import ImageOptions from './components/ImageOptions.vue';
import ImportNotice from './components/ImportNotice.vue';
import PackageSection from './components/PackageSection.vue';
import ScriptSection from './components/ScriptSection.vue';
import SubmitBar from './components/SubmitBar.vue';
import SystemOptions from './components/SystemOptions.vue';
import TokenDialog from './components/TokenDialog.vue';
import { LOCALES, locale, setLocale, t, type Locale } from './i18n';
import {
  asuError,
  asuLoading,
  captchaConfig,
  consumeShareHash,
  form,
  isSelf,
  loadAsuOverview,
  loadDeviceInfo,
  loadDevices,
  loadOverview,
  overview,
  overviewError,
  overviewLoading,
  pkgIndex,
  profiles,
  showImageOptions,
  targetProfile,
  token,
} from './state';

const tokenOpen = ref(false);

// 英文界面优先用站点配置的英文标题，没有配置时退回中文标题。
const siteTitle = computed(() => {
  const site = overview.value?.site;
  return (locale.value === 'en' && site?.title_en) || site?.title || t('app.title');
});
const notice = computed(() => overview.value?.site?.notice ?? '');

/** 表单页还是构建页。提交中（还没拿到 hash）仍停留在表单页。 */
const showBuild = computed(() => build.phase !== 'idle' && build.phase !== 'submitting');
const deviceReady = computed(() => !!form.device && !!profiles.value && !!pkgIndex.value && !!targetProfile.value);

watch(siteTitle, (title) => (document.title = title), { immediate: true });

function onLocale(event: Event): void {
  setLocale((event.target as HTMLSelectElement).value as Locale);
}

async function init(): Promise<void> {
  const versionBefore = form.version;
  await loadOverview();
  if (!overview.value) return;
  // 分享链接里的配置要在加载机型数据之前套用。
  consumeShareHash();
  // 版本没变时 watcher 不会触发，这里手动加载一次机型数据。
  if (form.version === versionBefore) {
    void loadDevices();
    void loadDeviceInfo();
  }
  syncFromLocation();
}

/** 地址栏变化：可能是分享链接，也可能是某个构建的地址。 */
function onHashChange(): void {
  // 服务器信息还没到时先不动，init 会处理当前的地址。
  if (overview.value) consumeShareHash();
  syncFromLocation();
}

onMounted(() => {
  setLocale(locale.value);
  window.addEventListener('hashchange', onHashChange);
  void init();
});

onBeforeUnmount(() => {
  window.removeEventListener('hashchange', onHashChange);
});

// 切换视图后回到页面顶部。
watch(showBuild, () => window.scrollTo({ top: 0 }));
</script>

<template>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <svg class="logo" viewBox="0 0 32 32" aria-hidden="true">
          <rect width="32" height="32" rx="7" />
          <path d="M8 20a8 8 0 0 1 16 0M12 20a4 4 0 0 1 8 0" />
          <circle cx="16" cy="21" r="1.8" />
        </svg>
        <div>
          <h1>{{ siteTitle }}</h1>
          <p>{{ t('app.subtitle') }}</p>
        </div>
      </div>

      <div class="topbar-tools">
        <div
          v-if="overview?.asu && !showBuild"
          class="segmented"
          role="radiogroup"
          :aria-label="t('backend.label')"
        >
          <label :class="{ on: form.backend === 'self' }">
            <input v-model="form.backend" type="radio" name="backend" value="self" />
            <span>{{ t('backend.self') }}</span>
          </label>
          <label :class="{ on: form.backend === 'asu' }">
            <input v-model="form.backend" type="radio" name="backend" value="asu" />
            <span>{{ t('backend.asu') }}</span>
          </label>
        </div>

        <button type="button" class="btn ghost small" @click="tokenOpen = true">
          {{ t('token.button') }}
          <span v-if="token" class="dot" :class="overview?.server.trusted ? 'ok' : 'bad'" aria-hidden="true"></span>
        </button>

        <select class="lang" :value="locale" :aria-label="t('lang.label')" @change="onLocale">
          <option v-for="item in LOCALES" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>
      </div>
    </div>
  </header>

  <main class="page">
    <p v-if="notice" class="alert info notice">{{ notice }}</p>

    <section v-if="!overview" class="card center">
      <p v-if="overviewLoading" class="muted">{{ t('app.loading') }}</p>
      <template v-else-if="overviewError">
        <p class="alert danger" role="alert">{{ t('app.loadFailed', { detail: overviewError }) }}</p>
        <button type="button" class="btn primary" @click="init">{{ t('app.retry') }}</button>
      </template>
    </section>

    <BuildView v-else-if="showBuild" />

    <template v-else>
      <div v-if="!isSelf" class="alert info">
        <p>{{ t('backend.asuHint') }}</p>
        <p v-if="asuLoading">{{ t('backend.asuLoading') }}</p>
        <p v-else-if="asuError" role="alert">
          {{ t('backend.asuFailed', { detail: asuError }) }}
          <button type="button" class="link" @click="loadAsuOverview()">{{ t('app.retry') }}</button>
        </p>
      </div>

      <ImportNotice />

      <DeviceSearch />

      <template v-if="deviceReady">
        <PackageSection />
        <SystemOptions />
        <ImageOptions v-if="showImageOptions" />
        <ScriptSection />
        <FilesUpload v-if="isSelf" />
      </template>
      <ConfigTools />
      <template v-if="deviceReady">
        <CaptchaBox v-if="captchaConfig" />
        <SubmitBar @token="tokenOpen = true" />
      </template>
    </template>
  </main>

  <footer class="footer">
    <p>{{ t('app.footer') }}</p>
  </footer>

  <TokenDialog :open="tokenOpen" @close="tokenOpen = false" />
</template>
