<script setup lang="ts">
// 估算的固件体积。数据不全时什么也不显示。
import { computed } from 'vue';
import { t } from '../i18n';
import { formatMb } from '../sizes';
import { firmwareEstimate } from '../state';

defineProps<{ compact?: boolean }>();

/** 不到 100 KB 的差别算「差不多」。 */
const delta = computed(() => {
  const estimate = firmwareEstimate.value;
  if (!estimate) return '';
  const d = estimate.deltaBytes;
  if (Math.abs(d) < 100 * 1024) return t('size.same');
  return t(d > 0 ? 'size.more' : 'size.less', { size: formatMb(d) });
});
</script>

<template>
  <p v-if="firmwareEstimate" class="size-estimate" :class="{ compact }" role="status">
    <strong v-if="firmwareEstimate.estimatedBytes !== undefined">
      {{ t('size.estimate', { size: formatMb(firmwareEstimate.estimatedBytes) }) }}
    </strong>
    <span v-if="firmwareEstimate.missing" class="field-warn">{{ t('size.incomplete', { count: firmwareEstimate.missing }) }}</span>
    <span v-else-if="firmwareEstimate.officialBytes !== undefined">
      {{ t('size.official', { size: formatMb(firmwareEstimate.officialBytes), delta }) }}
    </span>
    <span v-else>{{ t('size.deltaOnly', { delta }) }}</span>
    <small v-if="!compact">{{ t('size.hint') }}</small>
  </p>
</template>
