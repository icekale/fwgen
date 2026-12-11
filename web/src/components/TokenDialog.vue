<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { t } from '../i18n';
import { loadOverview, overview, overviewLoading, setToken, token } from '../state';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const dialog = ref<HTMLDialogElement | null>(null);
const draft = ref('');
const checking = ref(false);

watch(
  () => props.open,
  (open) => {
    const el = dialog.value;
    if (!el) return;
    if (open && !el.open) {
      draft.value = token.value;
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  },
  { flush: 'post' },
);

const status = computed(() => {
  if (checking.value || overviewLoading.value) return { text: t('token.checking'), kind: '' };
  if (!token.value) return { text: t('token.none'), kind: '' };
  return overview.value?.server.trusted
    ? { text: t('token.valid'), kind: 'ok' }
    : { text: t('token.invalid'), kind: 'bad' };
});

async function apply(value: string): Promise<void> {
  setToken(value);
  draft.value = token.value;
  checking.value = true;
  try {
    await loadOverview();
  } finally {
    checking.value = false;
  }
}
</script>

<template>
  <dialog ref="dialog" class="dialog" aria-labelledby="token-title" @close="emit('close')">
    <form method="dialog" @submit.prevent="apply(draft)">
      <h2 id="token-title">{{ t('token.title') }}</h2>
      <p class="hint">{{ t('token.desc') }}</p>
      <input
        v-model="draft"
        type="password"
        :placeholder="t('token.placeholder')"
        :aria-label="t('token.title')"
        autocomplete="off"
        spellcheck="false"
      />
      <p class="token-status" :class="status.kind" role="status">{{ status.text }}</p>
      <div class="dialog-actions">
        <button type="button" class="btn ghost" @click="emit('close')">{{ t('token.close') }}</button>
        <button type="button" class="btn" :disabled="!token" @click="apply('')">{{ t('token.clear') }}</button>
        <button type="submit" class="btn primary">{{ t('token.save') }}</button>
      </div>
    </form>
  </dialog>
</template>
