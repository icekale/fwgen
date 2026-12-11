<script setup lang="ts">
// 人机验证控件（Cloudflare Turnstile）。只在需要验证时挂载，放在提交栏里；
// 验证通过后收起，令牌过期要重新验证时再展开。
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { captchaStatus, mountCaptcha, unmountCaptcha } from '../captcha';
import { locale, t } from '../i18n';
import { captchaConfig } from '../state';

const box = ref<HTMLElement | null>(null);

function mount(): void {
  const config = captchaConfig.value;
  if (!box.value || !config) return;
  void mountCaptcha(box.value, config.site_key, locale.value === 'zh' ? 'zh-cn' : 'en');
}

onMounted(mount);
// 站点密钥或界面语言变了就重新渲染控件。
watch(() => [captchaConfig.value?.site_key, locale.value], mount);
onBeforeUnmount(unmountCaptcha);
</script>

<template>
  <div class="captcha" :class="{ solved: captchaStatus === 'solved' }">
    <p class="hint">
      <strong>{{ t('captcha.section') }}</strong>
      {{ t('captcha.hint') }}
    </p>
    <div ref="box" class="captcha-box"></div>
    <p v-if="captchaStatus === 'loading'" class="muted" role="status">{{ t('captcha.loading') }}</p>
    <p v-else-if="captchaStatus === 'error'" class="field-error" role="alert">
      {{ t('captcha.failed') }}
      <button type="button" class="link" @click="mount">{{ t('captcha.retry') }}</button>
    </p>
    <p v-else-if="captchaStatus === 'expired'" class="field-warn" role="status">{{ t('captcha.expired') }}</p>
  </div>
</template>
