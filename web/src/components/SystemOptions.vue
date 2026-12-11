<script setup lang="ts">
import { t } from '../i18n';
import { DEFAULT_NETMASK, fieldErrors, form } from '../state';
import FormField from './FormField.vue';
import SecretInput from './SecretInput.vue';
</script>

<template>
  <section class="card">
    <h2>{{ t('sys.section') }}</h2>
    <p class="hint">{{ t('sys.sectionHint') }}</p>

    <div class="block">
      <h3>{{ t('sys.groupBasic') }}</h3>
      <div class="grid">
        <FormField :label="t('sys.lanIp')" input-id="lan-ip" :error="fieldErrors.lanIp">
          <input
            id="lan-ip"
            v-model.trim="form.lanIp"
            type="text"
            inputmode="decimal"
            placeholder="192.168.1.1"
            spellcheck="false"
            autocomplete="off"
          />
        </FormField>

        <FormField :label="t('sys.netmask')" input-id="netmask" :error="fieldErrors.netmask">
          <input
            id="netmask"
            v-model.trim="form.netmask"
            type="text"
            inputmode="decimal"
            :placeholder="DEFAULT_NETMASK"
            spellcheck="false"
            autocomplete="off"
          />
        </FormField>

        <FormField :label="t('sys.hostname')" input-id="hostname" :error="fieldErrors.hostname">
          <input
            id="hostname"
            v-model.trim="form.hostname"
            type="text"
            placeholder="ImmortalWrt"
            spellcheck="false"
            autocapitalize="off"
            autocomplete="off"
          />
        </FormField>

        <FormField :label="t('sys.password')" input-id="password" :hint="t('sys.passwordHint')">
          <SecretInput id="password" v-model="form.password" />
        </FormField>
      </div>

      <label class="check">
        <input v-model="form.https" type="checkbox" />
        <span>
          {{ t('sys.https') }}
          <small>{{ t('sys.httpsHint') }}</small>
        </span>
      </label>
    </div>

    <div class="block">
      <h3>{{ t('sys.groupWan') }}</h3>
      <div class="grid">
        <FormField :label="t('sys.pppoeUser')" input-id="pppoe-user" :error="fieldErrors.pppoe">
          <input
            id="pppoe-user"
            v-model="form.pppoeUser"
            type="text"
            spellcheck="false"
            autocapitalize="off"
            autocomplete="off"
          />
        </FormField>

        <FormField :label="t('sys.pppoePassword')" input-id="pppoe-password">
          <SecretInput id="pppoe-password" v-model="form.pppoePassword" />
        </FormField>
      </div>

      <div class="switches">
        <label class="check">
          <input v-model="form.disableIpv6" type="checkbox" />
          <span>{{ t('sys.disableIpv6') }}</span>
        </label>

        <label class="check">
          <input v-model="form.bypass" type="checkbox" />
          <span>{{ t('sys.bypass') }}</span>
        </label>
      </div>

      <div v-if="form.bypass" class="subpanel">
        <div class="grid">
          <FormField :label="t('sys.gateway')" input-id="gateway" :error="fieldErrors.gateway">
            <input
              id="gateway"
              v-model.trim="form.gateway"
              type="text"
              inputmode="decimal"
              placeholder="192.168.1.1"
              spellcheck="false"
              autocomplete="off"
            />
          </FormField>

          <FormField :label="t('sys.dns')" input-id="dns" :error="fieldErrors.dns">
            <input
              id="dns"
              v-model="form.dns"
              type="text"
              :placeholder="t('sys.dnsPlaceholder')"
              spellcheck="false"
              autocomplete="off"
            />
          </FormField>
        </div>
        <label class="check">
          <input v-model="form.keepDhcp" type="checkbox" />
          <span>
            {{ t('sys.keepDhcp') }}
            <small>{{ t('sys.keepDhcpHint') }}</small>
          </span>
        </label>
      </div>
    </div>

    <div class="block">
      <h3>{{ t('sys.groupWifi') }}</h3>
      <div class="grid">
        <FormField
          :label="t('sys.wifiSsid')"
          input-id="wifi-ssid"
          :error="fieldErrors.wifiSsid"
          :hint="t('sys.wifiHint')"
        >
          <input
            id="wifi-ssid"
            v-model="form.wifiSsid"
            type="text"
            spellcheck="false"
            autocapitalize="off"
            autocomplete="off"
          />
        </FormField>

        <FormField :label="t('sys.wifiKey')" input-id="wifi-key" :error="fieldErrors.wifiKey">
          <SecretInput id="wifi-key" v-model="form.wifiKey" />
        </FormField>
      </div>
    </div>
  </section>
</template>
