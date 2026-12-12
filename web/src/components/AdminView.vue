<script setup lang="ts">
// 管理页面：登录，然后创建、停用、删除本站令牌。
import { computed, onMounted, reactive, ref } from 'vue';
import {
  LIFETIME_DAYS,
  admin,
  adminCreate,
  adminRefresh,
  adminRemove,
  adminResume,
  adminSetDisabled,
  adminSignIn,
  adminSignOut,
  closeAdmin,
  toSpec,
  tokenStatus,
} from '../admin';
import { copyText } from '../clipboard';
import AdminStats from './AdminStats.vue';
import { locale, t, type MessageKey } from '../i18n';
import { formatServerTime } from '../time';
import type { AdminToken } from '../types';

const passwordDraft = ref('');
const draft = reactive({ name: '', buildsPerHour: '', days: 0, files: false });
const draftError = ref('');
const copied = ref(false);

onMounted(() => void adminResume());

async function signIn(): Promise<void> {
  if (await adminSignIn(passwordDraft.value)) passwordDraft.value = '';
}

async function create(): Promise<void> {
  draftError.value = '';
  const spec = toSpec(draft);
  if (!spec) {
    draftError.value = t(draft.name.trim() ? 'admin.badLimit' : 'admin.nameRequired');
    return;
  }
  copied.value = false;
  if (await adminCreate(spec)) {
    draft.name = '';
    draft.buildsPerHour = '';
  }
}

async function copyCreated(): Promise<void> {
  if (admin.created) copied.value = await copyText(admin.created.token);
}

function remove(token: AdminToken): void {
  if (window.confirm(t('admin.deleteConfirm', { name: token.name }))) void adminRemove(token.id);
}

const time = (value: string | undefined): string => (value ? formatServerTime(value, locale.value) : '');
const lifetimeLabel = (days: number): string =>
  days === 0 ? t('admin.never') : days === 365 ? t('admin.oneYear') : t('admin.days', { days });
const statusKey = (token: AdminToken): MessageKey => `admin.status.${tokenStatus(token)}` as MessageKey;

const sorted = computed(() => [...admin.tokens].sort((a, b) => b.created.localeCompare(a.created)));
</script>

