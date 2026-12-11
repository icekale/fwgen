<script setup lang="ts">
// 连接 GitHub：填令牌和仓库，准备好用来构建的仓库。
import { computed, ref, watch } from 'vue';
import { ApiError } from '../api';
import { ConnectError, DEFAULT_REPO, githubConnect } from '../github/client';
import { t, type MessageKey } from '../i18n';
import { github, setGithub } from '../state';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=repo,workflow&description=fwgen';

const dialog = ref<HTMLDialogElement | null>(null);
const tokenDraft = ref('');
const repoDraft = ref('');
const busy = ref(false);
const problem = ref('');
const created = ref(false);

watch(
  () => props.open,
  (open) => {
    const el = dialog.value;
    if (!el) return;
    if (open && !el.open) {
      const saved = github.value;
      tokenDraft.value = saved?.token ?? '';
      repoDraft.value = saved ? `${saved.owner}/${saved.repo}` : '';
      problem.value = '';
      created.value = false;
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  },
  { flush: 'post' },
);

const status = computed(() => {
  if (busy.value) return { text: t('github.connecting'), kind: '' };
  if (problem.value) return { text: problem.value, kind: 'bad' };
  const saved = github.value;
  if (!saved) return { text: t('github.statusNone'), kind: '' };
  const text = t('github.statusOk', {
    repo: `${saved.owner}/${saved.repo}`,
    visibility: t(saved.private ? 'github.private' : 'github.public'),
  });
  return { text: created.value ? `${text} ${t('github.created')}` : text, kind: 'ok' };
});

async function connect(): Promise<void> {
  const token = tokenDraft.value.trim();
  if (!token || busy.value) return;
  busy.value = true;
  problem.value = '';
  created.value = false;
  try {
    const connection = await githubConnect(token, repoDraft.value);
    setGithub({ ...connection, token });
    created.value = connection.created;
    repoDraft.value = `${connection.owner}/${connection.repo}`;
  } catch (error) {
    if (error instanceof ConnectError) {
      problem.value = t(`github.problem.${error.problem}` as MessageKey);
    } else if (error instanceof ApiError) {
      problem.value = error.status === 0 ? t('github.problem.network', { detail: error.detail }) : error.detail;
    } else {
      problem.value = error instanceof Error ? error.message : String(error);
    }
  } finally {
    busy.value = false;
  }
}

function disconnect(): void {
  setGithub(null);
  tokenDraft.value = '';
  problem.value = '';
  created.value = false;
}
</script>

<template>
  <dialog ref="dialog" class="dialog" aria-labelledby="github-title" @close="emit('close')">
    <form method="dialog" @submit.prevent="connect">
      <h2 id="github-title">{{ t('github.title') }}</h2>
      <p class="hint">{{ t('github.desc') }}</p>

      <div class="field">
        <label class="field-label" for="github-token">{{ t('github.token') }}</label>
        <input id="github-token" v-model="tokenDraft" type="password" autocomplete="off" spellcheck="false" />
        <p class="field-hint">
          {{ t('github.tokenHint') }}
          <a :href="TOKEN_URL" target="_blank" rel="noopener noreferrer">{{ t('github.tokenLink') }}</a>
        </p>
      </div>

      <div class="field">
        <label class="field-label" for="github-repo">{{ t('github.repo') }}</label>
        <input
          id="github-repo"
          v-model="repoDraft"
          type="text"
          :placeholder="DEFAULT_REPO"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        <p class="field-hint">{{ t('github.repoHint', { name: DEFAULT_REPO }) }}</p>
      </div>

      <p class="token-status" :class="status.kind" role="status">{{ status.text }}</p>
      <p v-if="github && !github.private && !problem" class="import-warning">{{ t('github.publicWarning') }}</p>

      <div class="dialog-actions">
        <button type="button" class="btn ghost" @click="emit('close')">{{ t('token.close') }}</button>
        <button type="button" class="btn" :disabled="!github || busy" @click="disconnect">
          {{ t('github.disconnect') }}
        </button>
        <button type="submit" class="btn primary" :disabled="!tokenDraft.trim() || busy">
          {{ t('github.connect') }}
        </button>
      </div>
    </form>
  </dialog>
</template>
