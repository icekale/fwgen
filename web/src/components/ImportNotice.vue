<script setup lang="ts">
// 导入配置（文件或分享链接）之后的提示。
import { computed } from 'vue';
import { t } from '../i18n';
import { canUndoImport, dismissImport, imported, undoImport } from '../state';

const headline = computed(() => {
  const notice = imported.value;
  if (!notice) return '';
  if (notice.failed) return t(notice.source === 'file' ? 'config.badFile' : 'config.badLink');
  return t(notice.source === 'file' ? 'config.importedFile' : 'config.importedLink');
});
</script>

<template>
  <div v-if="imported" class="alert import-notice" :class="imported.failed ? 'danger' : 'info'" role="status">
    <p>
      {{ headline }}
      <template v-if="!imported.failed">{{ t('config.importedSecrets') }}</template>
    </p>
    <p v-if="imported.versionDropped">
      {{ t('config.versionDropped', { version: imported.versionDropped }) }}
    </p>
    <p v-if="imported.hasScript" class="import-warning">{{ t('config.importedScript') }}</p>
    <div class="import-actions">
      <button v-if="canUndoImport && !imported.failed" type="button" class="btn small" @click="undoImport">
        {{ t('config.undo') }}
      </button>
      <button type="button" class="btn small ghost" @click="dismissImport">{{ t('config.dismiss') }}</button>
    </div>
  </div>
</template>
