<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { t } from '../i18n';
import { deviceKey, searchDevices, type DeviceEntry } from '../search';
import {
  deviceError,
  deviceGone,
  deviceLoading,
  devices,
  devicesError,
  devicesLoading,
  form,
  loadDeviceInfo,
  loadDevices,
  overview,
  profiles,
  selectDevice,
} from '../state';
import { isSnapshotVersion } from '../versions';

const query = ref('');
const open = ref(false);
const active = ref(0);
const input = ref<HTMLInputElement | null>(null);
const list = ref<HTMLUListElement | null>(null);

const results = computed(() => searchDevices(devices.value, query.value, 30));

watch(results, () => {
  active.value = 0;
});

watch(active, async () => {
  await nextTick();
  list.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
});

function choose(entry: DeviceEntry): void {
  selectDevice(entry);
  query.value = '';
  open.value = false;
}

async function change(): Promise<void> {
  selectDevice(null);
  await nextTick();
  input.value?.focus();
}

function onKeydown(event: KeyboardEvent): void {
  const count = results.value.length;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    open.value = true;
    if (count) active.value = (active.value + 1) % count;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (count) active.value = (active.value - 1 + count) % count;
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const entry = results.value[active.value];
    if (open.value && entry) choose(entry);
  } else if (event.key === 'Escape') {
    open.value = false;
  }
}

function optionId(index: number): string {
  return `device-option-${index}`;
}

const versionLabel = computed(() => {
  const p = profiles.value;
  if (!p) return form.version;
  return p.version_code ? `${p.version_number} (${p.version_code})` : p.version_number;
});
</script>

<template>
  <section class="card">
    <h2>{{ t('device.section') }}</h2>

    <div class="grid device-grid">
      <div class="field">
        <label class="field-label" for="version">{{ t('device.version') }}</label>
        <select id="version" v-model="form.version">
          <option v-for="version in overview?.versions ?? []" :key="version" :value="version">
            {{ version }}
          </option>
        </select>
        <p v-if="isSnapshotVersion(form.version)" class="field-warn">{{ t('device.snapshotHint') }}</p>
      </div>

      <div v-if="!form.device" class="field">
        <label class="field-label" for="device-search">{{ t('device.search') }}</label>
        <div class="combo">
          <input
            id="device-search"
            ref="input"
            v-model="query"
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-controls="device-list"
            :aria-expanded="open && query.trim() !== ''"
            :aria-activedescendant="open && results.length ? optionId(active) : undefined"
            :placeholder="t('device.placeholder')"
            :disabled="devicesLoading"
            spellcheck="false"
            autocapitalize="off"
            autocomplete="off"
            @input="open = true"
            @focus="open = true"
            @blur="open = false"
            @keydown="onKeydown"
          />
          <ul
            v-show="open && query.trim() !== ''"
            id="device-list"
            ref="list"
            class="combo-list"
            role="listbox"
          >
            <li
              v-for="(entry, index) in results"
              :id="optionId(index)"
              :key="deviceKey(entry.target, entry.id)"
              role="option"
              :aria-selected="index === active"
              @mousedown.prevent="choose(entry)"
              @mousemove="active = index"
            >
              <span class="combo-title">{{ entry.title }}</span>
              <span class="combo-meta">{{ entry.target }} · {{ entry.id }}</span>
              <span v-if="entry.aliases.length" class="combo-alias">{{ entry.aliases.join(' / ') }}</span>
            </li>
            <li v-if="results.length === 0" class="combo-empty" role="presentation">
              {{ t('device.none') }}
            </li>
          </ul>
        </div>
        <p v-if="devicesLoading" class="field-hint">{{ t('device.loadingList') }}</p>
        <p v-else-if="devicesError" class="field-error" role="alert">
          {{ t('device.loadFailed', { detail: devicesError }) }}
          <button type="button" class="link" @click="loadDevices()">{{ t('app.retry') }}</button>
        </p>
        <p v-else-if="deviceGone" class="field-error" role="alert">{{ t('device.gone') }}</p>
        <p v-else class="field-hint">{{ t('device.count', { count: devices.length }) }}</p>
      </div>

      <div v-else class="field">
        <span class="field-label">{{ t('device.search') }}</span>
        <div class="device-chosen">
          <strong>{{ form.device.title }}</strong>
          <button type="button" class="btn ghost small" @click="change">{{ t('device.change') }}</button>
        </div>
      </div>
    </div>

    <template v-if="form.device">
      <p v-if="deviceLoading" class="muted">{{ t('device.loadingInfo') }}</p>
      <p v-else-if="deviceError" class="field-error" role="alert">
        {{ t('device.infoFailed', { detail: deviceError }) }}
        <button type="button" class="link" @click="loadDeviceInfo()">{{ t('app.retry') }}</button>
      </p>
      <dl v-else-if="profiles" class="info">
        <div>
          <dt>{{ t('device.infoModel') }}</dt>
          <dd>{{ form.device.title }}</dd>
        </div>
        <div>
          <dt>{{ t('device.infoTarget') }}</dt>
          <dd>{{ form.device.target }} · {{ form.device.id }}</dd>
        </div>
        <div>
          <dt>{{ t('device.infoVersion') }}</dt>
          <dd>{{ versionLabel }}</dd>
        </div>
        <div v-if="profiles.linux_kernel?.version">
          <dt>{{ t('device.infoKernel') }}</dt>
          <dd>{{ profiles.linux_kernel.version }}</dd>
        </div>
        <div>
          <dt>{{ t('device.infoArch') }}</dt>
          <dd>{{ profiles.arch_packages }}</dd>
        </div>
      </dl>
    </template>
    <p v-else class="muted">{{ t('device.hint') }}</p>
  </section>
</template>
