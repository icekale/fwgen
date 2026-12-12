<script setup lang="ts">
import { computed } from 'vue';
import { themeName } from '../catalog';
import { locale, t, type MessageKey } from '../i18n';
import { pkgGroup, pkgQuery } from '../nav';
import { buildGroups, pickedEntries, searchEntries, type PkgEntry, type PkgGroupId } from '../pkgview';
import PackageInput from './PackageInput.vue';
import SizeEstimate from './SizeEstimate.vue';
import { formatMb } from '../sizes';
import { PRESETS } from '../presets';
import {
  activeThemes,
  availableCatalog,
  availableProxies,
  availableThemes,
  defaultPackages,
  applyPreset,
  featuredPackages,
  form,
  packageCost,
  parsedCustom,
  pkgIndex,
  unknownCustom,
} from '../state';

const GROUP_LABELS: Partial<Record<PkgGroupId, MessageKey>> = {
  proxy: 'pkg.proxy',
  extra: 'pkg.extra',
  themes: 'pkg.themes',
};

function groupLabel(id: PkgGroupId): string {
  return t(GROUP_LABELS[id] ?? (`cat.${id}` as MessageKey));
}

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

const groups = computed(() =>
  buildGroups({
    catalog: availableCatalog.value,
    proxies: availableProxies.value,
    featured: featuredPackages.value,
    themes: availableThemes.value,
    zh: locale.value === 'zh',
  }),
);

/** 当前显示的分类；记住的分类在这个机型上没有时用第一个。 */
const group = computed(() => groups.value.find((item) => item.id === pkgGroup.value) ?? groups.value[0]);
const searching = computed(() => pkgQuery.value.trim() !== '');
const visible = computed<PkgEntry[]>(() =>
  searching.value ? searchEntries(groups.value, pkgQuery.value) : (group.value?.entries ?? []),
);
const picked = computed(() => pickedEntries(groups.value, selected.value, themes.value));

/** 显示中的插件各要多装多少；只为看得见的那些算。 */
const costs = computed(() => new Map(visible.value.map((entry) => [entry.name, packageCost(entry.name)])));
/** 10 MB 以上的插件标出来：小闪存的机型很可能放不下。 */
const HEAVY_BYTES = 10 * 1024 * 1024;

function isOn(entry: PkgEntry): boolean {
  return entry.group === 'themes' ? themes.value.has(entry.name) : selected.value.has(entry.name);
}

function flip(entry: PkgEntry): void {
  toggle(entry.group === 'themes' ? form.themes : form.selected, entry.name);
}

function countIn(entries: PkgEntry[]): number {
  return entries.filter(isOn).length;
}

function showGroup(id: PkgGroupId): void {
  pkgGroup.value = id;
  pkgQuery.value = '';
}

function clearPicked(): void {
  for (const entry of picked.value) flip(entry);
}

const packageCount = computed(() => (pkgIndex.value ? Object.keys(pkgIndex.value).length : 0));

function restoreDefaults(): void {
  form.removedDefaults = [];
}
</script>

<template>
  <section class="card">
    <h2>{{ t('pkg.section') }}</h2>
    <SizeEstimate />

    <div class="block presets">
      <div class="block-head">
        <h3>{{ t('preset.title') }}</h3>
      </div>
      <p class="hint">{{ t('preset.hint') }}</p>
      <div class="preset-list">
        <button v-for="preset in PRESETS" :key="preset.id" type="button" class="btn small" @click="applyPreset(preset)">
          {{ t(`preset.${preset.id}` as MessageKey) }}
        </button>
      </div>
    </div>

    <div class="block">
      <div class="block-head">
        <h3>{{ t('pkg.common') }}</h3>
        <input
          v-model="pkgQuery"
          class="pkg-search"
          type="search"
          spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          :placeholder="t('pkg.search')"
          :aria-label="t('pkg.search')"
        />
      </div>

      <div class="pills" role="group" :aria-label="t('pkg.groups')">
        <button
          v-for="item in groups"
          :key="item.id"
          type="button"
          class="pill"
          :class="{ on: !searching && item.id === group?.id }"
          :aria-pressed="!searching && item.id === group?.id"
          @click="showGroup(item.id)"
        >
          {{ groupLabel(item.id) }}
          <span v-if="countIn(item.entries)" class="pill-count">{{ countIn(item.entries) }}</span>
        </button>
      </div>

      <p v-if="searching" class="hint" role="status">{{ t('pkg.found', { count: visible.length }) }}</p>
      <p v-else-if="group?.id === 'extra'" class="hint">{{ t('pkg.extraHint') }}</p>
      <p v-else class="hint">{{ t('pkg.commonHint') }}</p>

      <div v-if="visible.length" class="catalog">
        <button
          v-for="entry in visible"
          :key="entry.name"
          type="button"
          class="tile"
          :class="{ on: isOn(entry) }"
          :aria-pressed="isOn(entry)"
          @click="flip(entry)"
        >
          <span class="tile-title">{{ entry.title }}</span>
          <span class="tile-name">{{ entry.name }}</span>
          <span
            v-if="costs.get(entry.name) !== undefined"
            class="tile-size"
            :class="{ heavy: (costs.get(entry.name) ?? 0) >= HEAVY_BYTES }"
            :title="t('size.tileTitle')"
          >
            +{{ formatMb(costs.get(entry.name) ?? 0) }}
          </span>
        </button>
      </div>
      <p v-else-if="searching" class="muted">{{ t('pkg.noMatch') }}</p>
    </div>

    <div v-if="picked.length" class="block">
      <div class="block-head">
        <h3>{{ t('pkg.picked') }}</h3>
        <span class="badge">{{ t('pkg.selectedCount', { count: picked.length }) }}</span>
        <button type="button" class="link" @click="clearPicked">{{ t('pkg.clear') }}</button>
      </div>
      <div class="chips">
        <button
          v-for="entry in picked"
          :key="entry.name"
          type="button"
          class="chip picked"
          :title="entry.name"
          :aria-label="t('pkg.remove', { name: entry.title })"
          @click="flip(entry)"
        >
          {{ entry.title }}
          <span aria-hidden="true">×</span>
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
      <label class="check">
        <input v-model="form.addZhI18n" type="checkbox" />
        <span>{{ t('pkg.zhI18n') }}</span>
      </label>
    </div>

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
  </section>
</template>
