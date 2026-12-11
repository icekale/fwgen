<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { build } from '../build';
import { t, type MessageKey } from '../i18n';
import { notifyActive, notifyPermission, refreshPermission, setNotify } from '../notify';
import { parseServerTime } from '../time';

const STAGES: { key: MessageKey; statuses: string[] }[] = [
  { key: 'progress.queued', statuses: ['queued'] },
  { key: 'progress.prepare', statuses: ['init', 'download_imagebuilder', 'container_setup'] },
  { key: 'progress.validate', statuses: ['validate_revision', 'validate_manifest'] },
  { key: 'progress.building', statuses: ['building_image', 'signing_images'] },
  { key: 'progress.done', statuses: ['done'] },
];

/** 当前所处阶段的下标；还没有响应或状态未知时按「排队 / 准备」处理。 */
const stage = computed(() => {
  const status = build.response?.imagebuilder_status;
  if (!status) return build.response?.detail === 'queued' || !build.response ? 0 : 1;
  const index = STAGES.findIndex((s) => s.statuses.includes(status));
  return index >= 0 ? index : 1;
});

/** 排在第几位（从 1 数起）。官方 ASU 给的是从 0 数起的位置，0 也可能表示不知道。 */
const queuePosition = computed(() => {
  const position = build.response?.queue_position ?? 0;
  return build.kind === 'asu' && position > 0 ? position + 1 : position;
});

const now = ref(Date.now());
let clock: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  clock = setInterval(() => (now.value = Date.now()), 1000);
  // 权限可能在别处（浏览器设置）被改过。
  refreshPermission();
});

const notifyBlocked = computed(
  () => notifyPermission.value === 'unsupported' || notifyPermission.value === 'denied',
);

function onNotifyChange(event: Event): void {
  const box = event.target as HTMLInputElement;
  void setNotify(box.checked).then(() => {
    // 用户在浏览器的询问框里拒绝时，把勾去掉。
    box.checked = notifyActive.value;
  });
}
onBeforeUnmount(() => {
  if (clock !== undefined) clearInterval(clock);
});

const elapsed = computed(() => {
  // 优先用服务器的入队时间，这样刷新页面后计时不会归零。
  const enqueued = parseServerTime(build.response?.enqueued_at);
  const start = Number.isFinite(enqueued) && enqueued <= now.value ? enqueued : build.startedAt;
  const seconds = Math.max(0, Math.floor((now.value - start) / 1000));
  const m = Math.floor(seconds / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return `${m}:${s}`;
});

// 日志自动滚到底部；用户往上翻之后不再强行拉回，翻回底部后恢复跟随。
const logPane = ref<HTMLPreElement | null>(null);
let stick = true;

function onScroll(): void {
  const el = logPane.value;
  if (!el) return;
  stick = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
}

watch(
  () => build.log,
  async () => {
    if (!stick) return;
    await nextTick();
    const el = logPane.value;
    if (el) el.scrollTop = el.scrollHeight;
  },
  { flush: 'post' },
);
</script>

<template>
  <section class="card">
    <div class="progress-head">
      <span class="spinner" aria-hidden="true"></span>
      <h2>{{ t('progress.title') }}</h2>
      <span class="badge">{{ t('progress.elapsed', { time: elapsed }) }}</span>
    </div>

    <ol class="stages" aria-live="polite">
      <li
        v-for="(item, index) in STAGES"
        :key="item.key"
        :class="{ past: index < stage, current: index === stage }"
        :aria-current="index === stage ? 'step' : undefined"
      >
        <span class="stage-label">{{ t(item.key) }}</span>
        <span v-if="index === 0 && stage === 0 && queuePosition > 0" class="stage-note">
          {{ t('progress.queuePos', { n: queuePosition }) }}
        </span>
      </li>
    </ol>

    <p v-if="build.netError" class="alert warn" role="status">{{ t('progress.netRetry') }}</p>
    <p class="hint">
      {{ t('progress.keepOpen') }}
      <template v-if="build.kind === 'self'">{{ t('progress.firstBuild') }}</template>
    </p>

    <label class="check" :class="{ blocked: notifyBlocked }">
      <input type="checkbox" :checked="notifyActive" :disabled="notifyBlocked" @change="onNotifyChange" />
      <span>
        {{ t('notify.toggle') }}
        <small v-if="notifyPermission === 'denied'">{{ t('notify.denied') }}</small>
        <small v-else-if="notifyPermission === 'unsupported'">{{ t('notify.unsupported') }}</small>
        <small v-else>{{ t('notify.hint') }}</small>
      </span>
    </label>

    <template v-if="build.kind === 'self'">
      <h3>{{ t('progress.log') }}</h3>
      <pre ref="logPane" class="code log" tabindex="0" @scroll="onScroll">{{
        build.log || t('progress.logEmpty')
      }}</pre>
    </template>
    <p v-else-if="build.kind === 'github'" class="muted">
      {{ t('github.noLiveLog') }}
      <a
        v-if="build.response?.log_url"
        :href="build.response.log_url"
        target="_blank"
        rel="noopener noreferrer"
      >
        {{ t('github.viewRun') }}
      </a>
    </p>
    <p v-else class="muted">{{ t('progress.noLiveLog') }}</p>
  </section>
</template>
