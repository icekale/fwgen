<script setup lang="ts">
import { computed, watch } from 'vue';
import { build, leaveBuild, recheckBuild, retryBuild } from '../build';
import { t } from '../i18n';
import { explainServer } from '../servermsg';
import { github, githubDialogOpen, overview } from '../state';
import BuildProgress from './BuildProgress.vue';
import BuildResult from './BuildResult.vue';

const failure = computed(() => build.response);
/** 失败的原因。自建后端的原因是英文的固定句子，换成界面语言；别的后端给什么显示什么。 */
const reason = computed(() => {
  const detail = failure.value?.detail ?? '';
  return build.kind === 'self' ? explainServer(detail) : detail;
});
/** 失败时优先显示服务器返回的完整日志；没有的话退回已经收到的实时日志。 */
const fallbackLog = computed(() =>
  !failure.value?.stdout && !failure.value?.stderr ? build.log : '',
);

const repoName = computed(() => (build.repo ? `${build.repo.owner}/${build.repo.repo}` : ''));
// 令牌一换好就接着看。
watch(github, (now) => {
  if (now) recheckBuild();
});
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
      <p v-if="reason" class="alert danger" role="alert">{{ reason }}</p>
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

  <section v-else-if="build.phase === 'unauthorized' && build.kind === 'self'" class="card">
    <p class="alert warn" role="alert">{{ t('build.private') }}</p>
    <button type="button" class="btn" @click="recheckBuild">{{ t('progress.tryAgain') }}</button>
    <button type="button" class="btn" @click="leaveBuild">{{ t('progress.back') }}</button>
  </section>
  <section v-else-if="build.phase === 'unauthorized'" class="card">
    <p class="alert warn" role="alert">
      {{ t(github ? 'progress.githubDenied' : 'progress.githubNeeded') }}
      <template v-if="repoName">{{ t('progress.githubRepo', { repo: repoName }) }}</template>
    </p>
    <div class="result-head">
      <button v-if="overview?.github?.enabled" type="button" class="btn primary" @click="githubDialogOpen = true">
        {{ t(github ? 'progress.githubReconnect' : 'github.connect') }}
      </button>
      <button v-if="github" type="button" class="btn" @click="recheckBuild">{{ t('progress.tryAgain') }}</button>
      <button type="button" class="btn" @click="leaveBuild">{{ t('progress.back') }}</button>
    </div>
  </section>

  <section v-else-if="build.phase === 'notfound'" class="card">
    <p class="alert warn" role="alert">{{ t('progress.notFound') }}</p>
    <button type="button" class="btn primary" @click="leaveBuild">{{ t('progress.back') }}</button>
  </section>
</template>
