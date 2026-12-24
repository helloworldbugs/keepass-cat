<script>
/*
 * External Access: pairing and policy for local AI clients (MCP bridge).
 *
 * Each client gets its own port, its own one-time pairing code and its own
 * fixed permission scopes. The user connects a client explicitly (连接); the
 * background then dials that client's port and keeps retrying after an
 * unexpected drop until the user presses 断开.
 */
export default {
  props: {
    extAccess: Object,
    secureCache: Object,
  },
  data() {
    return {
      ready: false,
      config: null,
      clients: [],
      statusMap: {},
      audit: [],
      auditLimit: 500,
      groups: [],
      groupsLocked: false,
      groupsLoading: false,
      newName: '',
      newScopes: { groups: true, entries: true, otp: false, secrets: false },
      newGroupMode: 'all',
      newGroupIds: [],
      nameError: '',
      toast: '',
      toastTimer: null,
      busyId: '',
      scopeKeys: ['groups', 'entries', 'otp', 'secrets'],
      listener: null,
    };
  },
  computed: {
    // The table stays short no matter how busy the bridge is: the newest few
    // rows, with the full history one Export away.
    visibleAudit() {
      return this.audit.slice(0, 20);
    },
  },
  mounted() {
    this.reload();
    this.extAccess.getStatusMap().then((map) => {
      this.statusMap = map || {};
    });
    // Real-time: the background rewrites the per-client status blob whenever a
    // socket opens, closes or authenticates, and storage.onChanged delivers it.
    this.listener = (changes, area) => {
      if (area === 'session' && changes.extAccessStatus) {
        this.statusMap = changes.extAccessStatus.newValue || {};
      }
      if (area === 'local' && changes.extAccessClients) {
        this.clients = changes.extAccessClients.newValue || [];
      }
      if (area === 'local' && changes.extAccessAudit) {
        this.audit = changes.extAccessAudit.newValue || [];
      }
    };
    chrome.storage.onChanged.addListener(this.listener);
  },
  beforeDestroy() {
    if (this.listener) chrome.storage.onChanged.removeListener(this.listener);
    if (this.toastTimer) clearTimeout(this.toastTimer);
  },
  methods: {
    async reload() {
      this.config = await this.extAccess.getConfig();
      this.clients = await this.extAccess.listClients();
      this.audit = await this.extAccess.getAudit();
      this.auditLimit = this.extAccess.auditLimit();
      await this.loadGroups();
      this.ready = true;
    },
    // The group picker asks the background, which holds the authoritative
    // unlocked cache. Reading it through this page's own secure-cache port used
    // to fail silently (the port is only opened when the page is the active tab),
    // which is why an unlocked vault still said "unlock first".
    async loadGroups() {
      this.groupsLoading = true;
      try {
        const answer = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ m: 'extAccessGroups' }, (response) => {
            if (chrome.runtime.lastError || !response) resolve({ locked: true, groups: [] });
            else resolve(response);
          });
        });
        this.groupsLocked = !!answer.locked;
        this.groups = Array.isArray(answer.groups) ? answer.groups : [];
      } catch (e) {
        this.groupsLocked = true;
        this.groups = [];
      }
      this.groupsLoading = false;
    },
    async save(patch) {
      this.config = await this.extAccess.saveConfig(patch);
    },
    toggleEnabled() {
      this.save({ enabled: this.config.enabled });
    },

    /* ------------------------------------------- new client form (draft) */

    toggleNewScope(key) {
      this.newScopes = Object.assign({}, this.newScopes, { [key]: !this.newScopes[key] });
    },
    setNewGroupMode(mode) {
      this.newGroupMode = mode;
      // Switching to the picker re-reads the groups: the vault may have been
      // unlocked (or its cache lapsed) since this page was opened.
      if (mode === 'selected') this.loadGroups();
    },
    toggleNewGroup(uuid) {
      const ids = this.newGroupIds.slice();
      const ix = ids.indexOf(uuid);
      if (ix >= 0) ids.splice(ix, 1);
      else ids.push(uuid);
      this.newGroupIds = ids;
    },
    scopeSummary(scopes) {
      const s = scopes || {};
      const on = [];
      if (s.groups) on.push(this.$t('scope.groups'));
      if (s.entries) on.push(this.$t('scope.entries'));
      if (s.otp) on.push(this.$t('scope.otp'));
      if (s.secrets) on.push(this.$t('scope.secrets'));
      return on.join(', ') || '—';
    },
    groupPath(uuid) {
      const g = this.groups.find((x) => x.uuid === uuid);
      return g ? g.path : uuid;
    },
    groupSummary(client) {
      if (client.groupMode !== 'selected') return this.$t('All groups');
      const names = (client.groupIds || []).map((id) => this.groupPath(id));
      return this.$t('Only the selected groups (sub-groups included)') + ': ' + (names.join(', ') || '—');
    },
    maskCode(code) {
      if (!code) return '';
      return code.slice(0, 7) + '…' + code.slice(-4);
    },
    buildGuide(client) {
      const bridgeUrl = 'https://raw.githubusercontent.com/helloworldbugs/keepass-cat/main/bridge/keepass-cat-mcp.mjs';
      const lines = [
        this.$t('Set up the Keepass Cat read-only MCP bridge by following these steps, then tell me when the port is listening:'),
        '',
        this.$t('0. If ~/.keepass-cat-mcp/config-{0}.json already exists (an old token), delete it first. Check only that path; do not read or scan other old files.', client.port),
        '',
        this.$t('1. Download the bridge script to ~/.keepass-cat-mcp/keepass-cat-mcp.mjs (create the folder; do not search for old copies):'),
        '   PowerShell: New-Item -ItemType Directory -Force "$HOME\\.keepass-cat-mcp" | Out-Null; Invoke-WebRequest -UseBasicParsing -Uri "' + bridgeUrl + '" -OutFile "$HOME\\.keepass-cat-mcp\\keepass-cat-mcp.mjs"',
        '   macOS/Linux: mkdir -p ~/.keepass-cat-mcp && curl -fsSL -o ~/.keepass-cat-mcp/keepass-cat-mcp.mjs "' + bridgeUrl + '"',
        '',
        this.$t('2. Add a stdio MCP server named keepass-cat to your MCP client. Whatever config format your client uses (JSON mcpServers, TOML, a CLI command, ...), these are the three things to fill in:'),
        '   - command: node',
        '   - args: ["<absolute path to keepass-cat-mcp.mjs>"]',
        '   - env: KEEPASS_CAT_PORT=' + client.port + ', KEEPASS_CAT_BOOTSTRAP=' + client.code,
        this.$t('   Common JSON form (claude/cursor-style mcpServers; merge, do not overwrite other servers):'),
        '   "keepass-cat": { "command": "node", "args": ["<absolute path to keepass-cat-mcp.mjs>"], "env": { "KEEPASS_CAT_PORT": "' + client.port + '", "KEEPASS_CAT_BOOTSTRAP": "' + client.code + '" } }',
        this.$t('   If you cannot edit your client config, write that entry to mcp-config.json in the working directory (do not search other configs).'),
        '',
        this.$t('3. Start the MCP server: the client starts it from the config above, or run it manually in the foreground (a stdio server needs an open stdin - do not use < NUL or a short-lived parent):'),
        '   $env:KEEPASS_CAT_PORT=\'' + client.port + '\'; $env:KEEPASS_CAT_BOOTSTRAP=\'' + client.code + '\'; node "$HOME\\.keepass-cat-mcp\\keepass-cat-mcp.mjs"',
        '   macOS/Linux: KEEPASS_CAT_PORT=' + client.port + ' KEEPASS_CAT_BOOTSTRAP=' + client.code + ' node ~/.keepass-cat-mcp/keepass-cat-mcp.mjs',
        this.$t('The log goes to stderr: the line "[keepass-cat-mcp] listening on 127.0.0.1:@PORT@, waiting for the Keepass Cat extension to connect." means success (empty stdout is normal). You may also check with Get-NetTCPConnection -State Listen -LocalPort @PORT@.').split('@PORT@').join(String(client.port)),
        this.$t('No interactive terminal? Use the Start-Process line below: it needs no stdin redirect and the process keeps running after the command returns. Success = a new listening log line AND Get-NetTCPConnection shows OwningProcess = this PID:'),
        '   $env:KEEPASS_CAT_PORT=\'' + client.port + '\'; $env:KEEPASS_CAT_BOOTSTRAP=\'' + client.code + '\'; $p = Start-Process node -ArgumentList "$HOME\\.keepass-cat-mcp\\keepass-cat-mcp.mjs" -RedirectStandardError "$HOME\\.keepass-cat-mcp\\bridge-' + client.port + '.log" -WindowStyle Hidden -PassThru; Start-Sleep 1; $p.Id; Get-Content "$HOME\\.keepass-cat-mcp\\bridge-' + client.port + '.log"',
        this.$t('Tell me once you see the listening line; I will click "Connect" in the extension to finish pairing. Do not call keepass_* tools or do any other testing - I will check that myself. If the log shows an authentication failed line, tell me the line and its time; do not retry.'),
        '',
        this.$t('This access is read-only; the granted scopes:') + ' ' + this.scopeSummary(client.scopes) + '.',
        this.$t('Group restriction') + ': ' + this.groupSummary(client),
      ];
      return lines.join('\n');
    },
    async generateGuide() {
      const name = (this.newName || '').trim();
      // A client without a name would be indistinguishable in the list and in the
      // audit log, so the form refuses to continue without one.
      if (!name) {
        this.nameError = this.$t('A client name is required');
        return;
      }
      this.nameError = '';
      try {
        await this.extAccess.createClient(name, {
          scopes: this.newScopes,
          groupMode: this.newGroupMode,
          groupIds: this.newGroupIds,
        });
        this.newName = '';
        this.showToast(this.$t('Credentials assigned'));
      } catch (e) {
        this.nameError = (e && e.message) || String(e);
      }
    },
    async copyGuide(client) {
      const text = this.buildGuide(client);
      try {
        await navigator.clipboard.writeText(text);
        this.showToast(this.$t('Guide copied. Paste it to the AI to finish pairing.'));
      } catch (e) {
        this.showToast(this.$t('Copy failed - select the text and copy it by hand.'));
      }
    },
    showToast(text) {
      this.toast = text;
      if (this.toastTimer) clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => (this.toast = ''), 2200);
    },

    /* ---------------------------------------------------- connection state */

    isConnected(client) {
      const st = this.statusMap[client.id];
      return !!(st && st.connected);
    },
    errorText(code) {
      if (code === 'connect_failed') {
        return this.$t('Cannot reach the bridge. Is the MCP client running?');
      }
      if (code === 'unauthorized') return this.$t('the pairing code or token was refused');
      if (code === 'disabled') return this.$t('External access is switched off');
      return String(code);
    },
    statusOf(client) {
      const st = this.statusMap[client.id] || {};
      if (client.revokedAt) return { key: 'revoked', text: this.$t('revoked') };
      if (st.connected && st.authenticated) return { key: 'online', text: this.$t('Connected') };
      if (st.connected) return { key: 'pending', text: this.$t('Connected, waiting for authentication') };
      if (client.wantConnected) {
        if (st.error) return { key: 'retrying', text: this.$t('Reconnecting...') + ': ' + this.errorText(st.error) };
        return { key: 'connecting', text: this.$t('Connecting...') };
      }
      return { key: 'idle', text: this.$t('Not connected') };
    },
    clientState(client) {
      if (client.revokedAt) return this.$t('revoked');
      if (!client.tokenHash) return this.$t('pending pairing');
      return this.$t('paired');
    },
    connectAction(client) {
      if (!client.wantConnected) {
        return { action: 'connect', label: this.$t('Connect'), cls: 'btn-connect' };
      }
      if (this.isConnected(client)) {
        return { action: 'disconnect', label: this.$t('Disconnect'), cls: 'btn-disconnect' };
      }
      return { action: 'retry', label: this.$t('Reconnect'), cls: 'btn-reconnect' };
    },
    onConnectAction(client) {
      const action = this.connectAction(client).action;
      if (action === 'connect') this.connect(client);
      else if (action === 'disconnect') this.disconnect(client);
      else this.retry(client);
    },
    async connect(client) {
      await this.extAccess.setWantConnected(client.id, true);
    },
    async disconnect(client) {
      await this.extAccess.setWantConnected(client.id, false);
    },
    retry(client) {
      chrome.runtime.sendMessage({ m: 'extAccessRetry', clientId: client.id });
    },

    /* ------------------------------------------------------- client editing */

    async revoke(client) {
      this.busyId = client.id;
      await this.extAccess.revokeClient(client.id);
      this.busyId = '';
    },
    async removeClient(client) {
      if (!window.confirm(this.$t('Delete this credential?'))) return;
      this.busyId = client.id;
      await this.extAccess.removeClient(client.id);
      this.busyId = '';
    },
    fmtTime(ts) {
      return ts ? new Date(ts).toLocaleString() : '—';
    },
    async exportAudit() {
      const rows = this.audit.map((r) => ({
        time: new Date(r.ts).toISOString(),
        client: r.client,
        method: r.method,
        target: r.target,
        result: r.result,
        count: r.count || 1,
      }));
      const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'keepass-cat-access-log.json';
      a.click();
      URL.revokeObjectURL(a.href);
    },
    async clearAudit() {
      await this.extAccess.clearAudit();
      this.audit = [];
    },
  },
};
</script>

