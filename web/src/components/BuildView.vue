<script setup lang="ts">
import { computed } from 'vue';
import { build, leaveBuild, retryBuild } from '../build';
import { t } from '../i18n';
import BuildProgress from './BuildProgress.vue';
import BuildResult from './BuildResult.vue';

const failure = computed(() => build.response);
/** 失败时优先显示服务器返回的完整日志；没有的话退回已经收到的实时日志。 */
const fallbackLog = computed(() =>
  !failure.value?.stdout && !failure.value?.stderr ? build.log : '',
);
</script>

<template>
  <BuildProgress v-if="build.phase === 'running'" />

  <BuildResult v-else-if="build.phase === 'done'" />

  <template v-else-if="build.phase === 'failed'">
    <section class="card">
      <div class="result-head">
        <h2 class="danger-text">{{ t('result.failedTitle') }}</h2>
        <button type="button" class="btn" @click="leaveBuild">{{ t('progress.back') }}</button>
        <button v-if="build.lastRequest" type="button" class="btn primary" @click="retryBuild">
          {{ t('progress.retryBuild') }}
        </button>
      </div>
      <p v-if="failure?.detail" class="alert danger" role="alert">{{ failure.detail }}</p>
      <p v-if="failure?.log_url">
        <a :href="failure.log_url" target="_blank" rel="noopener noreferrer">{{ t('github.viewRun') }}</a>
      </p>
    </section>

    <section v-if="failure?.stderr || failure?.stdout || fallbackLog" class="card">
      <h2>{{ t('result.logs') }}</h2>
      <details v-if="failure?.stderr" class="fold" open>
        <summary>
          <h3>{{ t('result.stderr') }}</h3>
        </summary>
        <pre class="code log" tabindex="0">{{ failure.stderr }}</pre>
      </details>
      <details v-if="failure?.stdout" class="fold">
        <summary>
          <h3>{{ t('result.stdout') }}</h3>
        </summary>
        <pre class="code log" tabindex="0">{{ failure.stdout }}</pre>
      </details>
      <pre v-if="fallbackLog" class="code log" tabindex="0">{{ fallbackLog }}</pre>
    </section>
  </template>

  <section v-else-if="build.phase === 'notfound'" class="card">
    <p class="alert warn" role="alert">{{ t('progress.notFound') }}</p>
    <button type="button" class="btn primary" @click="leaveBuild">{{ t('progress.back') }}</button>
  </section>
</template>
