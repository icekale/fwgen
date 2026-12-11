<script setup lang="ts">
import { ref } from 'vue';
import { t } from '../i18n';

defineProps<{ id: string; placeholder?: string }>();
const model = defineModel<string>({ required: true });
const visible = ref(false);
</script>

<template>
  <div class="secret">
    <input
      :id="id"
      v-model="model"
      :type="visible ? 'text' : 'password'"
      :placeholder="placeholder"
      autocomplete="new-password"
      spellcheck="false"
      autocapitalize="off"
    />
    <button type="button" class="btn ghost small" :aria-pressed="visible" @click="visible = !visible">
      {{ visible ? t('common.hide') : t('common.show') }}
    </button>
  </div>
</template>
