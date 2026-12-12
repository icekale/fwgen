<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { adminOpen, syncAdminFromLocation } from './admin';
import { redeemDownload } from './api';
import { build, syncFromLocation } from './build';
import AdminView from './components/AdminView.vue';
import BuildView from './components/BuildView.vue';
import ConfigTools from './components/ConfigTools.vue';
import DeviceSearch from './components/DeviceSearch.vue';
import FilesUpload from './components/FilesUpload.vue';
import GithubDialog from './components/GithubDialog.vue';
import ImageOptions from './components/ImageOptions.vue';
import ImportNotice from './components/ImportNotice.vue';
import PackageSection from './components/PackageSection.vue';
import RecentBuilds from './components/RecentBuilds.vue';
import ScriptSection from './components/ScriptSection.vue';
import StepNav from './components/StepNav.vue';
import SubmitBar from './components/SubmitBar.vue';
import SystemOptions from './components/SystemOptions.vue';
import TokenDialog from './components/TokenDialog.vue';
import { LOCALES, locale, setLocale, t, type Locale, type MessageKey } from './i18n';
import { currentTab, deviceReady, goTab, hasImageTab } from './nav';
import {
  asuError,
  asuLoading,
  consumeShareHash,
  form,
  github,
  githubDialogOpen,
  imported,
  isGithub,
  isSelf,
  loadAsuOverview,
  loadDeviceInfo,
  loadDevices,
  loadOverview,
  overview,
  overviewError,
  overviewLoading,
  token,
} from './state';

const tokenOpen = ref(false);
const sharedFile = ref<{ name: string; url: string } | null>(null);
const shareFailed = ref(false);
let shareGeneration = 0;

function checkDownload(): void {
  const generation = ++shareGeneration;
  sharedFile.value = null;
  shareFailed.value = false;
  const share = /^#\/download\/([a-f0-9]{48})$/.exec(location.hash)?.[1];
  if (!share) return;
  history.replaceState(null, '', location.pathname + location.search);
  void redeemDownload(share).then((file) => {
    if (generation === shareGeneration) sharedFile.value = file;
  }, () => {
    if (generation === shareGeneration) shareFailed.value = true;
  });
}

// 英文界面优先用站点配置的英文标题，没有配置时退回中文标题。
const siteTitle = computed(() => {
  const site = overview.value?.site;
  return (locale.value === 'en' && site?.title_en) || site?.title || t('app.title');
});
const notice = computed(() => overview.value?.site?.notice ?? '');

/** 表单页还是构建页。提交中（还没拿到 hash）仍停留在表单页。 */
const showBuild = computed(() => build.phase !== 'idle' && build.phase !== 'submitting');

// 构建的进展也写进标签页标题：切到别的标签页时，不开通知也看得到。
const TITLE_MARKS: Partial<Record<typeof build.phase, MessageKey>> = {
  running: 'title.running',
  done: 'title.done',
  failed: 'title.failed',
};
const pageTitle = computed(() => {
  const mark = adminOpen.value ? undefined : TITLE_MARKS[build.phase];
  return mark ? `${t(mark)} · ${siteTitle.value}` : siteTitle.value;
});
watch(pageTitle, (title) => (document.title = title), { immediate: true });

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
  if (!adminOpen.value) syncFromLocation();
}

/** 地址栏变化：可能是分享链接，也可能是某个构建的地址。 */
function onHashChange(): void {
  checkDownload();
  // 管理页面有自己的地址；在它上面时，不去动构建和分享链接。
  if (syncAdminFromLocation()) return;
  // 服务器信息还没到时先不动，init 会处理当前的地址。
  if (overview.value) consumeShareHash();
  syncFromLocation();
}

onMounted(() => {
  checkDownload();
  setLocale(locale.value);
  syncAdminFromLocation();
  window.addEventListener('hashchange', onHashChange);
  void init();
});

onBeforeUnmount(() => {
  window.removeEventListener('hashchange', onHashChange);
});

// 切换视图或分区后回到页面顶部。
watch([showBuild, currentTab, adminOpen], () => window.scrollTo({ top: 0 }));

