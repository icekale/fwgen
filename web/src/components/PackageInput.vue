<script setup lang="ts">
// 「自定义软件包」文本框：输入时按光标所在的词给出候选包名。
import { computed, nextTick, ref } from 'vue';
import { applyCompletion, suggestPackages, tokenAt, type TokenAt } from '../complete';
import { t } from '../i18n';
import { form, packageNames, parsedCustom, pkgIndex } from '../state';

const MAX_SUGGESTIONS = 8;
/** 至少输入这么多个字符才给候选，免得一个字母就弹出一大片。 */
const MIN_QUERY = 2;

const area = ref<HTMLTextAreaElement | null>(null);
const open = ref(false);
const active = ref(0);
const token = ref<TokenAt | null>(null);

const suggestions = computed(() => {
  const current = token.value;
  if (!open.value || !current || current.word.length < MIN_QUERY) return [];
  return suggestPackages(packageNames.value, current.word, MAX_SUGGESTIONS);
});
const visible = computed(() => suggestions.value.length > 0);

function onInput(): void {
  const el = area.value;
  if (!el) return;
  token.value = tokenAt(el.value, el.selectionStart ?? el.value.length);
  active.value = 0;
  open.value = true;
}

function close(): void {
  open.value = false;
}

async function choose(name: string): Promise<void> {
  const el = area.value;
  const current = token.value;
  if (!el || !current) return;
  const result = applyCompletion(form.customPackages, current, name);
  form.customPackages = result.text;
  open.value = false;
  await nextTick();
  el.focus();
  el.setSelectionRange(result.caret, result.caret);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing) return;
  if (!visible.value) return;
  const count = suggestions.value.length;
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault();
      active.value = (active.value + 1) % count;
      break;
    case 'ArrowUp':
      event.preventDefault();
      active.value = (active.value - 1 + count) % count;
      break;
    case 'Enter':
    case 'Tab':
      event.preventDefault();
      void choose(suggestions.value[active.value]);
      break;
    case 'Escape':
      event.preventDefault();
      close();
      break;
    case 'ArrowLeft':
    case 'ArrowRight':
    case 'Home':
    case 'End':
      // 光标挪走之后候选就对不上了。
      close();
      break;
  }
}

function optionId(index: number): string {
  return `pkg-suggestion-${index}`;
}
</script>

<template>
  <div class="combo">
    <textarea
      id="custom-packages"
      ref="area"
      v-model="form.customPackages"
      rows="3"
      role="combobox"
      aria-autocomplete="list"
      aria-haspopup="listbox"
      aria-controls="pkg-suggestions"
      :aria-expanded="visible"
      :aria-activedescendant="visible ? optionId(active) : undefined"
      spellcheck="false"
      autocapitalize="off"
      autocomplete="off"
      :placeholder="t('pkg.customPlaceholder')"
      :aria-invalid="parsedCustom.invalid.length > 0"
      @input="onInput"
      @keydown="onKeydown"
      @click="close"
      @blur="close"
    ></textarea>
    <ul
      v-show="visible"
      id="pkg-suggestions"
      class="combo-list suggest"
      role="listbox"
      :aria-label="t('pkg.suggestions')"
    >
      <li
        v-for="(name, index) in suggestions"
        :id="optionId(index)"
        :key="name"
        role="option"
        :aria-selected="index === active"
        @mousedown.prevent="choose(name)"
        @mousemove="active = index"
      >
        <span class="suggest-name">{{ name }}</span>
        <span v-if="pkgIndex?.[name]" class="combo-meta">{{ pkgIndex[name] }}</span>
      </li>
    </ul>
  </div>
</template>
