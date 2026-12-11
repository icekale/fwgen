<script setup lang="ts">
// 配置的导出、导入和分享链接。
import { computed, ref, watch } from 'vue';
import { copyText } from '../clipboard';
import { t } from '../i18n';
import { MAX_LINK_LENGTH, configFileName, exportConfig, parseConfigText, shareHash } from '../share';
import { goTab } from '../nav';
import { applyConfig, form, resetForm } from '../state';

/** 导入文件的大小上限：正常的配置文件只有几 KB。 */
const MAX_FILE_BYTES = 1024 * 1024;

const fileInput = ref<HTMLInputElement | null>(null);
const withScript = ref(false);
const link = ref('');
const linkNote = ref<'' | 'copied' | 'copyFailed'>('');
const tooLong = ref(0);
const fileError = ref<'' | 'badFile' | 'fileTooLarge'>('');

const hasScript = computed(() => form.customScript.trim() !== '');

// 选项一变，之前生成的链接就过时了。
watch(
  [form, withScript],
  () => {
    link.value = '';
    linkNote.value = '';
    tooLong.value = 0;
  },
  { deep: true },
);

function exportFile(): void {
  const config = exportConfig(form, { script: true, compact: false });
  const blob = new Blob([`${JSON.stringify(config, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = configFileName(form);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function onFile(event: Event): Promise<void> {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  target.value = '';
  if (!file) return;
  fileError.value = '';
  if (file.size > MAX_FILE_BYTES) {
    fileError.value = 'fileTooLarge';
    return;
  }
  let fields: ReturnType<typeof parseConfigText>;
  try {
    fields = parseConfigText(await file.text());
  } catch {
    fields = null;
  }
  if (!fields) {
    fileError.value = 'badFile';
    return;
  }
  applyConfig(fields, 'file');
  // 提示显示在页面顶部，导入的内容也从第一个分区开始看。
  goTab('device');
  window.scrollTo({ top: 0 });
}

async function share(): Promise<void> {
  const config = exportConfig(form, { script: withScript.value && hasScript.value, compact: true });
  const url = `${location.origin}${location.pathname}${shareHash(config)}`;
  if (url.length > MAX_LINK_LENGTH) {
    link.value = '';
    linkNote.value = '';
    tooLong.value = url.length;
    return;
  }
  tooLong.value = 0;
  link.value = url;
  linkNote.value = (await copyText(url)) ? 'copied' : 'copyFailed';
}

function reset(): void {
  if (window.confirm(t('build.resetConfirm'))) resetForm();
}

function selectAll(event: Event): void {
  (event.target as HTMLInputElement).select();
}
</script>

<template>
  <section class="card">
    <h2>{{ t('config.section') }}</h2>
    <p class="hint">{{ t('config.hint') }}</p>

    <div class="config-actions">
      <button type="button" class="btn" @click="exportFile">{{ t('config.export') }}</button>
      <input
        ref="fileInput"
        class="visually-hidden"
        type="file"
        accept=".json,application/json"
        tabindex="-1"
        @change="onFile"
      />
      <button type="button" class="btn" @click="fileInput?.click()">{{ t('config.import') }}</button>
      <button type="button" class="btn" @click="share">{{ t('config.share') }}</button>
      <button type="button" class="btn ghost reset" @click="reset">{{ t('build.reset') }}</button>
    </div>

    <p v-if="fileError" class="field-error" role="alert">
      {{ t(fileError === 'badFile' ? 'config.badFile' : 'config.fileTooLarge') }}
    </p>

    <label v-if="hasScript" class="check">
      <input v-model="withScript" type="checkbox" />
      <span>
        {{ t('config.shareScript') }}
        <small>{{ t('config.shareScriptHint') }}</small>
      </span>
    </label>

    <p v-if="tooLong" class="field-error" role="alert">{{ t('config.tooLong', { length: tooLong }) }}</p>

    <div v-if="link" class="field">
      <label class="field-label" for="share-link">{{ t('config.link') }}</label>
      <input id="share-link" type="text" readonly :value="link" spellcheck="false" @focus="selectAll" />
      <p class="field-hint" role="status">
        {{ t(linkNote === 'copied' ? 'config.copied' : 'config.copyFailed') }}
      </p>
    </div>
  </section>
</template>
