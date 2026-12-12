<script setup lang="ts">
import { computed, ref } from 'vue';
import { authorizeDownload, imageUrl, revokeDownloads, shareDownload, type Backend } from '../api';
import { build, leaveBuild } from '../build';
import { copyText } from '../clipboard';
import { formatSize, imageHints, sortImages } from '../images';
import { locale, t } from '../i18n';
import { formatTitle } from '../search';
import { github, overview, token } from '../state';
import { formatServerTime } from '../time';

const response = computed(() => build.response);

/** 下载链接所用的后端：由构建所属的后端决定，而不是表单里当前选的。 */
const backend = computed<Backend>(() => {
  const url = overview.value?.asu?.url;
  if (build.kind === 'asu' && url) return { kind: 'asu', url };
  const g = github.value;
  const at = build.repo ?? g;
  if (build.kind === 'github' && at) return { kind: 'github', token: '', owner: at.owner, repo: at.repo, branch: g?.branch ?? '' };
  return { kind: 'self', token: token.value };
});

const title = computed(() => {
  const titles = (response.value?.titles ?? []).map(formatTitle).filter(Boolean);
  return titles.join(' / ') || build.summary?.deviceTitle || response.value?.id || '';
});

const images = computed(() => sortImages(response.value?.images ?? []));
const binDir = computed(() => response.value?.bin_dir ?? build.hash);

function href(name: string): string {
  return imageUrl(backend.value, binDir.value, name);
}

const downloadError = ref(false);
const privateBuild = computed(() => build.kind === 'self' && overview.value?.server.token_required);
const shareMessage = ref('');
const sharing = ref(false);
async function changeShare(name?: string): Promise<void> {
  if (sharing.value) return;
  sharing.value = true;
  shareMessage.value = '';
  downloadError.value = false;
  const hash = build.hash;
  try {
    if (name) {
      const link = await shareDownload(hash, name, token.value);
      if (hash === build.hash) shareMessage.value = await copyText(link) ? t('result.copied') : link;
    } else {
      await revokeDownloads(hash, token.value);
      shareMessage.value = t('result.revoked');
    }
  } catch {
    downloadError.value = true;
  } finally {
    sharing.value = false;
  }
}
async function download(event: MouseEvent, name: string): Promise<void> {
  if (backend.value.kind !== 'self' || !overview.value?.server.token_required) return;
  event.preventDefault();
  const hash = build.hash;
  const url = href(name);
  downloadError.value = false;
  try {
    await authorizeDownload(hash, token.value);
    if (build.hash !== hash) return;
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
  } catch {
    downloadError.value = true;
  }
}

const manifestQuery = ref('');
const manifest = computed(() =>
  Object.entries(response.value?.manifest ?? {}).sort(([a], [b]) => a.localeCompare(b)),
);
const manifestFiltered = computed(() => {
  const q = manifestQuery.value.trim().toLowerCase();
  return q ? manifest.value.filter(([name]) => name.toLowerCase().includes(q)) : manifest.value;
});

const copied = ref('');
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

async function copy(text: string): Promise<void> {
  if (!(await copyText(text))) return;
  copied.value = text;
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copied.value = ''), 1500);
}

const accessUrl = computed(() => (build.summary?.lanIp ? `http://${build.summary.lanIp}` : ''));
</script>

