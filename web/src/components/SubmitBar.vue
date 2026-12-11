<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { build, submitBuild } from '../build';
import { t } from '../i18n';
import { blockers, buildRequest, canSubmit, requestPackages, resetForm } from '../state';

const emit = defineEmits<{ token: [] }>();

const counts = computed(() => {
  const remove = requestPackages.value.filter((name) => name.startsWith('-')).length;
  return { add: requestPackages.value.length - remove, remove };
});

const submitting = computed(() => build.phase === 'submitting');

// 小屏幕上问题列表默认收起，只占一行；点开才展开。
const blockersOpen = ref(true);
onMounted(() => {
  blockersOpen.value = !window.matchMedia?.('(max-width: 480px)').matches;
});

function onToggle(event: Event): void {
  blockersOpen.value = (event.target as HTMLDetailsElement).open;
}

const errorText = computed(() => {
  const error = build.submitError;
  if (!error) return '';
  if (error.captcha) return t('build.errorCaptcha');
  switch (error.status) {
    case 0:
      return t('build.errorNetwork', { detail: error.detail });
    case 400:
    case 422:
      return error.detail;
    case 401:
      return t('build.error401');
    case 403:
      return t('build.error403', { detail: error.detail });
    case 429:
      return error.retryAfter
        ? t('build.error429', { seconds: Math.ceil(error.retryAfter) })
        : t('build.error429NoTime');
    case 529:
      return t('build.error529');
    default:
      return t('build.errorHttp', { status: error.status, detail: error.detail });
  }
});

async function submit(): Promise<void> {
  if (!canSubmit.value || !buildRequest.value || submitting.value) return;
  await submitBuild(buildRequest.value);
}

function reset(): void {
  if (window.confirm(t('build.resetConfirm'))) resetForm();
}
</script>

<template>
  <section class="card submit">
    <div v-if="blockers.length" role="status">
      <details class="blockers" :open="blockersOpen" @toggle="onToggle">
        <summary>
          {{ t('err.fix') }}
          <span class="badge warn">{{ t('err.fixCount', { count: blockers.length }) }}</span>
        </summary>
        <ul>
          <li v-for="(blocker, index) in blockers" :key="index">{{ t(blocker.key, blocker.params) }}</li>
        </ul>
      </details>
    </div>

    <p v-if="errorText" class="alert danger" role="alert">
      {{ errorText }}
      <button
        v-if="build.submitError?.status === 401"
        type="button"
        class="link"
        @click="emit('token')"
      >
        {{ t('token.button') }}
      </button>
    </p>

    <div class="submit-row">
      <div class="submit-info">
        <strong>{{ t('build.summary', counts) }}</strong>
        <small>{{ t('build.remember') }}</small>
      </div>
      <button type="button" class="btn ghost" :disabled="submitting" @click="reset">
        {{ t('build.reset') }}
      </button>
      <button type="button" class="btn primary large" :disabled="!canSubmit || submitting" @click="submit">
        {{ submitting ? t('build.submitting') : t('build.submit') }}
      </button>
    </div>
  </section>
</template>
