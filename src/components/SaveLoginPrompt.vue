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
    // Same default as the list's "+" button: that one takes the current tab's
    // title (unlockedState.getTabDetails), so an entry added from this card must
    // not end up with the hostname instead. Fall back only when there is no title.
    defaultTitle() {
      const p = this.pending || {};
      return (this.unlockedState && this.unlockedState.title) || this.hostname || p.username || 'Login';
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
    /*
     * Hand the captured login to the normal entry editor instead of saving it
     * here: a save offer opens "new" prefilled with the site, username, password
     * and the group the card would have used; an update offer opens that entry.
     * The offer is cleared first so it does not come back after the editor closes.
     */
    edit() {
      if (this.saving || !this.pending) return;
      const p = this.pending;
      let path;
      if (this.isUpdate) {
        path = '/entry-edit/' + encodeURIComponent(p.entryId);
      } else {
        const params = [
          'title=' + encodeURIComponent(this.defaultTitle),
          'url=' + encodeURIComponent(p.url || ''),
          'userName=' + encodeURIComponent(p.username || ''),
          'password=' + encodeURIComponent(p.password || ''),
        ];
        if (this.groupUuid) params.push('group=' + encodeURIComponent(this.groupUuid));
        path = '/entry-edit/new?' + params.join('&');
      }
      this.clearPending();
      this.pending = null;
      this.$router.route(path);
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
            title: this.defaultTitle,
            userName: this.pending.username,
            password: this.pending.password,
            url: this.pending.url,
          };
          buffer = await this.keepassService.addEntry(this.groupUuid, fields, [], undefined);
          chrome.storage.local.set({ lastLoginSaveGroup: this.groupUuid });
        }
        await this.keepassService.uploadDatabase(buffer);
        let freshEntries = null;
        try {
          freshEntries = await this.keepassService.reparseLocal();
          this.unlockedState.cacheSet('allEntries', freshEntries);
          if (this.secureCache) {
            this.secureCache.save('secureCache.entries', freshEntries);
            this.secureCache.save('secureCache.entries', freshEntries, 'local');
          }
        } catch (e) {
          /* cache refresh is best effort; the file itself is saved */
        }
        this.clearPending();
        this.pending = null;
        // The list reads the cache once when it mounts (it is not reactive), so
        // the parent has to re-rank and bump its listVersion to show the new entry.
        this.$emit('saved', freshEntries);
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
      <i class="fa fa-key prompt-icon" aria-hidden="true" />
      <div class="prompt-heading">
        <span class="prompt-title">
          {{ isUpdate ? $t('Update password?') : $t('Save password?') }}
        </span>
        <span class="prompt-sub">
          <template v-if="isUpdate">{{ pending.entryTitle || hostname }}
            <template v-if="pending.username"> · {{ pending.username }}</template>
          </template>
          <template v-else>{{ hostname }}<template v-if="pending.username"> · {{ pending.username }}</template></template>
        </span>
      </div>
      <button class="prompt-close" :title="$t('Not now')" :aria-label="$t('Not now')" @click="dismiss">
        <i class="fa fa-times" />
      </button>
    </div>
    <div class="prompt-actions">
      <select v-if="!isUpdate" v-model="groupUuid" class="prompt-group" :title="$t('Group')">
        <option v-for="g in groups" :key="g.uuid" :value="g.uuid">
          {{ g.path || g.name }}
        </option>
      </select>
      <button class="prompt-btn primary" :disabled="saving" @click="save">
        {{ saving ? $t('Saving...') : (isUpdate ? $t('Update') : $t('Save')) }}
      </button>
      <button class="prompt-btn" :disabled="saving" @click="dismiss">
        {{ $t('Not now') }}
      </button>
      <button class="prompt-btn" :disabled="saving" @click="edit">
        {{ $t('Edit') }}
      </button>
    </div>
    <div v-if="message" class="prompt-message">{{ message }}</div>
  </div>
</template>

<style lang="scss" scoped>
@import '../styles/settings.scss';

/*
 * Same vocabulary as the rest of the popup: a full-width band on the list's
 * background, a green accent on the left (the theme's "success" border), the
 * 16px title / 12px subtitle pair the entry rows use, and flat text actions in
 * the blue link colour instead of Materialize's boxed buttons.
 */
.save-login-prompt {
  box-sizing: border-box;
  width: 100%;
  padding: 8px $wall-padding 10px;
  border-bottom: 2px solid $light-gray;
  border-left: 4px solid $green;
  background: $light-background-color;
  font-size: 13px;
  line-height: 1.4;
  color: $text-color;
}

.prompt-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.prompt-icon {
  flex: 0 0 auto;
  font-size: 14px;
  color: $green;
}

.prompt-heading {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.prompt-title {
  font-size: 15px;
  font-weight: 600;
}

.prompt-sub {
  font-size: 12px;
  color: var(--keepass-cat-text-subtle);
  white-space: nowrap;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 1.5em), transparent);
  mask-image: linear-gradient(to right, #000 calc(100% - 1.5em), transparent);
}

.prompt-close {
  flex: 0 0 auto;
  padding: 2px 4px;
  border: 0;
  background: none;
  cursor: pointer;
  font-size: 13px;
  color: var(--keepass-cat-icon-muted);
  &:hover {
    color: $text-color;
  }
}

.prompt-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 6px;
}

.prompt-group {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  margin: 0;
  padding: 0 4px;
  font-size: 12px;
  color: $text-color;
  background: $background-color;
  border: 1px solid $light-gray;
  border-radius: 2px;
}

.prompt-btn {
  flex: 0 0 auto;
  padding: 4px 8px;
  border: 0;
  border-radius: 3px;
  background: none;
  font-size: 13px;
  line-height: 1.4;
  color: var(--keepass-cat-text-subtle);
  cursor: pointer;
  &:hover {
    background: var(--keepass-cat-bg-hover);
  }
  &.primary {
    color: $blue;
    font-weight: 600;
  }
  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
}

.prompt-message {
  margin-top: 4px;
  font-size: 12px;
  color: var(--keepass-cat-delete-hover);
}
</style>
