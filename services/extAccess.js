'use strict';

/*
 * External access: the local-AI bridge's configuration and credentials.
 *
 * The extension exposes a read-only API to local MCP clients (DeepSeek Harness,
 * opencode, codex, Claude Code) over loopback WebSockets. Everything about that
 * channel lives here so the background worker and the options page share one
 * source of truth:
 *
 * - config: master switch (default OFF). Per-client settings live on the client.
 * - clients: one record per assigned (or pending) AI client. A pending record
 *   holds a one-time pairing code (shown masked in the list, copied in full in
 *   the guide); after pairing the code is replaced by SHA-256(token) and the
 *   raw token is shown once and never recoverable again.
 *   Each client has its own port, its own fixed permission scopes and group
 *   restriction, and its own "wantConnected" flag (the user's connect button).
 * - audit: a bounded ring of the most recent requests, kept in a separate
 *   storage key so frequent writes do not rewrite the whole client list.
 *
 * Storage layout (chrome.storage.local):
 *   extAccess               { enabled }
 *   extAccessClients        [ { id, name, port, code, codeHash, createdAt,
 *                               scopes, groupMode, groupIds, tokenHash,
 *                               pairedAt, lastUsedAt, revokedAt, wantConnected } ]
 *   extAccessAudit          [ { ts, client, method, target, result } ]   (newest first, max 500)
 *   extAccessSchemaVersion  2
 * Runtime state (chrome.storage.session):
 *   extAccessStatus         { [clientId]: { connected, authenticated, connectedAt,
 *                                           lastRequestAt, error } }
 *
 * Schema 2 wipes everything from the single-port / global-policy version: those
 * records had no port and no per-client scopes, so there is nothing sensible to
 * migrate - users re-pair their clients.
 */

const DEFAULT_PORT = 19455;
const SCHEMA_VERSION = 2;

const DEFAULTS = { enabled: false };
const DEFAULT_SCOPES = { groups: true, entries: true, otp: false, secrets: false };

const AUDIT_LIMIT = 500;

/* Live bridge status lives in session storage: it is per-run and must not be
 * persisted across browser restarts, but it does need to reach the options page
 * instantly. Keyed by client id. */
const STATUS_KEY = 'extAccessStatus';

function storageGet(keys) {
  return new Promise(function (resolve) {
    chrome.storage.local.get(keys, function (items) {
      resolve(items || {});
    });
  });
}

function storageSet(obj) {
  return new Promise(function (resolve) {
    chrome.storage.local.set(obj, resolve);
  });
}

function sessionGet(keys) {
  return new Promise(function (resolve) {
    chrome.storage.session.get(keys, function (items) {
      resolve(items || {});
    });
  });
}

function sessionSet(obj) {
  return new Promise(function (resolve) {
    chrome.storage.session.set(obj, resolve);
  });
}

/* SHA-256 hex of a string. Tokens are only ever stored through this. */
function sha256Hex(text) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(function (buf) {
    return Array.from(new Uint8Array(buf))
      .map(function (b) {
        return b.toString(16).padStart(2, '0');
      })
      .join('');
  });
}

/* A 128-bit random token, grouped for readability when shown to the user. */
function randomToken(prefix) {
  var bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  var hex = Array.from(bytes)
    .map(function (b) {
      return b.toString(16).padStart(2, '0');
    })
    .join('');
  return prefix + '-' + hex.slice(0, 8) + '-' + hex.slice(8, 16) + '-' + hex.slice(16, 24) + '-' + hex.slice(24);
}

function normalizeScopes(raw) {
  var s = raw || {};
  return {
    groups: s.groups !== false,
    entries: s.entries !== false,
    otp: !!s.otp,
    secrets: !!s.secrets,
  };
}

/* The smallest port from DEFAULT_PORT up that no current client uses. Deleting a
 * client frees its port again. */
function nextFreePort(clients) {
  var used = {};
  clients.forEach(function (c) {
    if (c && c.port) used[c.port] = true;
  });
  var port = DEFAULT_PORT;
  while (used[port]) port += 1;
  return port;
}

function defaultStatus() {
  return { connected: false, authenticated: false, connectedAt: 0, lastRequestAt: 0, error: '' };
}

