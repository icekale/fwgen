<script setup lang="ts">
import { computed } from 'vue';
import { CATEGORY_ORDER, themeName, type CatalogCategory, type CatalogItem } from '../catalog';
import { locale, t, type MessageKey } from '../i18n';
import PackageInput from './PackageInput.vue';
import {
  activeThemes,
  availableCatalog,
  availableProxies,
  availableThemes,
  defaultPackages,
  featuredPackages,
  form,
  parsedCustom,
  pkgIndex,
  unknownCustom,
} from '../state';

function toggle(list: string[], name: string): void {
  const index = list.indexOf(name);
  if (index >= 0) list.splice(index, 1);
  else list.push(name);
}

const removed = computed(() => new Set(form.removedDefaults));
const selected = computed(() => new Set(form.selected));
const themes = computed(() => new Set(form.themes));

const removedCount = computed(
  () => defaultPackages.value.filter((name) => removed.value.has(name)).length,
);

const groups = computed(() => {
  const byCategory = new Map<CatalogCategory, CatalogItem[]>();
  for (const entry of availableCatalog.value) {
    const items = byCategory.get(entry.category) ?? [];
    items.push(entry);
    byCategory.set(entry.category, items);
  }
  return CATEGORY_ORDER.filter((category) => byCategory.has(category)).map((category) => ({
    category,
    label: `cat.${category}` as MessageKey,
    items: byCategory.get(category) ?? [],
  }));
});

const selectedCount = computed(
  () =>
    availableCatalog.value.filter((entry) => selected.value.has(entry.name)).length +
    availableProxies.value.filter((entry) => selected.value.has(entry.name)).length,
);

const packageCount = computed(() => (pkgIndex.value ? Object.keys(pkgIndex.value).length : 0));

function describe(entry: CatalogItem): string {
  return locale.value === 'zh' ? entry.zh : entry.en;
}

function restoreDefaults(): void {
  form.removedDefaults = [];
}
</script>

<template>
  <section class="card">
    <h2>{{ t('pkg.section') }}</h2>

    <!-- Collapsed by default: most people never touch the preinstalled packages. -->
    <details class="block fold">
      <summary>
        <h3>{{ t('pkg.defaults') }}</h3>
        <span class="badge">{{ t('pkg.defaultsCount', { count: defaultPackages.length }) }}</span>
        <span v-if="removedCount" class="badge warn">
          {{ t('pkg.removedCount', { count: removedCount }) }}
        </span>
      </summary>
      <div class="block-head">
        <p class="hint">{{ t('pkg.defaultsHint') }}</p>
        <button v-if="removedCount" type="button" class="link" @click="restoreDefaults">
          {{ t('pkg.restore') }}
        </button>
      </div>
      <div class="chips">
        <button
          v-for="name in defaultPackages"
          :key="name"
          type="button"
          class="chip removable"
          :class="{ removed: removed.has(name) }"
          :aria-pressed="removed.has(name)"
          @click="toggle(form.removedDefaults, name)"
        >
          {{ name }}
        </button>
      </div>
    </details>

    <div class="block">
      <div class="block-head">
        <h3>{{ t('pkg.common') }}</h3>
        <span v-if="selectedCount" class="badge">{{ t('pkg.selectedCount', { count: selectedCount }) }}</span>
      </div>
      <p class="hint">{{ t('pkg.commonHint') }}</p>
      <div v-for="group in groups" :key="group.category" class="catalog-group">
        <h4>{{ t(group.label) }}</h4>
        <div class="catalog">
          <button
            v-for="entry in group.items"
            :key="entry.name"
            type="button"
            class="tile"
            :class="{ on: selected.has(entry.name) }"
            :aria-pressed="selected.has(entry.name)"
            @click="toggle(form.selected, entry.name)"
          >
            <span class="tile-title">{{ describe(entry) }}</span>
            <span class="tile-name">{{ entry.name }}</span>
          </button>
        </div>
      </div>
      <label class="check">
        <input v-model="form.addZhI18n" type="checkbox" />
        <span>{{ t('pkg.zhI18n') }}</span>
      </label>
    </div>

    <div v-if="availableProxies.length" class="block">
      <h3>{{ t('pkg.proxy') }}</h3>
      <div class="chips">
        <button
          v-for="entry in availableProxies"
          :key="entry.name"
          type="button"
          class="chip toggle"
          :class="{ on: selected.has(entry.name) }"
          :aria-pressed="selected.has(entry.name)"
          :title="entry.name"
          @click="toggle(form.selected, entry.name)"
        >
          {{ entry.label }}
        </button>
      </div>
    </div>

    <div v-if="featuredPackages.length" class="block">
      <h3>{{ t('pkg.extra') }}</h3>
      <p class="hint">{{ t('pkg.extraHint') }}</p>
      <div class="catalog">
        <button
          v-for="entry in featuredPackages"
          :key="entry.name"
          type="button"
          class="tile"
          :class="{ on: selected.has(entry.name) }"
          :aria-pressed="selected.has(entry.name)"
          @click="toggle(form.selected, entry.name)"
        >
          <span class="tile-title">{{ locale === 'zh' ? entry.title.zh : entry.title.en }}</span>
          <span class="tile-name">{{ entry.name }}</span>
        </button>
      </div>
    </div>

    <div v-if="availableThemes.length" class="block">
      <h3>{{ t('pkg.themes') }}</h3>
      <div class="chips">
        <button
          v-for="name in availableThemes"
          :key="name"
          type="button"
          class="chip toggle"
          :class="{ on: themes.has(name) }"
          :aria-pressed="themes.has(name)"
          :title="name"
          @click="toggle(form.themes, name)"
        >
          {{ themeName(name) }}
        </button>
      </div>
      <div v-if="activeThemes.length" class="inline-field">
        <label for="default-theme">{{ t('pkg.defaultTheme') }}</label>
        <select id="default-theme" v-model="form.defaultTheme">
          <option value="">{{ t('pkg.defaultThemeNone') }}</option>
          <option v-for="name in activeThemes" :key="name" :value="name">{{ themeName(name) }}</option>
        </select>
      </div>
    </div>

    <div class="block">
      <label class="block-label" for="custom-packages">{{ t('pkg.custom') }}</label>
      <p class="hint">{{ t('pkg.customHint', { count: packageCount }) }}</p>
      <PackageInput />
      <p v-if="parsedCustom.invalid.length" class="field-error" role="alert">
        {{ t('pkg.invalid', { names: parsedCustom.invalid.join(' ') }) }}
      </p>
      <p v-if="unknownCustom.length" class="field-warn">
        {{ t('pkg.unknown', { names: unknownCustom.join(' ') }) }}
      </p>
    </div>
  </section>
</template>
