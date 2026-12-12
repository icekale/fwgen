<script setup lang="ts">
import { computed } from 'vue';
import { scriptLength } from '../defaults';
import { t } from '../i18n';
import { fieldErrors, form, fullScript, generatedScript, limits, pendingScript } from '../state';

const length = computed(() => scriptLength(fullScript.value));
</script>

<template>
  <section class="card">
    <details class="fold" open>
      <summary>
        <h2>{{ t('script.section') }}</h2>
        <span class="badge" :class="{ danger: !!fieldErrors.defaults }">
          {{ t('script.length', { length, max: limits.maxDefaultsLength }) }}
        </span>
      </summary>

      <p class="hint">{{ t('script.hint') }}</p>
      <pre v-if="generatedScript" class="code" tabindex="0">{{ generatedScript }}</pre>
      <p v-else class="muted">{{ t('script.empty') }}</p>

      <label class="block-label" for="custom-script">{{ t('script.custom') }}</label>
      <p class="hint">{{ t('script.customHint') }}</p>
      <textarea
        id="custom-script"
        v-model="form.customScript"
        :disabled="!!pendingScript"
        class="mono"
        rows="5"
        spellcheck="false"
        autocapitalize="off"
        :placeholder="t('script.customPlaceholder')"
      ></textarea>
    </details>
    <p v-if="fieldErrors.defaults" class="field-error" role="alert">
      {{ t(fieldErrors.defaults.key, fieldErrors.defaults.params) }}
    </p>
  </section>
</template>
