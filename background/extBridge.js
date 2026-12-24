'use strict';

/*
 * The extension's side of the local-AI bridge.
 *
 * Extensions cannot listen on sockets, so the roles are inverted: the MCP bridge
 * (started by the AI client) runs the WebSocket *server* on 127.0.0.1 and this
 * module is the *client*. Each assigned client has its own port, its own
 * connection and its own user-controlled "wantConnected" flag.
 *
 * Connection lifecycle:
 *   - nothing happens until the user clicks 连接 on a client (wantConnected=true)
 *   - a connection dropped without the user pressing 断开 is retried with a
 *     backoff (2s / 5s / 10s / 30s), and the keepalive alarm re-dials when the
 *     MV3 service worker was asleep and its timers died with it
 *   - 断开 (wantConnected=false) clears the timer and closes the socket for good
 *   - the master switch (extAccess.enabled) off closes everything
 */

import { createExtApi } from '@/lib/extApi/protocol.js';

const KEEPALIVE_ALARM = 'extBridgeKeepalive';
const KEEPALIVE_PERIOD_MIN = 0.5;
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000];

/*
 * deps:
 *   extAccess  the ExtAccess service
 *   getEntries () => Promise<entry[]|null>   (null while locked)
 *   decrypt    (entry, field) => string
 *   version    extension version string
 */
function startExtBridge(deps) {
  // clientId -> { socket, api, connecting, attempts, timer }
  var conns = new Map();

  function ensureAlarm(on) {
    if (on) {
      chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MIN });
    } else {
      chrome.alarms.clear(KEEPALIVE_ALARM);
    }
  }

  function patch(clientId, p) {
    deps.extAccess.patchClientStatus(clientId, p).catch(function () {});
  }

  /*
   * The user asked to disconnect (or the client was revoked / deleted): stop
   * retrying, close the socket, leave the status at "not connected, no error".
   */
  function stopClient(clientId) {
    var conn = conns.get(clientId);
    if (!conn) return;
    conns.delete(clientId);
    if (conn.timer) clearTimeout(conn.timer);
    conn.timer = null;
    var ws = conn.socket;
    conn.socket = null;
    conn.api = null;
    conn.connecting = false;
    if (ws) {
      try {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        ws.close();
      } catch (e) {
        /* already gone */
      }
    }
    patch(clientId, { connected: false, authenticated: false, connectedAt: 0, error: '' });
  }

  function stopAll() {
    Array.from(conns.keys()).forEach(stopClient);
  }

  /*
   * After a connection we did not deliberately close: try again with a growing
   * delay. The alarm re-dials as well if the worker was asleep and this timer
   * died with it.
   */
  function scheduleRetry(conn) {
    var delay = RETRY_DELAYS_MS[Math.min(conn.attempts, RETRY_DELAYS_MS.length - 1)];
    conn.attempts += 1;
    conn.timer = setTimeout(function () {
      conn.timer = null;
      ensure();
    }, delay);
  }

  function startConnect(client) {
    var conn = conns.get(client.id);
    if (!conn) {
      conn = { socket: null, api: null, connecting: false, attempts: 0, timer: null, lastError: '' };
      conns.set(client.id, conn);
    }
    if (conn.socket || conn.connecting) return;
    if (conn.timer) {
      clearTimeout(conn.timer);
      conn.timer = null;
    }
    conn.connecting = true;
    var ws;
    try {
      ws = new WebSocket('ws://127.0.0.1:' + client.port + '/');
    } catch (e) {
      conn.connecting = false;
      return;
    }
    var api = createExtApi({
      extAccess: deps.extAccess,
      getEntries: deps.getEntries,
      decrypt: deps.decrypt,
      version: deps.version,
    });
    conn.api = api;

    ws.onopen = function () {
      conn.socket = ws;
      conn.connecting = false;
      conn.attempts = 0;
      conn.lastError = '';
      console.log('[ext-bridge] connected to the MCP bridge for', client.name, 'on port', client.port);
      patch(client.id, {
        connected: true,
        authenticated: false,
        connectedAt: Date.now(),
        lastRequestAt: 0,
        error: '',
      });
    };
    ws.onmessage = function (event) {
      api
        .handle(String(event.data))
        .then(function (outcome) {
          if (outcome.response) {
            try {
              ws.send(JSON.stringify(outcome.response));
            } catch (e) {
              /* socket died mid-answer */
            }
            if (outcome.response.error && outcome.response.error.code) {
              conn.lastError = String(outcome.response.error.code);
              patch(client.id, { error: conn.lastError });
            }
          }
          // A failed handshake is the end of the connection: the peer could not
          // prove it is a paired client, so nothing else it says is interesting.
          if (outcome.fatal) {
            try {
              ws.close();
            } catch (e) {
              /* already gone */
            }
          }
        })
        .catch(function () {
          /* a handler bug must not kill the socket */
        });
    };
    ws.onerror = function () {
      // onclose follows and does the cleanup.
    };
    ws.onclose = function () {
      // We closed it ourselves (stopClient removed the conn first) - no retry.
      if (conns.get(client.id) !== conn) return;
      conn.socket = null;
      conn.api = null;
      conn.connecting = false;
      patch(client.id, {
        connected: false,
        authenticated: false,
        connectedAt: 0,
        error: conn.lastError || 'connect_failed',
      });
      // The user did not press 断开: this was an unexpected drop (or the bridge
      // was not listening yet). Keep trying.
      scheduleRetry(conn);
    };
  }

  /*
   * Reconciles the wanted set with the live connections: connects wanted clients
   * that have no connection, and stops connections for clients that no longer
   * want to be connected (or were revoked, or the master switch went off).
   */
  function ensure() {
    return deps.extAccess.getConfig().then(function (config) {
      return deps.extAccess.listClients().then(function (clients) {
        var wanted = {};
        if (config.enabled) {
          clients.forEach(function (c) {
            if (c.wantConnected && !c.revokedAt) wanted[c.id] = c;
          });
        }
        Array.from(conns.keys()).forEach(function (id) {
          if (!wanted[id]) stopClient(id);
        });
        Object.keys(wanted).forEach(function (id) {
          var conn = conns.get(id);
          if (conn && conn.timer) return; // a backoff retry is already scheduled
          if (!conn || (!conn.socket && !conn.connecting)) startConnect(wanted[id]);
        });
        ensureAlarm(Object.keys(wanted).length > 0);
      });
    });
  }

  /* 重连: skip the current backoff delay and try right now. */
  function retry(clientId) {
    var conn = conns.get(clientId);
    if (conn && conn.timer) {
      clearTimeout(conn.timer);
      conn.timer = null;
    }
    return ensure();
  }

  // The alarm keeps retrying while anything is wanted and wakes the worker so a
  // bridge started after the worker was asleep is still picked up.
  chrome.alarms.onAlarm.addListener(function (alarm) {
    if (alarm.name !== KEEPALIVE_ALARM) return;
    ensure();
  });

  // Config edits, connect/disconnect clicks and client edits all land here.
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local') return;
    if (changes.extAccess || changes.extAccessClients) ensure();
  });

  ensure();

  return { ensure: ensure, retry: retry };
}

export { startExtBridge };
