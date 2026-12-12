<script setup lang="ts">
import { computed, ref } from 'vue';
import { ApiError, uploadFiles } from '../api';
import { formatSize } from '../images';
import { t } from '../i18n';
import { clearUpload, currentUpload, filesAvailable, overview, token, upload } from '../state';

const input = ref<HTMLInputElement | null>(null);
const maxMb = computed(() => overview.value?.server.max_files_size_mb ?? 0);
const serverEnabled = computed(() => !!overview.value?.server.allow_files);

async function onChange(event: Event): Promise<void> {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  target.value = '';
  if (!file) return;

  clearUpload();
  const current = currentUpload();
  upload.name = file.name;

  if (!/\.(tar\.gz|tgz|zip)$/i.test(file.name)) {
    upload.error = t('files.badType');
    return;
  }
  if (maxMb.value > 0 && file.size > maxMb.value * 1024 * 1024) {
    upload.error = t('files.tooLarge', { max: maxMb.value });
    return;
  }

  upload.uploading = true;
  try {
    const info = await uploadFiles(file, token.value);
    if (current !== currentUpload()) return;
    upload.info = info;
  } catch (error) {
    if (current !== currentUpload()) return;
    const detail = error instanceof ApiError ? error.detail : String(error);
    upload.error = t('files.failed', { detail });
  } finally {
    if (current === currentUpload()) upload.uploading = false;
  }
}

function remove(): void {
  clearUpload();
}
</script>

<template>
  <section class="card" :class="{ disabled: !filesAvailable }">
    <h2>{{ t('files.section') }}</h2>
    <p class="hint">{{ t('files.hint', { max: maxMb }) }}</p>

    <p v-if="!serverEnabled" class="muted">{{ t('files.disabledServer') }}</p>
    <p v-else-if="!filesAvailable" class="muted">{{ t('files.disabledToken') }}</p>

    <div class="upload">
      <input
        ref="input"
        class="visually-hidden"
        type="file"
        accept=".tar.gz,.tgz,.zip,application/gzip,application/zip"
        tabindex="-1"
        :disabled="!filesAvailable"
        @change="onChange"
      />
      <button
        type="button"
        class="btn"
        :disabled="!filesAvailable || upload.uploading"
        @click="input?.click()"
      >
        {{ upload.uploading ? t('files.uploading') : t('files.choose') }}
      </button>

      <span v-if="upload.info" class="upload-info">
        {{
          t('files.uploaded', {
            name: upload.name,
            size: formatSize(upload.info.size),
            entries: upload.info.entries,
          })
        }}
        <button type="button" class="link" @click="remove">{{ t('files.remove') }}</button>
      </span>
      <span v-else-if="upload.error" class="field-error" role="alert">{{ upload.error }}</span>
    </div>
  </section>
</template>
