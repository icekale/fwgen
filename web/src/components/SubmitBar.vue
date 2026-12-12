<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { build, submitBuild } from '../build';
import { captchaStatus } from '../captcha';
import { t } from '../i18n';
import { goTab, nextTab, tabOfBlocker } from '../nav';
import { explainServer } from '../servermsg';
import { blockers, buildRequest, canSubmit, captchaConfig, form, requestPackages } from '../state';
import CaptchaBox from './CaptchaBox.vue';
import SizeEstimate from './SizeEstimate.vue';

const emit = defineEmits<{ token: [] }>();

const counts = computed(() => {
  const remove = requestPackages.value.filter((name) => name.startsWith('-')).length;
  return { add: requestPackages.value.length - remove, remove };
});

const submitting = computed(() => build.phase === 'submitting');

/** 每个问题连同它所在的分区，点一下就能过去改。 */
const problems = computed(() =>
  blockers.value.map((blocker) => ({ ...blocker, tab: tabOfBlocker(blocker.key) })),
);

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
  // 自建后端的原因是英文的固定句子，换成界面语言。
  const detail = build.kind === 'self' ? explainServer(error.detail) : error.detail;
  switch (error.status) {
    case 0:
      return t('build.errorNetwork', { detail: error.detail });
    case 400:
    case 422:
      return detail;
    case 401:
      return t('build.error401');
    case 403:
      return t('build.error403', { detail });
    case 429:
      return error.retryAfter
        ? t('build.error429', { seconds: Math.ceil(error.retryAfter) })
        : t('build.error429NoTime');
    case 529:
      return t('build.error529');
    default:
      return t('build.errorHttp', { status: error.status, detail });
  }
});

async function submit(): Promise<void> {
  if (!canSubmit.value || !buildRequest.value || submitting.value) return;
  await submitBuild(buildRequest.value);
}
</script>

<template>
  <section class="card submit">
    <CaptchaBox v-if="captchaConfig" />
    <p v-if="form.customScript.trim()" class="alert warn">{{ t('config.activeScript') }}</p>

    <div v-if="problems.length" role="status">
      <details class="blockers" :open="blockersOpen" @toggle="onToggle">
        <summary>
          {{ t('err.fix') }}
          <span class="badge warn">{{ t('err.fixCount', { count: problems.length }) }}</span>
        </summary>
        <ul>
          <li v-for="(problem, index) in problems" :key="index">
            <button v-if="problem.tab" type="button" class="link" @click="goTab(problem.tab)">
              {{ t(problem.key, problem.params) }}
            </button>
            <template v-else>{{ t(problem.key, problem.params) }}</template>
          </li>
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
        <SizeEstimate compact />
        <small>
          {{ t('build.remember') }}
          <template v-if="captchaConfig && captchaStatus === 'solved'">{{ t('captcha.solved') }}</template>
        </small>
      </div>
      <button v-if="nextTab" type="button" class="btn next" :disabled="submitting" @click="goTab(nextTab.id)">
        {{ t('nav.next') }}<span class="next-name">{{ t(nextTab.label) }}</span>
      </button>
      <button type="button" class="btn primary large" :disabled="!canSubmit || submitting" @click="submit">
        {{ submitting ? t('build.submitting') : t('build.submit') }}
      </button>
    </div>
  </section>
</template>
