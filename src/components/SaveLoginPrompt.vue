<script>
/*
 * The "Save password?" / "Update password?" card shown at the top of the popup
 * after a login was submitted. The offer is written by the background (into
 * session storage, per tab) after it compared the submitted credentials with the
 * vault; this component just displays it and performs the save the user confirms.
 *
 * It reads the offer itself so Unlock.vue does not have to know about login
 * capture. Nothing is saved without the click - the one thing a password manager
 * must never do on its own.
 */
export default {
  name: 'SaveLoginPrompt',
  props: {
    keepassService: Object,
    unlockedState: Object,
    secureCache: Object,
  },
  data() {
    return {
      pending: null,
      tabId: null,
      groups: [],
      groupUuid: '',
      saving: false,
      message: '',
      promptListener: null,
    };
  },
  computed: {
    hostname() {
      try {
        return new URL(this.pending.url).hostname;
      } catch (e) {
        return this.pending.origin || '';
      }
    },
    isUpdate() {
      return this.pending.kind === 'update';
    },
  },
  mounted() {
    this.loadTabThenPending();
    this.promptListener = (changes, area) => {
      if (area === 'session' && changes.loginPending) this.loadPending();
    };
    chrome.storage.onChanged.addListener(this.promptListener);
  },
  beforeDestroy() {
    if (this.promptListener) chrome.storage.onChanged.removeListener(this.promptListener);
  },
  methods: {
    loadTabThenPending() {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        this.tabId = tabs && tabs[0] ? tabs[0].id : null;
        this.loadPending();
      });
    },
    loadPending() {
      if (typeof this.tabId !== 'number') return;
      chrome.storage.session.get('loginPending', (items) => {
        const map = (items && items.loginPending) || {};
        const p = map[this.tabId];
        // 'kind' is only set once the background has compared with the vault; a bare
        // draft is still being judged and must not be offered.
        if (!p || !p.kind) {
          this.pending = null;
          return;
        }
        // The offer carries a plaintext password: never show it past its life.
        if (Date.now() - (p.createdAt || 0) > 5 * 60 * 1000) {
          this.clearPending();
          this.pending = null;
          return;
        }
        this.pending = p;
        if (p.kind === 'save') this.loadGroups();
      });
    },
    async loadGroups() {
      try {
        this.groups = await this.keepassService.getGroups();
        if (!this.groupUuid) {
          const stored = await new Promise((resolve) => {
            chrome.storage.local.get('lastLoginSaveGroup', resolve);
          });
          const last = stored && stored.lastLoginSaveGroup;
          const exists = this.groups.some((g) => g.uuid === last);
          this.groupUuid = exists ? last : this.groups[0] ? this.groups[0].uuid : '';
        }
      } catch (e) {
        this.groups = [];
      }
    },
    clearPending() {
      if (typeof this.tabId !== 'number') return;
      chrome.runtime.sendMessage({ m: 'clearLoginPending', tabId: this.tabId });
    },
    dismiss() {
      this.clearPending();
      this.pending = null;
    },
    async save() {
      if (this.saving || !this.pending) return;
      this.saving = true;
      this.message = '';
      try {
        let buffer;
        if (this.isUpdate) {
          buffer = await this.keepassService.saveEntry(
            this.pending.entryId,
            { password: this.pending.password },
            [],
            [],
            undefined,
            { pushHistory: true }
          );
        } else {
          const fields = {
            title: this.hostname || this.pending.username || 'Login',
            userName: this.pending.username,
            password: this.pending.password,
            url: this.pending.url,
          };
          buffer = await this.keepassService.addEntry(this.groupUuid, fields, [], undefined);
          chrome.storage.local.set({ lastLoginSaveGroup: this.groupUuid });
        }
        await this.keepassService.uploadDatabase(buffer);
        try {
          const fresh = await this.keepassService.reparseLocal();
          this.unlockedState.cacheSet('allEntries', fresh);
          if (this.secureCache) {
            this.secureCache.save('secureCache.entries', fresh);
            this.secureCache.save('secureCache.entries', fresh, 'local');
          }
        } catch (e) {
          /* cache refresh is best effort; the file itself is saved */
        }
        this.clearPending();
        this.pending = null;
        this.$emit('saved');
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
      }
      this.saving = false;
    },
  },
};
</script>

<template>
  <div v-if="pending" class="save-login-prompt">
    <div class="prompt-head">
      <strong>{{ isUpdate ? $t('Update password?') : $t('Save password?') }}</strong>
      <button class="prompt-close" :title="$t('Not now')" @click="dismiss">
        <i class="fa fa-times" />
      </button>
    </div>
    <div class="prompt-site">{{ hostname }}</div>
    <div v-if="isUpdate && pending.entryTitle" class="prompt-entry">{{ pending.entryTitle }}</div>
    <div class="prompt-row">
      <span>{{ $t('Username') }}</span>
      <span class="prompt-value">{{ pending.username }}</span>
    </div>
    <div class="prompt-row">
      <span>{{ $t('Password') }}</span>
      <span class="prompt-value">••••••••</span>
    </div>
    <div v-if="!isUpdate" class="prompt-row">
      <span>{{ $t('Group') }}</span>
      <select v-model="groupUuid">
        <option v-for="g in groups" :key="g.uuid" :value="g.uuid">
          {{ g.path || g.name }}
        </option>
      </select>
    </div>
    <div class="prompt-actions">
      <button class="btn" :disabled="saving" @click="save">
        {{ saving ? $t('Saving...') : $t('Save') }}
      </button>
      <button class="btn btn-flat" :disabled="saving" @click="dismiss">
        {{ $t('Not now') }}
      </button>
    </div>
    <div v-if="message" class="prompt-message">{{ message }}</div>
  </div>
</template>

<style lang="scss" scoped>
@import '../styles/settings.scss';

.save-login-prompt {
  margin: 8px $wall-padding 0;
  padding: 8px 10px;
  border: 1px solid $light-gray;
  border-left: 3px solid #2e9e4f;
  border-radius: 3px;
  background: var(--keepass-cat-highlight-bg);
  font-size: 12px;
}
.prompt-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.prompt-close {
  border: none;
  background: none;
  cursor: pointer;
  color: var(--keepass-cat-text-subtle);
  padding: 0 2px;
}
.prompt-site {
  font-size: 13px;
  font-weight: 600;
  margin-top: 2px;
  overflow-wrap: anywhere;
}
.prompt-entry {
  color: var(--keepass-cat-text-subtle);
  margin-top: 2px;
}
.prompt-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  select {
    max-width: 60%;
  }
}
.prompt-value {
  overflow-wrap: anywhere;
  text-align: right;
}
.prompt-actions {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.prompt-message {
  margin-top: 6px;
  color: var(--keepass-cat-delete-hover);
}
</style>