<template>
  <div v-if="ready" class="external-access">
    <div class="box-bar roomy">
      <h4>{{ $t('External Access') }}</h4>
      <p>
        {{ $t('Let local AI tools (CodeX, Claude Code, DeepSeek Harness and more) read from the vault through a local MCP bridge.') }}
      </p>
    </div>

    <div class="box-bar roomy lighter">
      <div class="switch">
        <label>
          <input v-model="config.enabled" type="checkbox" @change="toggleEnabled">
          <span class="lever" />
          <span class="switch-text">{{ $t('Enable external access') }}</span>
        </label>
      </div>
    </div>

    <template v-if="config.enabled">
      <div class="box-bar roomy">
        <h4>{{ $t('Assign new credential') }}</h4>
      </div>
      <div class="box-bar roomy lighter">
        <div class="new-cred-block">
          <div class="switch" v-for="scope in scopeKeys" :key="scope">
            <label>
              <input type="checkbox" :checked="newScopes[scope]" @change="toggleNewScope(scope)">
              <span class="lever" />
              <span :class="{ 'secrets-warn': scope === 'secrets' }">{{ $t('scope.' + scope) }}</span>
            </label>
          </div>
          <p class="totp-note">
            {{ $t('OTP tools only ever return the current code, never the OTP secret. Passwords, notes and custom field values are all behind the last switch.') }}
          </p>
        </div>

        <div class="new-cred-block">
        <label class="radio-row">
          <input
            type="radio"
            name="ext-new-group-mode"
            :checked="newGroupMode === 'all'"
            @change="setNewGroupMode('all')"
          >
          <span>{{ $t('All groups') }}</span>
        </label>
        <label class="radio-row">
          <input
            type="radio"
            name="ext-new-group-mode"
            :checked="newGroupMode === 'selected'"
            @change="setNewGroupMode('selected')"
          >
          <span>{{ $t('Only the selected groups (sub-groups included)') }}</span>
        </label>
        <div v-if="newGroupMode === 'selected'" class="group-picker">
          <div class="group-picker-head">
            <span v-if="groupsLoading" class="totp-note">{{ $t('Reading groups…') }}</span>
            <span v-else-if="groupsLocked" class="totp-note">
              {{ $t('The vault is locked, or its unlock cache has lapsed. Open the extension, unlock the database, then read the groups again.') }}
            </span>
            <button class="btn btn-small" :disabled="groupsLoading" @click="loadGroups">
              {{ $t('Read groups again') }}
            </button>
          </div>
          <label v-for="g in groups" :key="g.uuid" class="group-row">
            <input
              type="checkbox"
              :checked="newGroupIds.indexOf(g.uuid) >= 0"
              @change="toggleNewGroup(g.uuid)"
            >
            <span>{{ g.path }}</span>
          </label>
        </div>
        </div>

        <div class="new-cred-block">
          <div class="pair-row">
            <input
              v-model="newName"
              type="text"
              :class="{ invalid: nameError }"
              :placeholder="$t('Credential name')"
              @input="nameError = ''"
            >
            <button class="btn btn-assign" @click="generateGuide">
              {{ $t('Assign credentials') }}
            </button>
          </div>
          <p v-if="nameError" class="totp-note error-text">{{ nameError }}</p>
          <p class="totp-note">
            {{ $t('After assigning, use Copy guide below and paste it to the AI.') }}
          </p>
        </div>
      </div>

      <div class="box-bar roomy" v-if="clients.length">
        <h4>{{ $t('Assigned credentials') }}</h4>
      </div>
      <div class="box-bar roomy lighter" v-if="clients.length">
        <div v-for="client in clients" :key="client.id" class="client-row" :class="{ inactive: !!client.revokedAt }">
          <div class="client-main">
            <span class="client-name">{{ client.name }}</span>
            <span class="client-state">{{ clientState(client) }}</span>
            <span class="client-status" :class="statusOf(client).key">{{ statusOf(client).text }}</span>
          </div>
          <div class="client-sub">
            {{ $t('Port') }} {{ client.port }}
            <template v-if="client.code"> · {{ $t('Pairing code') }} {{ maskCode(client.code) }}</template>
            <template v-if="client.pairedAt"> · {{ $t('paired') }} {{ fmtTime(client.pairedAt) }}</template>
            <template v-if="client.lastUsedAt"> · {{ $t('last used') }} {{ fmtTime(client.lastUsedAt) }}</template>
          </div>
          <div class="client-sub">
            {{ $t('Scopes') }}: {{ scopeSummary(client.scopes) }} · {{ groupSummary(client) }}
          </div>
          <div class="client-actions">
            <template v-if="!client.revokedAt">
              <button
                class="btn btn-small"
                :class="connectAction(client).cls"
                :disabled="busyId === client.id"
                @click="onConnectAction(client)"
              >
                {{ connectAction(client).label }}
              </button>
              <button v-if="client.code" class="btn btn-small" @click="copyGuide(client)">
                {{ $t('Copy guide') }}
              </button>
              <button v-if="!client.tokenHash" class="btn btn-small" :disabled="busyId === client.id" @click="removeClient(client)">
                {{ $t('Delete') }}
              </button>
              <button v-else class="btn btn-small" :disabled="busyId === client.id" @click="revoke(client)">
                {{ $t('Revoke') }}
              </button>
            </template>
            <button v-else class="btn btn-small" :disabled="busyId === client.id" @click="removeClient(client)">
              {{ $t('Delete') }}
            </button>
          </div>
        </div>
      </div>

      <div class="box-bar roomy">
        <h4>{{ $t('Access log') }}</h4>
      </div>
      <div class="box-bar roomy lighter">
        <div class="audit-actions">
          <button class="btn btn-small" :disabled="!audit.length" @click="exportAudit">
            {{ $t('Export') }}
          </button>
          <button class="btn btn-small" :disabled="!audit.length" @click="clearAudit">
            {{ $t('Clear') }}
          </button>
          <span class="audit-count">{{ audit.length }} / {{ auditLimit }}</span>
        </div>
        <p v-if="!audit.length" class="totp-note">{{ $t('No requests yet.') }}</p>
        <p v-else-if="audit.length > visibleAudit.length" class="totp-note">
          {{ $t('Showing the newest {0} records; export for the full log.', visibleAudit.length) }}
        </p>
        <table v-if="audit.length" class="audit-table">
          <thead>
            <tr>
              <th>{{ $t('Time') }}</th>
              <th>{{ $t('Client') }}</th>
              <th>{{ $t('Method') }}</th>
              <th>{{ $t('Target') }}</th>
              <th>{{ $t('Result') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, i) in visibleAudit" :key="row.ts + '-' + i">
              <td>{{ fmtTime(row.ts) }}</td>
              <td>{{ row.client }}</td>
              <td>{{ row.method }}</td>
              <td>{{ row.target }}</td>
              <td>{{ row.result }}<template v-if="(row.count || 1) > 1"> ×{{ row.count }}</template></td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <transition name="toast">
      <div v-if="toast" class="copy-toast bar-hint is-floating">{{ toast }}</div>
    </transition>
  </div>
</template>

<style lang="scss" scoped>
@import '../styles/settings.scss';

.external-access {
  .secrets-warn {
    color: var(--keepass-cat-delete-hover);
  }
  .totp-note {
    font-size: 12px;
    color: var(--keepass-cat-text-subtle);
    margin: 8px 0 0;
  }
  .radio-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 0;
    cursor: pointer;
  }
  .group-picker {
    margin-top: 8px;
    max-height: 220px;
    overflow-y: auto;
  }
  .group-picker-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 6px;
    .totp-note {
      margin: 0;
    }
  }
  .group-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 0;
    cursor: pointer;
    font-size: 13px;
  }
  .field-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 0;
    .field-label {
      flex: 1 1 auto;
      font-size: 13px;
    }
    input[type='number'] {
      width: 90px;
    }
  }
  .pair-row {
    display: flex;
    gap: 8px;
    input[type='text'] {
      flex: 1 1 auto;
    }
  }
  .guide-text {
    margin-top: 10px;
    padding: 10px;
    font-size: 12px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    background: var(--keepass-cat-highlight-bg);
    border-radius: 4px;
    user-select: text;
  }
  .client-row {
    padding: 8px 0;
    border-bottom: 1px solid $light-gray;
    &.inactive .client-name {
      color: var(--keepass-cat-text-subtle);
      text-decoration: line-through;
    }
  }
  .client-main {
    display: flex;
    gap: 8px;
    align-items: baseline;
    .client-name {
      font-weight: 600;
    }
    .client-state {
      font-size: 11px;
      color: var(--keepass-cat-text-subtle);
    }
  }
  .client-sub {
    font-size: 11px;
    color: var(--keepass-cat-text-subtle);
    margin-top: 2px;
  }
  .client-actions {
    margin-top: 6px;
    display: flex;
    gap: 8px;
  }
  .clients-head {
    display: flex;
    justify-content: flex-end;
    margin-bottom: 6px;
  }
  // Live bridge state, on its own row and big enough to read at a glance:
  // knowing who is in the vault right now is the point of the page.
  .status-bar {
    border-left: 4px solid $light-gray;
    &.online {
      border-left-color: #2e9e4f;
      .fa {
        color: #2e9e4f;
      }
    }
    &.pending {
      border-left-color: #d09b1c;
      .fa {
        color: #d09b1c;
      }
    }
    &.offline .fa {
      color: var(--keepass-cat-text-subtle);
    }
  }
  .live-status {
    display: flex;
    align-items: center;
    gap: 12px;
    .fa {
      font-size: 14px;
    }
    .status-main {
      display: block;
      font-size: 16px;
      font-weight: 600;
      line-height: 1.3;
    }
    .status-detail {
      display: block;
      color: var(--keepass-cat-text-subtle);
      font-size: 13px;
      margin-top: 2px;
    }
    .status-error {
      color: var(--keepass-cat-text-subtle);
      font-size: 12px;
      margin-top: 4px;
    }
  }
  .totp-note.error-text {
    color: #c00;
    font-weight: 500;
  }
  .btn.btn-assign {
    background-color: var(--keepass-cat-blue, #0089ec);
    color: #fff;
  }
  input.invalid {
    border-color: var(--keepass-cat-delete-hover);
  }
  // Transient confirmation for the guide copy: the same floating strip the
  // popup uses, so feedback does not depend on reading the button label.
  .new-cred-block {
    margin-bottom: 16px;
  }
  .new-cred-block:last-child {
    margin-bottom: 0;
  }
  .copy-toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    z-index: 50;
    border-radius: 4px;
    // .bar-hint's translucent black + the page's dark text colour is unreadable
    // on the options page's light background: use an opaque, high-contrast toast.
    background-color: #2f2f2f;
    color: #fff;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.3);
  }
  .audit-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
    .audit-count {
      margin-left: auto;
      font-size: 12px;
      color: var(--keepass-cat-text-subtle);
      font-variant-numeric: tabular-nums;
    }
  }
  .audit-table {
    width: 100%;
    font-size: 11px;
    border-collapse: collapse;
    th,
    td {
      text-align: left;
      padding: 3px 6px 3px 0;
      border-bottom: 1px solid $light-gray;
      vertical-align: top;
    }
    th {
      color: var(--keepass-cat-text-subtle);
      font-weight: 600;
    }
  }
}
  .client-status { margin-left: 8px; font-size: 12px; }
  .client-status.online { color: #2e7d32; }
  .client-status.pending,
  .client-status.connecting,
  .client-status.retrying { color: #b26a00; }
  .client-status.idle,
  .client-status.revoked { color: #888; }
  .btn.btn-connect { background: #2e7d32; color: #fff; }
  .btn.btn-disconnect { background: #c62828; color: #fff; }
  .btn.btn-reconnect { background: #f9a825; color: #222; }
</style>