<template>
  <section class="card">
    <div class="result-head">
      <h2>{{ t('result.title') }}</h2>
      <button type="button" class="btn" @click="leaveBuild">{{ t('result.again') }}</button>
    </div>

    <h3>{{ t('result.about') }}</h3>
    <dl class="info">
      <div v-if="title">
        <dt>{{ t('result.model') }}</dt>
        <dd>{{ title }}</dd>
      </div>
      <div v-if="response?.target">
        <dt>{{ t('result.target') }}</dt>
        <dd>{{ response.target }}<template v-if="response.id"> · {{ response.id }}</template></dd>
      </div>
      <div v-if="response?.version_number">
        <dt>{{ t('result.version') }}</dt>
        <dd>{{ response.version_number }}</dd>
      </div>
      <div v-if="response?.version_code">
        <dt>{{ t('result.versionCode') }}</dt>
        <dd>{{ response.version_code }}</dd>
      </div>
      <div v-if="response?.build_at">
        <dt>{{ t('result.buildAt') }}</dt>
        <dd>{{ formatServerTime(response.build_at, locale) }}</dd>
      </div>
      <div v-if="response?.expires_at">
        <dt>{{ t('result.expiresAt') }}</dt>
        <dd>{{ formatServerTime(response.expires_at, locale) }}</dd>
      </div>
      <div class="wide">
        <dt>{{ t('result.access') }}</dt>
        <dd>
          <template v-if="accessUrl">{{ accessUrl }}</template>
          <template v-else>{{ t('result.accessDefault') }}</template>
          · {{ t('result.user') }} ·
          {{ build.summary?.passwordSet ? t('result.passwordSet') : t('result.passwordDefault') }}
        </dd>
      </div>
    </dl>
  </section>

  <section class="card">
    <h2>{{ t('result.images') }}</h2>
    <p v-if="privateBuild" class="hint">
      {{ t('result.shareHint') }}
      <button type="button" class="link" :disabled="sharing" @click="changeShare()">{{ t('result.revoke') }}</button>
    </p>
    <p v-if="shareMessage" class="alert info" role="status">{{ shareMessage }}</p>
    <p v-if="downloadError" class="alert danger" role="alert">{{ t('build.downloadFailed') }}</p>
    <p v-if="build.kind === 'github'" class="hint">
      {{ t('github.downloadHint') }}
      <a v-if="response?.log_url" :href="response.log_url" target="_blank" rel="noopener noreferrer">
        {{ t('github.viewRun') }}
      </a>
    </p>
    <p v-if="images.length === 0" class="muted">{{ t('result.noImages') }}</p>
    <ul v-else class="images">
      <li v-for="image in images" :key="image.name" class="image">
        <div class="image-main">
          <a class="image-name" :href="href(image.name)" download @click="download($event, image.name)">{{ image.name }}</a>
          <div class="image-tags">
            <button v-if="privateBuild" type="button" class="link" :disabled="sharing" @click="changeShare(image.name)">{{ t('result.share') }}</button>
            <span v-if="image.type" class="badge">{{ image.type }}</span>
            <span v-if="image.filesystem" class="badge">{{ image.filesystem }}</span>
            <span v-if="image.size !== undefined" class="badge">{{ formatSize(image.size) }}</span>
          </div>
          <p v-for="hint in imageHints(image)" :key="hint" class="image-hint">{{ t(hint) }}</p>
          <p v-if="image.sha256" class="sha">
            <span class="sha-label">SHA256</span>
            <code>{{ image.sha256 }}</code>
            <button type="button" class="link" @click="copy(image.sha256)">
              {{ copied === image.sha256 ? t('result.copied') : t('result.copy') }}
            </button>
          </p>
        </div>
        <a class="btn primary" :href="href(image.name)" download @click="download($event, image.name)">{{ t('result.download') }}</a>
      </li>
    </ul>
  </section>

  <section v-if="manifest.length" class="card">
    <details class="fold">
      <summary>
        <h2>{{ t('result.manifest', { count: manifest.length }) }}</h2>
      </summary>
      <input
        v-model="manifestQuery"
        type="search"
        class="manifest-search"
        :placeholder="t('result.manifestSearch')"
        :aria-label="t('result.manifestSearch')"
        spellcheck="false"
      />
      <ul class="manifest">
        <li v-for="[name, version] in manifestFiltered" :key="name">
          <span>{{ name }}</span>
          <span class="muted">{{ version }}</span>
        </li>
      </ul>
    </details>
  </section>

  <section v-if="response?.stdout || response?.stderr" class="card">
    <h2>{{ t('result.logs') }}</h2>
    <details v-if="response?.stdout" class="fold">
      <summary>
        <h3>{{ t('result.stdout') }}</h3>
      </summary>
      <pre class="code log" tabindex="0">{{ response.stdout }}</pre>
    </details>
    <details v-if="response?.stderr" class="fold">
      <summary>
        <h3>{{ t('result.stderr') }}</h3>
      </summary>
      <pre class="code log" tabindex="0">{{ response.stderr }}</pre>
    </details>
  </section>
</template>