function ExtAccess() {
  var exports = {};

  /* ------------------------------------------------------------- schema reset */

  /*
   * Schema 2: the old single-port / global-policy records cannot be mapped to
   * the per-client model, so they are dropped and the user pairs again.
   */
  exports.ensureSchema = function () {
    return storageGet(['extAccessSchemaVersion']).then(function (items) {
      if (items.extAccessSchemaVersion === SCHEMA_VERSION) return;
      var localKeys = ['extAccess', 'extAccessClients', 'extAccessBootstrap', 'extAccessAudit'];
      return new Promise(function (resolve) {
        chrome.storage.local.remove(localKeys, function () {
          resolve();
        });
      }).then(function () {
        return new Promise(function (resolve) {
          try {
            chrome.storage.session.remove(STATUS_KEY, function () {
              resolve();
            });
          } catch (e) {
            resolve();
          }
        });
      }).then(function () {
        return storageSet({ extAccessSchemaVersion: SCHEMA_VERSION });
      });
    });
  };

  /* ------------------------------------------------------------------ config */

  exports.getConfig = function () {
    return storageGet(['extAccess']).then(function (items) {
      return Object.assign({}, DEFAULTS, items.extAccess || {});
    });
  };

  /* Shallow-merges a patch into the stored config. */
  exports.saveConfig = function (patch) {
    return exports.getConfig().then(function (config) {
      var next = Object.assign({}, config, patch);
      return storageSet({ extAccess: next }).then(function () {
        return next;
      });
    });
  };

  /* ----------------------------------------------------------------- clients */

  exports.listClients = function () {
    return storageGet(['extAccessClients']).then(function (items) {
      return Array.isArray(items.extAccessClients) ? items.extAccessClients : [];
    });
  };

  function saveClients(clients) {
    return storageSet({ extAccessClients: clients });
  }

  exports.defaultScopes = function () {
    return Object.assign({}, DEFAULT_SCOPES);
  };

  /*
   * Creates a pending client: a name, an auto-assigned port, a one-time pairing
   * code and this client's fixed permission scopes. Nothing is authenticated
   * until the bridge exchanges the code for a session token.
   */
  exports.createClient = function (name, options) {
    var clientName = String(name == null ? '' : name).trim();
    if (!clientName) return Promise.reject(new Error('A client name is required'));
    options = options || {};
    var code = randomToken('KC1');
    return exports.listClients().then(function (clients) {
      var port = nextFreePort(clients);
      return sha256Hex(code).then(function (codeHash) {
        var client = {
          id: 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
          name: clientName,
          port: port,
          code: code,
          codeHash: codeHash,
          createdAt: Date.now(),
          scopes: normalizeScopes(options.scopes),
          groupMode: options.groupMode === 'selected' ? 'selected' : 'all',
          groupIds: Array.isArray(options.groupIds) ? options.groupIds.slice() : [],
          tokenHash: '',
          pairedAt: 0,
          lastUsedAt: 0,
          revokedAt: 0,
          wantConnected: false,
        };
        clients.push(client);
        return saveClients(clients).then(function () {
          return { client: client, code: code };
        });
      });
    });
  };

  /*
   * Exchanges a pairing code for a session token. Single use: a successful
   * exchange consumes the code. Returns { client, token } or null.
   */
  exports.consumeBootstrap = function (code) {
    if (!code || typeof code !== 'string') return Promise.resolve(null);
    return sha256Hex(code).then(function (codeHash) {
      return exports.listClients().then(function (clients) {
        var idx = -1;
        for (var i = 0; i < clients.length; i++) {
          if (!clients[i].tokenHash && !clients[i].revokedAt && clients[i].codeHash === codeHash) {
            idx = i;
            break;
          }
        }
        if (idx < 0) return null;
        var token = randomToken('KCT');
        return sha256Hex(token).then(function (tokenHash) {
          clients[idx].tokenHash = tokenHash;
          clients[idx].pairedAt = Date.now();
          clients[idx].code = '';
          clients[idx].codeHash = '';
          return saveClients(clients).then(function () {
            return { client: clients[idx], token: token };
          });
        });
      });
    });
  };

  /*
   * Resolves a session token to its client, or null when the token is unknown
   * or the client was revoked. There is no token expiry: a client stays usable
   * until it is revoked or deleted.
   */
  exports.resolveToken = function (token) {
    if (!token || typeof token !== 'string') return Promise.resolve(null);
    return sha256Hex(token).then(function (tokenHash) {
      return exports.listClients().then(function (clients) {
        for (var i = 0; i < clients.length; i++) {
          if (clients[i].tokenHash === tokenHash) {
            if (clients[i].revokedAt) return null;
            return clients[i];
          }
        }
        return null;
      });
    });
  };

  exports.touchClient = function (clientId) {
    return exports.listClients().then(function (clients) {
      var dirty = false;
      clients.forEach(function (client) {
        if (client.id === clientId) {
          client.lastUsedAt = Date.now();
          dirty = true;
        }
      });
      return dirty ? saveClients(clients) : null;
    });
  };

  /* Whether a client may still be used right now (revoked clients may not). */
  exports.isClientActive = function (clientId) {
    if (!clientId) return Promise.resolve(false);
    return exports.listClients().then(function (clients) {
      for (var i = 0; i < clients.length; i++) {
        if (clients[i].id !== clientId) continue;
        return !clients[i].revokedAt;
      }
      return false;
    });
  };

  exports.revokeClient = function (clientId) {
    return exports.listClients().then(function (clients) {
      clients.forEach(function (client) {
        if (client.id === clientId && !client.revokedAt) {
          client.revokedAt = Date.now();
          client.wantConnected = false;
        }
      });
      return saveClients(clients);
    });
  };

  /* Removes a client record (pending or revoked; a live client is revoked
   * first by the page). The token, if any, stops resolving immediately. */
  exports.removeClient = function (clientId) {
    return exports.listClients().then(function (clients) {
      return saveClients(
        clients.filter(function (client) {
          return client.id !== clientId;
        })
      );
    });
  };

  exports.isClientInactive = function (client) {
    return !!(client && client.revokedAt);
  };

  /* Drops every revoked record in one go. */
  exports.purgeInactiveClients = function () {
    return exports.listClients().then(function (clients) {
      var next = clients.filter(function (client) {
        return !client.revokedAt;
      });
      return saveClients(next).then(function () {
        return clients.length - next.length;
      });
    });
  };

  /* The user's connect/disconnect intent for one client. */
  exports.setWantConnected = function (clientId, want) {
    return exports.listClients().then(function (clients) {
      var changed = false;
      clients.forEach(function (client) {
        if (client.id === clientId) {
          var value = !!want;
          if (!!client.wantConnected !== value) {
            client.wantConnected = value;
            changed = true;
          }
        }
      });
      return changed ? saveClients(clients) : null;
    });
  };

  /* ------------------------------------------------------------------ status */

  function readStatusMap() {
    return sessionGet([STATUS_KEY]).then(function (items) {
      var map = items[STATUS_KEY];
      return map && typeof map === 'object' ? map : {};
    });
  }

  exports.getStatusMap = function () {
    return readStatusMap();
  };

  exports.getClientStatus = function (clientId) {
    return readStatusMap().then(function (map) {
      return Object.assign(defaultStatus(), map[clientId] || {});
    });
  };

  exports.patchClientStatus = function (clientId, patch) {
    return readStatusMap().then(function (map) {
      map[clientId] = Object.assign(defaultStatus(), map[clientId] || {}, patch);
      return sessionSet({ [STATUS_KEY]: map }).then(function () {
        return map[clientId];
      });
    });
  };

  exports.clearClientStatus = function (clientId) {
    return readStatusMap().then(function (map) {
      if (!map[clientId]) return;
      delete map[clientId];
      return sessionSet({ [STATUS_KEY]: map });
    });
  };

  /* ------------------------------------------------------------------- audit */

  /* Consecutive repeats of the same event (same client, method, target, result)
   * inside this window collapse into one row with a counter: the MV3 service
   * worker dies every ~30 idle seconds and redials, which would otherwise flood
   * the log with kc.auth rows and bury the calls that actually read data. */
  var AUDIT_COALESCE_MS = 10 * 60 * 1000;

  /*
   * Appends one audit record (newest first), keeping the ring at AUDIT_LIMIT.
   * Never throws: auditing must not break the request it describes.
   */
  exports.appendAudit = function (record) {
    try {
      return storageGet(['extAccessAudit']).then(function (items) {
        var audit = Array.isArray(items.extAccessAudit) ? items.extAccessAudit : [];
        var now = Date.now();
        var client = String(record.client || '');
        var method = String(record.method || '');
        var target = String(record.target || '');
        var result = String(record.result || '');
        var last = audit[0];
        if (
          last &&
          last.client === client &&
          last.method === method &&
          last.target === target &&
          last.result === result &&
          now - last.ts < AUDIT_COALESCE_MS
        ) {
          last.ts = now;
          last.count = (last.count || 1) + 1;
        } else {
          audit.unshift({
            ts: now,
            client: client,
            method: method,
            target: target,
            result: result,
            count: 1,
          });
        }
        if (audit.length > AUDIT_LIMIT) audit.length = AUDIT_LIMIT;
        return storageSet({ extAccessAudit: audit });
      });
    } catch (e) {
      return Promise.resolve();
    }
  };

  exports.getAudit = function () {
    return storageGet(['extAccessAudit']).then(function (items) {
      return Array.isArray(items.extAccessAudit) ? items.extAccessAudit : [];
    });
  };

  /* The ring's capacity, so the page can show "records / limit" honestly. */
  exports.auditLimit = function () {
    return AUDIT_LIMIT;
  };

  exports.clearAudit = function () {
    return storageSet({ extAccessAudit: [] });
  };

  return exports;
}

export { ExtAccess, DEFAULTS as EXT_ACCESS_DEFAULTS, DEFAULT_SCOPES as EXT_ACCESS_DEFAULT_SCOPES };