// 套用了一份配置（分享链接或文件）：从第一个分区开始看。
watch(imported, (notice) => {
  if (notice && !notice.failed) goTab('device');
});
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
          v-if="(overview?.asu || overview?.github?.enabled) && !showBuild && !adminOpen"
          class="segmented"
          role="radiogroup"
          :aria-label="t('backend.label')"
        >
          <label :class="{ on: form.backend === 'self' }">
            <input v-model="form.backend" :disabled="build.phase === 'submitting'" type="radio" name="backend" value="self" />
            <span>{{ t('backend.self') }}</span>
          </label>
          <label v-if="overview?.asu" :class="{ on: form.backend === 'asu' }">
            <input v-model="form.backend" :disabled="build.phase === 'submitting'" type="radio" name="backend" value="asu" />
            <span>{{ t('backend.asu') }}</span>
          </label>
          <label v-if="overview?.github?.enabled" :class="{ on: form.backend === 'github' }">
            <input v-model="form.backend" :disabled="build.phase === 'submitting'" type="radio" name="backend" value="github" />
            <span>{{ t('backend.github') }}</span>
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
    <p v-if="shareFailed" class="alert danger" role="alert">{{ t('build.downloadFailed') }}</p>
    <section v-if="sharedFile" class="card">
      <h2>{{ t('result.download') }}</h2>
      <a class="image-name" :href="sharedFile.url" download>{{ sharedFile.name }}</a>
    </section>
    <p v-if="notice" class="alert info notice">{{ notice }}</p>

    <AdminView v-if="adminOpen" />

    <section v-else-if="!overview" class="card center">
      <p v-if="overviewLoading" class="muted">{{ t('app.loading') }}</p>
      <template v-else-if="overviewError">
        <p class="alert danger" role="alert">{{ t('app.loadFailed', { detail: overviewError }) }}</p>
        <button type="button" class="btn primary" @click="init">{{ t('app.retry') }}</button>
      </template>
    </section>

    <BuildView v-else-if="showBuild" />

    <template v-else>
      <div v-if="isGithub" class="alert info">
        <p>{{ t('github.hint') }}</p>
        <p v-if="github">
          {{ t('github.connected', { repo: `${github.owner}/${github.repo}` }) }}
          <button type="button" class="link" @click="githubDialogOpen = true">{{ t('github.settings') }}</button>
        </p>
        <p v-else>
          <button type="button" class="btn primary small" @click="githubDialogOpen = true">
            {{ t('github.connect') }}
          </button>
        </p>
        <p v-if="github && !github.private" class="import-warning">{{ t('github.publicWarning') }}</p>
      </div>
      <div v-else-if="!isSelf" class="alert info">
        <p>{{ t('backend.asuHint') }}</p>
        <p v-if="asuLoading">{{ t('backend.asuLoading') }}</p>
        <p v-else-if="asuError" role="alert">
          {{ t('backend.asuFailed', { detail: asuError }) }}
          <button type="button" class="link" @click="loadAsuOverview()">{{ t('app.retry') }}</button>
        </p>
      </div>

      <ImportNotice />

      <div class="workspace">
        <StepNav />

        <!-- 各分区都留在页面里，只显示当前的一个：切换时填了一半的内容和展开状态不会丢。 -->
        <div class="panels">
          <div v-show="currentTab === 'device'" class="panel">
            <DeviceSearch />
            <RecentBuilds />
          </div>
          <template v-if="deviceReady">
            <div v-show="currentTab === 'packages'" class="panel">
              <PackageSection />
            </div>
            <div v-show="currentTab === 'system'" class="panel">
              <SystemOptions />
            </div>
            <div v-if="hasImageTab" v-show="currentTab === 'image'" class="panel">
              <ImageOptions />
            </div>
          </template>
          <div v-show="currentTab === 'advanced'" class="panel">
            <template v-if="deviceReady">
              <ScriptSection />
              <FilesUpload v-if="isSelf" />
            </template>
            <ConfigTools />
          </div>

          <SubmitBar v-if="deviceReady" @token="tokenOpen = true" />
        </div>
      </div>
    </template>
  </main>

  <footer class="footer">
    <p>
      {{ t('app.footer') }}
      <a v-if="overview?.admin?.enabled && !adminOpen" class="footer-link" href="#/admin">{{ t('admin.link') }}</a>
    </p>
  </footer>

  <TokenDialog :open="tokenOpen" @close="tokenOpen = false" />
  <GithubDialog v-if="overview?.github?.enabled" :open="githubDialogOpen" @close="githubDialogOpen = false" />
</template>