<template>
  <section class="card">
    <div class="result-head">
      <h2>{{ t('admin.title') }}</h2>
      <template v-if="admin.signedIn">
        <button type="button" class="btn small" :disabled="admin.busy" @click="adminRefresh">
          {{ t('admin.refresh') }}
        </button>
        <button type="button" class="btn small" @click="adminSignOut">{{ t('admin.signOut') }}</button>
      </template>
      <button type="button" class="btn small" @click="closeAdmin">{{ t('progress.back') }}</button>
    </div>
    <p class="hint">{{ t('admin.desc') }}</p>
    <p v-if="admin.error" class="alert danger" role="alert">{{ admin.error }}</p>

    <form v-if="!admin.signedIn" class="admin-login" @submit.prevent="signIn">
      <label class="field-label" for="admin-password">{{ t('admin.password') }}</label>
      <div class="admin-row">
        <input
          id="admin-password"
          v-model="passwordDraft"
          type="password"
          autocomplete="current-password"
          spellcheck="false"
        />
        <button type="submit" class="btn primary" :disabled="admin.busy || !passwordDraft.trim()">
          {{ admin.busy ? t('admin.signingIn') : t('admin.signIn') }}
        </button>
      </div>
      <p class="field-hint">{{ t('admin.passwordHint') }}</p>
    </form>
  </section>

  <template v-if="admin.signedIn">
    <section v-if="admin.created" class="card new-token" role="status">
      <h3>{{ t('admin.createdTitle', { name: admin.created.name }) }}</h3>
      <p>{{ t('admin.createdHint') }}</p>
      <div class="admin-row">
        <code class="code token-value">{{ admin.created.token }}</code>
        <button type="button" class="btn primary" @click="copyCreated">
          {{ copied ? t('result.copied') : t('result.copy') }}
        </button>
        <button type="button" class="btn" @click="admin.created = null">{{ t('config.dismiss') }}</button>
      </div>
    </section>

    <AdminStats />

    <section class="card">
      <h2>{{ t('admin.createTitle') }}</h2>
      <form @submit.prevent="create">
        <div class="grid">
          <div class="field">
            <label class="field-label" for="admin-name">{{ t('admin.name') }}</label>
            <input id="admin-name" v-model="draft.name" type="text" maxlength="64" autocomplete="off" spellcheck="false" />
            <p class="field-hint">{{ t('admin.nameHint') }}</p>
          </div>
          <div class="field">
            <label class="field-label" for="admin-limit">{{ t('admin.limit') }}</label>
            <input id="admin-limit" v-model="draft.buildsPerHour" type="text" inputmode="numeric" autocomplete="off" />
            <p class="field-hint">{{ t('admin.limitHint') }}</p>
          </div>
          <div class="field">
            <label class="field-label" for="admin-days">{{ t('admin.lifetime') }}</label>
            <select id="admin-days" v-model.number="draft.days">
              <option v-for="days in LIFETIME_DAYS" :key="days" :value="days">{{ lifetimeLabel(days) }}</option>
            </select>
          </div>
        </div>
        <label class="check admin-files">
          <input v-model="draft.files" type="checkbox" />
          <span>
            {{ t('admin.files') }}
            <small>{{ t(admin.allowFiles ? 'admin.filesHint' : 'admin.filesOff') }}</small>
          </span>
        </label>
        <p v-if="draftError" class="field-error" role="alert">{{ draftError }}</p>
        <button type="submit" class="btn primary" :disabled="admin.busy">{{ t('admin.create') }}</button>
      </form>
    </section>

    <section class="card">
      <h2>{{ t('admin.listTitle', { count: admin.tokens.length }) }}</h2>
      <p v-if="admin.tokenRequired" class="hint">{{ t('admin.requiredNote') }}</p>
      <p v-if="!admin.tokens.length" class="muted">{{ t('admin.empty') }}</p>
      <div v-else class="admin-table">
        <table>
          <thead>
            <tr>
              <th scope="col">{{ t('admin.name') }}</th>
              <th scope="col">{{ t('admin.colStatus') }}</th>
              <th scope="col">{{ t('admin.colLimit') }}</th>
              <th scope="col">{{ t('admin.colExpires') }}</th>
              <th scope="col">{{ t('admin.colFiles') }}</th>
              <th scope="col">{{ t('admin.colCreated') }}</th>
              <th scope="col">{{ t('admin.colUsed') }}</th>
              <th scope="col"><span class="visually-hidden">{{ t('admin.colActions') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="token in sorted" :key="token.id" :class="{ off: tokenStatus(token) !== 'active' }">
              <th scope="row">{{ token.name }}</th>
              <td>
                <span class="badge" :class="{ warn: tokenStatus(token) !== 'active' }">{{ t(statusKey(token)) }}</span>
              </td>
              <td>{{ token.builds_per_hour ?? t('admin.unlimited') }}</td>
              <td>{{ time(token.expires) || t('admin.never') }}</td>
              <td>{{ t(token.files ? 'admin.yes' : 'admin.no') }}</td>
              <td>{{ time(token.created) }}</td>
              <td>{{ time(token.last_used) || t('admin.neverUsed') }}</td>
              <td class="admin-actions">
                <button
                  type="button"
                  class="link"
                  :disabled="admin.busy"
                  @click="adminSetDisabled(token.id, !token.disabled)"
                >
                  {{ t(token.disabled ? 'admin.enable' : 'admin.disable') }}
                </button>
                <button type="button" class="link danger-text" :disabled="admin.busy" @click="remove(token)">
                  {{ t('admin.delete') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section v-if="admin.configured.length" class="card">
      <h2>{{ t('admin.configuredTitle') }}</h2>
      <p class="hint">{{ t('admin.configuredHint') }}</p>
      <div class="admin-table">
        <table>
          <thead>
            <tr>
              <th scope="col">{{ t('admin.name') }}</th>
              <th scope="col">{{ t('admin.colSource') }}</th>
              <th scope="col">{{ t('admin.colLimit') }}</th>
              <th scope="col">{{ t('admin.colExpires') }}</th>
              <th scope="col">{{ t('admin.colFiles') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="token in admin.configured" :key="`${token.source}:${token.name}`">
              <th scope="row">{{ token.name }}</th>
              <td>{{ token.source === 'env' ? 'FWGEN_TOKENS' : 'FWGEN_TOKENS_FILE' }}</td>
              <td>{{ token.builds_per_hour ?? t('admin.unlimited') }}</td>
              <td>
                {{ time(token.expires) || t('admin.never') }}
                <span v-if="tokenStatus(token) === 'expired'" class="badge warn">{{ t('admin.status.expired') }}</span>
              </td>
              <td>{{ t(token.files ? 'admin.yes' : 'admin.no') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </template>
</template>
