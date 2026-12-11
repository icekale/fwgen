<script setup lang="ts">
import { t } from '../i18n';
import { fieldErrors, form, limits, showImageOptions, showRootfs } from '../state';
import FormField from './FormField.vue';

const FILESYSTEMS = ['squashfs', 'ext4'];
const FORMATS = ['qcow2', 'vmdk', 'vhdx', 'vdi', 'iso'];
</script>

<template>
  <section class="card">
    <h2>{{ t('image.section') }}</h2>

    <div v-if="showRootfs" class="grid">
      <FormField
        :label="t('sys.rootfs')"
        input-id="rootfs"
        :error="fieldErrors.rootfs"
        :hint="t('sys.rootfsHint', { max: limits.maxRootfs })"
      >
        <input
          id="rootfs"
          v-model.number="form.rootfsSize"
          type="number"
          min="1"
          :max="limits.maxRootfs"
          step="1"
          inputmode="numeric"
        />
      </FormField>
    </div>

    <template v-if="showImageOptions">
      <div class="grid">
        <fieldset class="options" :class="{ invalid: !!fieldErrors.imgFs }">
          <legend>{{ t('image.fs') }}</legend>
          <label v-for="fs in FILESYSTEMS" :key="fs" class="check inline">
            <input v-model="form.imgFilesystems" type="checkbox" :value="fs" />
            <span>{{ fs }}</span>
          </label>
          <p v-if="fieldErrors.imgFs" class="field-error" role="alert">{{ t(fieldErrors.imgFs.key) }}</p>
          <p v-else class="field-hint">{{ t('image.fsHint') }}</p>
        </fieldset>

        <fieldset class="options" :class="{ invalid: !!fieldErrors.imgBoot }">
          <legend>{{ t('image.boot') }}</legend>
          <label class="check inline">
            <input v-model="form.imgBoot" type="checkbox" value="efi" />
            <span>{{ t('image.efi') }}</span>
          </label>
          <label class="check inline">
            <input v-model="form.imgBoot" type="checkbox" value="bios" />
            <span>{{ t('image.bios') }}</span>
          </label>
          <p v-if="fieldErrors.imgBoot" class="field-error" role="alert">{{ t(fieldErrors.imgBoot.key) }}</p>
        </fieldset>

        <fieldset class="options">
          <legend>{{ t('image.formats') }}</legend>
          <label v-for="format in FORMATS" :key="format" class="check inline">
            <input v-model="form.imgFormats" type="checkbox" :value="format" />
            <span>{{ format }}</span>
          </label>
        </fieldset>
      </div>

      <label class="check">
        <input v-model="form.imgTargz" type="checkbox" />
        <span>{{ t('image.targz') }}</span>
      </label>
    </template>
  </section>
</template>
