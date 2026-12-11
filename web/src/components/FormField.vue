<script setup lang="ts">
import { t } from '../i18n';
import type { FieldError } from '../state';

defineProps<{
  label: string;
  inputId?: string;
  hint?: string;
  error?: FieldError | null;
}>();
</script>

<template>
  <div class="field" :class="{ invalid: !!error }">
    <label class="field-label" :for="inputId">{{ label }}</label>
    <slot />
    <p v-if="error" class="field-error" role="alert">{{ t(error.key, error.params) }}</p>
    <p v-else-if="hint" class="field-hint">{{ hint }}</p>
  </div>
</template>
