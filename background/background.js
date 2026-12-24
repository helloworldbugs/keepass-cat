'use strict';

/*
  This page runs as an Background page, not an event

  Be careful using settings.
  Settings can call secureCacheMemory, which in turn can open new ports to this script.
*/

import { ProtectedMemory } from '$services/protectedMemory';
import { Settings } from '$services/settings.js';
import { i18n } from '@/services/i18n';
import {
  openPopup,
  setBadgeText,
  setBadgeBackgroundColor,
  setIcon,
} from '@/lib/browser.js';
import { matchLevel } from '@/lib/matchLevel.js';
import { setIgnoreExpired } from '@/lib/matchLevel.js';
import { Otp } from '@/lib/otp.js';
import { credentialFrameUrls } from '@/lib/pageUrls.js';
import { ExtAccess } from '$services/extAccess.js';
import { startExtBridge } from './extBridge.js';

function Background(protectedMemory, localMemory, settings) {
  console.log('Background worker registered.');
  var extAccess = new ExtAccess();
  var extBridge = null;

  // The matching rule reads its switch once at startup and follows later changes,
  // so the badge, the in-page icon, autofill and the shortcut all agree on whether
  // an expired entry is a candidate.
  settings.getSetIgnoreExpired().then(setIgnoreExpired).catch(function () {});
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === 'local' && changes.ignoreExpired) {
      setIgnoreExpired(changes.ignoreExpired.newValue);
      updateBadgeForTab();
    }
    /*
     * Leaving "remember forever" must drop the vault copy immediately instead of
     * waiting for the next forgetStuff sweep (up to two minutes, longer while the
     * worker is idle). Reading is already gated in Unlock.vue, so this is about
     * not keeping a decryptable copy on disk for a setting that no longer allows
     * one. Handled here rather than at the call sites so every path - the slider,
     * a settings import, anything else - is covered.
     */
    if (area === 'local' && changes.rememberPeriod && changes.rememberPeriod.newValue !== -2) {
      localMemory.clearData('secureCache.entries').catch(function () {});
    }
  });
  chrome.runtime.onInstalled.addListener(settings.upgrade);

  /*
   * Older builds wrote the local vault copy in every remember mode, so an
   * upgraded profile may still hold one that the current setting does not
   * authorise. Writes no longer create one and reads refuse to use one, so a
   * single sweep when the extension updates is enough - this deliberately does
   * not become periodic work on the already-running forgetStuff alarm.
   */
  chrome.runtime.onInstalled.addListener(function (details) {
    if (details.reason !== 'update') return;
    chrome.storage.local.get('rememberPeriod', function (items) {
      if (items.rememberPeriod === -2) return;
      localMemory.clearData('secureCache.entries').catch(function () {});
    });
  });
  chrome.runtime.onStartup.addListener(forgetStuff);

  //keep saved state for the popup for as long as we are alive (not long):
  chrome.runtime.onConnect.addListener(function (port) {
    //communicate state on this pipe.  each named port gets its own state.
    port.onMessage.addListener(function (msg) {
      if (!msg) return;
      switch (msg.action) {
        case 'clear':
          var cleared = (msg.storageType === 'local' ? localMemory : protectedMemory).clearData(msg.key);
          if (msg.key === 'secureCache.entries' && msg.storageType !== 'local') {
            // The popup's lock button clears the entry cache this way. Offers and
            // their plaintext passwords belong to the unlocked session only.
            clearAllLoginPending();
            Promise.resolve(cleared).then(updateBadgeForTab).catch(function () {});
          }
          break;
        case 'save':
          var saved = (msg.storageType === 'local' ? localMemory : protectedMemory).setData(msg.key, msg.value);
          if (msg.key === 'secureCache.entries' && msg.storageType !== 'local') {
            Promise.resolve(saved).then(updateBadgeForTab).catch(function () {});
          }
          break;
        case 'get':
          (msg.storageType === 'local' ? localMemory : protectedMemory).getData(msg.key).then(function (value) {
            port.postMessage(value);
          }).catch(function () {
            port.postMessage(undefined);
          });
          break;
        case 'forgetStuff':
          forgetStuff();
          break;
        default:
          throw new Error('unrecognized action ' + msg.action);
      }
    });

    port.onDisconnect.addListener(function () {
      //uncomment below to forget the state when the popup closes
      //protectedMemory.clearData();
    });
  });

  // Inject the content script into all frames of the tab and ask each frame to
  // fill the given credentials. Shared by the popup autofill message and the
  // background-only shortcut path.
  function performAutofill(tabId, userName, password, force) {
    var fillAllFrames = function() {
      chrome.webNavigation.getAllFrames({tabId: tabId}, function(frames) {
        if (!frames) return;
        frames.forEach(function(f) {
          var url = new URL(f.url);
          var frameOrigin = url.protocol + '//' + url.hostname + '/';
          chrome.tabs.sendMessage(tabId, {
            m: 'fillPassword',
            u: userName,
            p: password,
            o: frameOrigin,
            force: !!force,
          }, {frameId: f.frameId});
        });
      });
    };
    // Resolves once the content script has been injected, so callers that need to
    // send it another message (e.g. the OTP clipboard copy) can wait for it.
    return new Promise(function (resolve) {
      chrome.scripting.executeScript(
        {
          target: { tabId: tabId, allFrames: true },
          files: ['/dist/contentScripts/index.global.js'],
        },
        function () {
          console.log('Autofill script injected.');
          fillAllFrames();
          resolve();
        }
      );
    });
  }

  // Mirror the popup autofill path for the shortcut flow: when "copy OTP on
  // autofill" is enabled, compute the entry's OTP and have the content script
  // copy it to the clipboard (a service worker has no document/clipboard access).
  // Every failure here is silent and never affects the password fill itself.
  function copyTotpForShortcut(tabId, entry) {
    settings
      .getSetCopyTotpOnAutofill()
      .then(function (enabled) {
        if (!enabled) return;
        var otpUrl = decryptProtectedField(entry, 'otp');
        if (!otpUrl) return;
        try {
          Otp.parseUrl(otpUrl).next(function (err, code) {
            if (err || !code) return;
            // Two-step logins run this twice for the same entry; the second pass
            // must not copy or notify again (same rule as the popup path, shared
            // through the same storage key).
            chrome.storage.local.get('lastOtpCopy', function (items) {
              var last = items.lastOtpCopy;
              var now = Date.now();
              if (last && last.code === code && now - last.at < 30000) return;
              chrome.storage.local.set({ lastOtpCopy: { code: code, at: now } });

              chrome.tabs.sendMessage(tabId, { m: 'copyToClipboard', code: code, label: 'OTP' });
              // An OTP is not a stored password: it never arms the clear timer, and
              // it replaces whatever was on the clipboard, so any pending password
              // clear is cancelled instead of firing on the OTP.
              settings.clearForgetTimes(['clearClipboard']).catch(function () {});
              chrome.alarms.clear('clearClipboard');
              pushNotification(i18n.t('OTP') + i18n.t(' copied to clipboard.'), 'clipboard');
            });
          });
        } catch (e) {
          console.warn('[shortcut] OTP failed:', e);
        }
      })
      .catch(function (e) {
        console.warn('[shortcut] OTP setting lookup failed:', e);
      });
  }

  function showSystemNotification(text, expireSeconds) {
    const expire = typeof expireSeconds !== 'undefined' ? expireSeconds * 1000 : 60000;
    // Firefox rejects a null notification id (Chrome tolerates it), so always
    // pass a real one.
    const notificationId =
      'keepasscat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    try {
      chrome.notifications.create(
        notificationId,
        {
          type: 'basic',
          iconUrl: '/assets/48x48.png',
          title: 'Keepass Cat',
          message: text,
        },
        function () {
          if (chrome.runtime.lastError) {
            console.warn('[notify] create failed:', chrome.runtime.lastError.message);
            return;
          }
          setTimeout(() => chrome.notifications.clear(notificationId), expire);
        }
      );
    } catch (e) {
      console.warn('[notify] create threw:', e);
    }
  }

  // Notifications raised *inside* the background must not go through
  // Notifications.push(): that helper uses chrome.runtime.sendMessage, and a
  // runtime message is never delivered back to the context that sent it, so the
  // background's own onMessage listener would never fire and nothing would be
  // shown. Same gating as Notifications.push, applied locally.
  function pushNotification(text, type, expireSeconds) {
    return settings
      .getSetNotificationsEnabled()
      .then(function (enabled) {
        if (!enabled || enabled.indexOf(type) === -1) return;
        showSystemNotification(text, expireSeconds);
      })
      .catch(function () {});
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || !message.m) return; //message format unrecognized

    if (message.m == 'extAccessRetry') {
      // 重连: skip the current backoff delay for one client and try at once.
      if (extBridge) extBridge.retry(message.clientId);
      sendResponse({ ok: true });
      return;
    }

    if (message.m == 'showMessage') {
      showSystemNotification(message.text, message.expire);
    }

    /* ------------------------------------------------------- login capture */
    if (message.m == 'loginSubmitted') {
      var loginTabId = sender && sender.tab && sender.tab.id;
      if (typeof loginTabId === 'number' && message.password) {
        settings.getSetSaveLoginPrompt().then(function (enabled) {
          if (!enabled) return;
          setLoginPending(loginTabId, {
            url: message.url || '',
            origin: message.origin || '',
            username: message.username || '',
            password: message.password,
            createdAt: Date.now(),
          });
          // Give the page a moment: a login that navigates is judged on the URL it
          // lands on, and a failed one is less likely to be offered after the delay.
          setTimeout(function () {
            judgeLogin(loginTabId);
          }, LOGIN_JUDGE_DELAY_MS);
        }).catch(function () {});
      }
      return;
    }

    if (message.m == 'clearLoginPending') {
      if (typeof message.tabId === 'number') {
        dropLoginPending(message.tabId);
        // The user answered: a flash that is still running belongs to that answer.
        if (badgeFlash && badgeFlash.tabId === message.tabId) stopBadgeFlash();
        updateBadgeForTab();
      }
      return;
    }

    /*
     * The group list for the External Access page. It is asked of the background
     * rather than read through the popup's secure cache: that cache is only
     * reachable over a port the requesting page has to open, which fails quietly
     * when the page is not the active tab, and this answer has to be right the
     * first time. The background holds the one authoritative copy of the
     * unlocked entries, so "locked" here means the vault really is locked (or its
     * cache lapsed) and not that a port was missed.
     */
    if (message.m == 'extAccessGroups') {
      unlockedEntries()
        .then(function (entries) {
          if (!entries) {
            sendResponse({ locked: true, groups: [] });
            return;
          }
          var seen = {};
          var groups = [];
          entries.forEach(function (entry) {
            if (!entry.groupUuid || seen[entry.groupUuid]) return;
            seen[entry.groupUuid] = true;
            groups.push({
              uuid: entry.groupUuid,
              name: entry.groupName || '',
              path: entry.groupPath || entry.groupName || '',
            });
          });
          groups.sort(function (a, b) {
            return a.path.localeCompare(b.path);
          });
          sendResponse({ locked: false, groups: groups });
        })
        .catch(function () {
          sendResponse({ locked: true, groups: [] });
        });
      return true; // async response
    }

    if (message.m == 'requestPermission') {
      //better to do the request here on the background, because on some platforms
      //the popup may close prematurely when requesting access
      chrome.permissions.contains(message.perms, function (alreadyGranted) {
        if (chrome.runtime.lastError || (alreadyGranted && message.then)) {
          handleMessage(message.then, sender, sendResponse);
        } else {
          //request
          chrome.permissions.request(message.perms, function (granted) {
            if (granted && message.then) {
              handleMessage(message.then, sender, sendResponse);
            }
          });
        }
      });
  }

  // The inline icon on password fields. The content script asks which entries
  // match the page it is on (titles and usernames only) and later asks for one of
  // them to be filled by id; the password itself never leaves the background.
  if (message.m == 'inlineMatches' || message.m == 'inlineFill') {
    var pageTab = sender && sender.tab;
    // The frame that holds the form and the page it belongs to both count: a login
    // form embedded from another origin (email.163.com -> dl.reg.163.com) may have
    // its entry saved under either URL.
    var pageUrls = [];
    [sender && sender.url, pageTab && pageTab.url].forEach(function (url) {
      if (url && /^https?:/i.test(url) && pageUrls.indexOf(url) < 0) pageUrls.push(url);
    });
    if (!pageTab || !pageUrls.length) {
      sendResponse(message.m == 'inlineFill' ? { ok: false } : { matches: [] });
      return;
    }
    // The in-page icon can be switched off in the advanced settings; with it off
    // there is no button to click, so nothing is offered to the content script.
    var gate =
      message.m == 'inlineMatches' ? settings.getSetInlineIconEnabled() : Promise.resolve(true);
    gate
      .then(function (enabled) {
        if (!enabled) {
          sendResponse({ matches: [] });
          return;
        }
        return respondToInline(message, pageTab, pageUrls, sendResponse);
      })
      .catch(function () {
        sendResponse(message.m == 'inlineFill' ? { ok: false } : { matches: [] });
      });
    return true; // async response
  }

  // Body of the two inline messages, once the tab and the switch have been checked.
  function respondToInline(message, tab, pageUrls, sendResponse) {
    return unlockedEntries().then(function (entries) {
      if (message.m == 'inlineMatches') {
        var matched = entries ? entriesForPage(entries, pageUrls) : [];
        return settings.getSetAutoFillOnLoad().then(function (autoFill) {
          sendResponse({
            matches: matched
              .filter(function (e) {
                // Entries without a UUID cannot be identified in a later fill message.
                return typeof e.id === 'string' && e.id;
              })
              .map(function (e) {
                return {
                  id: e.id,
                  title: e.title || '',
                  userName: decryptProtectedField(e, 'userName'),
                  // Only shown while the "ignore expired" switch is off, since an
                  // expired entry is not in the list otherwise.
                  expired: !!(e.expiry && Date.parse(e.expiry) < Date.now()),
                };
              }),
            labels: {
              autofill: i18n.t('Autofill from Keepass Cat'),
              expired: i18n.t('Expired'),
            },
            autoFill: !!autoFill,
          });
        });
      }

      var entry = null;
      for (var i = 0; entries && i < entries.length; i++) {
        if (entries[i].id === message.id) {
          entry = entries[i];
          break;
        }
      }
      var password = entry ? decryptProtectedField(entry, 'password') : '';
      var userName = entry ? decryptProtectedField(entry, 'userName') : '';
      // An entry may legitimately hold only one of the two. Choosing an entry means
      // "make the form match this entry", so a missing half is filled as an empty
      // string - which clears whatever the previous entry left in that field - and
      // only an entry with neither field is rejected.
      if (!password && !userName) {
        sendResponse({ ok: false });
        return;
      }
      return performAutofill(tab.id, userName, password, true).then(
        function () {
          copyTotpForShortcut(tab.id, entry);
          sendResponse({ ok: true });
        }
      );
    });
  }

  if (message.m == 'autofill') {
      performAutofill(message.tabId, message.u, message.p);
    }
    if (message.m == 'fillTotp') {
      chrome.scripting.executeScript(
        {
          target: { tabId: message.tabId, allFrames: true },
          files: ['/dist/contentScripts/index.global.js'],
        },
        function () {
          chrome.webNavigation.getAllFrames({ tabId: message.tabId }, function (frames) {
            if (!frames) return;
            frames.forEach(function (f) {
              chrome.tabs.sendMessage(message.tabId, { m: 'fillTotpAtCursor', code: message.code }, { frameId: f.frameId });
            });
          });
        }
      );
    }

    if (message.m == 'uploadDatabase') {
      var binary = atob(message.data);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      var arrayBuffer = bytes.buffer;
      import('$services/webdavFileManager.js').then(({ WebdavFileManager }) => {
        return new WebdavFileManager(settings).uploadCurrentDatabase(arrayBuffer, message.ifMatch);
      }).then((result) => {
        sendResponse({ success: true, etag: result.etag });
      }).catch((err) => {
        sendResponse({ error: err.message, status: err.status });
      });
      return true; // keep channel open for async response
    }
  }

  //listen for "autofill" message:
  chrome.runtime.onMessage.addListener(handleMessage);

  // Decrypt a cached protected field (XOR of value and salt) without kdbxweb.
  // protectedData[field] may be absent when the field is not protected, in which
  // case we fall back to the plain-text field on the entry (mirrors
  // keepassReference.keewebGetDecryptedFieldValue).
  function decryptProtectedField(entry, field) {
    var pd = entry && entry.protectedData && entry.protectedData[field];
    if (!pd || !pd.value || !pd.salt) {
      return (entry && entry[field]) || '';
    }
    var value = new Uint8Array(pd.value);
    var salt = new Uint8Array(pd.salt);
    var out = new Uint8Array(value.length);
    for (var i = 0; i < value.length; i++) out[i] = value[i] ^ salt[i];
    try { return new TextDecoder().decode(out); } catch (e) { return ''; }
  }

  // Best-effort fallback: open the popup. openPopup() must be called within a
  // user gesture; after our async reads the gesture may already have expired
  // (Chrome usually still allows it, Firefox may not), so this is wrapped and
  // must never throw.
  function fallbackToPopup() {
    try { openPopup(); } catch (e) { console.warn('[shortcut] openPopup failed:', e); }
  }

  // Entries of the unlocked database, or null while it is locked. Mirrors the
  // shortcut path: the decrypted list lives in protected memory for the life of
  // the service worker and is simply gone once the vault is locked.
  function unlockedEntries() {
    return protectedMemory
      .getData('secureCache.entries')
      .then(function (entries) {
        if (typeof entries === 'string') entries = protectedMemory.deserialize(entries);
        return Array.isArray(entries) && entries.length ? entries : null;
      })
      .catch(function () {
        return null;
      });
  }

  // Same cascade as the badge and the shortcut: the highest matching level wins,
  // and nothing below the first level that has entries is offered.
  //
  // `pageUrls` is the tab's URL plus the frames that actually hold a login form
  // (see lib/pageUrls.js); an entry takes its best level across all of them, which
  // is how a form embedded from another origin still finds its entry without every
  // widget frame offering its own.
  function entriesForPage(entries, pageUrls) {
    var urls = Array.isArray(pageUrls) ? pageUrls : [pageUrls];
    function levelFor(entry) {
      var best = 0;
      for (var i = 0; i < urls.length; i++) {
        if (!urls[i]) continue;
        var level = matchLevel(urls[i], entry);
        if (level > best) best = level;
      }
      return best;
    }
    for (var level = 4; level >= 1; level--) {
      var matched = entries.filter(function (e) {
        return levelFor(e) === level;
      });
      if (matched.length) return matched;
    }
    return [];
  }

  // The URLs a tab's credentials may match: its own plus the credential-bearing
  // frames. Resolves to just the tab URL when frames cannot be inspected.
  function pageUrlsForTab(tab) {
    if (!tab || !tab.url) return Promise.resolve([]);
    return credentialFrameUrls(tab.id)
      .then(function (frames) {
        return [tab.url].concat(frames || []);
      })
      .catch(function () {
        return [tab.url];
      });
  }

  // Shortcut autofill (Firefox has no default key; user assigns one manually)
  chrome.commands.onCommand.addListener(function(cmd, tab) {
    if (cmd !== 'autofill_best_match') return;
    console.log('[shortcut] triggered:', cmd, 'tab:', tab?.url);
    chrome.storage.local.get('autofillShortcut', function(items) {
      if (items.autofillShortcut === false) { console.log('[shortcut] disabled'); return; }
      Promise.all([
        protectedMemory.getData('secureCache.entries'),
        pageUrlsForTab(tab),
      ]).then(function (results) {
        var entries = results[0];
        var pageUrls = results[1] || [];
        if (typeof entries === 'string') entries = protectedMemory.deserialize(entries);
        if (!entries || !Array.isArray(entries) || !entries.length) { fallbackToPopup(); return; }
        var bestMatch = null, bestRank = 0, bestCount = 0;
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i];
          if (!e.url) continue;
          var level = 0;
          for (var u = 0; u < pageUrls.length; u++) {
            var candidate = matchLevel(pageUrls[u], e);
            if (candidate > level) level = candidate;
          }
          var rank = level * 25; // level 4..1 -> 100/75/50/25
          if (rank > bestRank) { bestRank = rank; bestMatch = e; bestCount = 1; }
          else if (rank === bestRank && rank > 0) { bestCount++; }
        }
        // autofill_best_match: require exactly 1 match
        if (!bestMatch || bestCount > 1) { fallbackToPopup(); return; }
        // Unique match: fill entirely in the background, without opening a popup.
        var password = decryptProtectedField(bestMatch, 'password');
        var userName = decryptProtectedField(bestMatch, 'userName');
        if (!password) { console.warn('[shortcut] no password to fill; falling back to popup'); fallbackToPopup(); return; }
        console.log('[shortcut] unique match, autofilling in background:', bestMatch.title);
        performAutofill(tab.id, userName, password).then(function () {
          copyTotpForShortcut(tab.id, bestMatch);
        });
      }).catch(function (err) {
        console.warn('[shortcut] lookup failed; falling back to popup:', err);
        fallbackToPopup();
      });
    });
  });

  chrome.alarms.create('forgetStuff', {
    delayInMinutes: 1,
    periodInMinutes: 2,
  });

  // Trigger immediately on service worker wake-up
  forgetStuff();
  setTimeout(updateBadgeForTab, 200); // brief delay for storage to be ready

  // Chrome ignores an alpha-0 badge background and paints its own, so "a bare red
  // cross" cannot be a badge: the box always shows up. The locked state is drawn
  // into the action icon instead - the logo with a thick red X in the corner and
  // no badge at all.
  var baseIcon = null;
  var lockedIconCache = {};

  function makeCanvas(width, height) {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function loadBaseIcon() {
    if (baseIcon) return Promise.resolve(baseIcon);
    return fetch(chrome.runtime.getURL('assets/38x38.png'))
      .then(function (res) {
        return res.blob();
      })
      .then(function (blob) {
        return createImageBitmap(blob);
      })
      .then(function (bitmap) {
        baseIcon = bitmap;
        return bitmap;
      });
  }

  function strokeCross(ctx, left, top, right, bottom) {
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(right, bottom);
    ctx.moveTo(right, top);
    ctx.lineTo(left, bottom);
    ctx.stroke();
  }

  function lockedIconData(size) {
    if (lockedIconCache[size]) return Promise.resolve(lockedIconCache[size]);
    return loadBaseIcon().then(function (bitmap) {
      var canvas = makeCanvas(size, size);
      var ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(bitmap, 0, 0, size, size);

      // Bottom-right quadrant. A light halo under the red keeps the cross legible
      // on both a light and a dark toolbar.
      var inset = Math.round(size * 0.06);
      var box = Math.round(size * 0.62);
      var left = size - box + inset;
      var top = size - box + inset;
      var right = size - inset;
      var bottom = size - inset;

      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';

      ctx.lineWidth = Math.max(4, Math.round(size * 0.3));
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      strokeCross(ctx, left, top, right, bottom);

      ctx.lineWidth = Math.max(3, Math.round(size * 0.22));
      ctx.strokeStyle = '#e60012';
      strokeCross(ctx, left, top, right, bottom);

      var data = ctx.getImageData(0, 0, size, size);
      lockedIconCache[size] = data;
      return data;
    });
  }

  function applyLockedIcon(tabId) {
    Promise.all([lockedIconData(16), lockedIconData(32)])
      .then(function (images) {
        setIcon({ tabId: tabId, imageData: { 16: images[0], 32: images[1] } });
      })
      .catch(function () {});
  }

  /*
   * The "new password to save" badge for the flash: the logo with a green rounded
   * square and a thick white plus in the corner. Chrome's own badge text is drawn
   * in a fixed small font where "+" comes out as a thin, slightly off-centre
   * dash - neither a bolder glyph nor a larger one is available. Drawing it
   * ourselves uses the same corner as the lock icon and controls stroke weight.
   */
  var plusIconCache = {};

  function plusIconData(size) {
    if (plusIconCache[size]) return Promise.resolve(plusIconCache[size]);
    return loadBaseIcon().then(function (bitmap) {
      var canvas = makeCanvas(size, size);
      var ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(bitmap, 0, 0, size, size);

      var inset = Math.round(size * 0.06);
      var box = Math.round(size * 0.62);
      var x = size - box - inset;
      var y = size - box - inset;
      var radius = Math.round(box * 0.24);
      ctx.fillStyle = BADGE_FLASH_COLOR;
      ctx.beginPath();
      ctx.moveTo(x + radius, y);
      ctx.arcTo(x + box, y, x + box, y + box, radius);
      ctx.arcTo(x + box, y + box, x, y + box, radius);
      ctx.arcTo(x, y + box, x, y, radius);
      ctx.arcTo(x, y, x + box, y, radius);
      ctx.closePath();
      ctx.fill();

      var cx = x + box / 2;
      var cy = y + box / 2;
      var arm = box * 0.3;
      var thick = Math.max(2, Math.round(box * 0.2));
      ctx.fillStyle = 'rgba(255,255,255,0.96)';
      ctx.fillRect(cx - arm, cy - thick / 2, arm * 2, thick);
      ctx.fillRect(cx - thick / 2, cy - arm, thick, arm * 2);

      var data = ctx.getImageData(0, 0, size, size);
      plusIconCache[size] = data;
      return data;
    });
  }

  function applyPlusIcon(tabId) {
    Promise.all([plusIconData(16), plusIconData(32)])
      .then(function (images) {
        setIcon({ tabId: tabId, imageData: { 16: images[0], 32: images[1] } });
      })
      .catch(function () {});
  }

  function applyNormalIcon(tabId) {
    var manifest = chrome.runtime.getManifest();
    var action = manifest.action || manifest.browser_action || {};
    setIcon({ tabId: tabId, path: action.default_icon || 'assets/38x38.png' });
  }

  /* ------------------------------------------------------------ login capture */

  /*
   * After a login form is submitted the background is told which username and
   * password were used. It waits a beat (so a login that navigates is judged on
   * the page it lands on), compares against the vault, and if there is something
   * to offer - save a new entry, or update one whose password differs - it stores
   * that offer per tab and flashes the badge. Opening the popup shows the card.
   *
   * The offer only lives in session storage (memory), and only until 5 minutes
   * pass: it carries the plaintext password, so it must not outlive the moment.
   */
  var LOGIN_PENDING_KEY = 'loginPending';
  var LOGIN_PENDING_TTL_MS = 5 * 60 * 1000;
  var LOGIN_JUDGE_DELAY_MS = 800;
  var BADGE_FLASH_MS = 15000;
  var BADGE_FLASH_FRAME_MS = 500;
  var BADGE_FLASH_COLOR = '#2e9e4f';
  var badgeFlash = null; // { tabId, timer }

  function readLoginPending(callback) {
    chrome.storage.session.get(LOGIN_PENDING_KEY, function (items) {
      callback((items && items[LOGIN_PENDING_KEY]) || {});
    });
  }

  function writeLoginPending(map) {
    chrome.storage.session.set({ [LOGIN_PENDING_KEY]: map });
  }

  function setLoginPending(tabId, entry) {
    readLoginPending(function (map) {
      map[tabId] = entry;
      writeLoginPending(map);
    });
  }

  function dropLoginPending(tabId) {
    readLoginPending(function (map) {
      if (!map[tabId]) return;
      delete map[tabId];
      writeLoginPending(map);
    });
  }

  /*
   * The offer carries a plaintext password and only lives for LOGIN_PENDING_TTL_MS.
   * Its expiry used to be checked only when something read the offer (a new login
   * or opening the popup), so an offer nobody looked at stayed in session storage
   * until the browser closed. The periodic forgetStuff alarm sweeps expired
   * offers; a timer set at judge time is a first chance to do the same while the
   * worker happens to still be alive.
   */
  function expireLoginPending() {
    readLoginPending(function (map) {
      var now = Date.now();
      var changed = false;
      Object.keys(map).forEach(function (key) {
        var p = map[key];
        if (!p || now - (p.createdAt || 0) > LOGIN_PENDING_TTL_MS) {
          delete map[key];
          changed = true;
        }
      });
      if (changed) writeLoginPending(map);
    });
  }

  // The vault is locked (or another database is opened): an offer made against
  // the old session must not come back after unlocking, and its plaintext
  // password must not stay in storage. Drop every offer and stop a flash.
  function clearAllLoginPending() {
    stopBadgeFlash();
    chrome.storage.session.remove(LOGIN_PENDING_KEY);
  }

  function stopBadgeFlash() {
    if (!badgeFlash) return;
    clearInterval(badgeFlash.timer);
    badgeFlash = null;
  }

  /*
   * Flash the badge for fifteen seconds: green "+" alternating with the tab's own
   * number (or with an empty badge when there was no number to begin with), then
   * put the original back. updateBadgeForTab() steps aside while this runs.
   */
  function flashBadge(tabId, count) {
    stopBadgeFlash();
    var started = Date.now();
    var on = false;
    var state = { tabId: tabId, timer: 0 };
    badgeFlash = state;
    function tick() {
      if (badgeFlash !== state) return;
      if (Date.now() - started >= BADGE_FLASH_MS) {
        stopBadgeFlash();
        applyNormalIcon(tabId);
        if (count > 0) {
          setBadgeText({ text: String(count), tabId: tabId });
          setBadgeBackgroundColor({ color: '#4688F1', tabId: tabId });
        } else {
          setBadgeText({ text: '', tabId: tabId });
        }
        updateBadgeForTab();
        return;
      }
      on = !on;
      if (on) {
        // The plus is part of the icon (see plusIconData), so no badge text: the
        // two frames are "plus icon" and "normal icon + count badge".
        applyPlusIcon(tabId);
        setBadgeText({ text: '', tabId: tabId });
      } else if (count > 0) {
        applyNormalIcon(tabId);
        setBadgeText({ text: String(count), tabId: tabId });
        setBadgeBackgroundColor({ color: '#4688F1', tabId: tabId });
      } else {
        applyNormalIcon(tabId);
        setBadgeText({ text: '', tabId: tabId });
      }
    }
    tick();
    state.timer = setInterval(tick, BADGE_FLASH_FRAME_MS);
  }

  /*
   * Decide whether the login just submitted needs an offer. Rules, in order:
   *   - vault locked -> nothing to compare against, no offer
   *   - no entry for this username matches -> "save password?" (a URL match under
   *     another username is another account, not something to overwrite)
   *   - an entry of the same username has this password -> nothing to do
   *   - otherwise -> "update password?" for the best-ranked of that username's entries
   * Matching considers the tab URL and the submitting frame's URL alike.
   */
  function judgeLogin(tabId) {
    readLoginPending(function (map) {
      var draft = map[tabId];
      if (!draft) return;
      if (Date.now() - draft.createdAt > LOGIN_PENDING_TTL_MS) {
        dropLoginPending(tabId);
        return;
      }
      chrome.tabs.get(tabId, function (tab) {
        if (chrome.runtime.lastError || !tab || !tab.url) return;
        if (!/^https?:/i.test(tab.url)) return;
        // The content script runs in every frame and sends the URL of the frame
        // that submitted the form. A login form can live in a cross-origin iframe
        // (163 mail and friends), so that frame's URL has to take part in matching
        // alongside the tab's own - same idea as the popup's frameUrls list.
        var pageUrls = [tab.url];
        if (draft.url && /^https?:/i.test(draft.url) && pageUrls.indexOf(draft.url) < 0) {
          pageUrls.push(draft.url);
        }
        unlockedEntries()
          .then(function (entries) {
            if (!entries) {
              // Locked: nothing to compare against, and nothing to offer. Drop the
              // draft rather than leave it lying around in storage.
              dropLoginPending(tabId);
              return;
            }
            var levelOf = function (entry) {
              var bestLevel = 0;
              pageUrls.forEach(function (u) {
                var level = matchLevel(u, entry);
                if (level > bestLevel) bestLevel = level;
              });
              return bestLevel;
            };
            var matched = entries.filter(function (e) {
              return levelOf(e) > 0;
            });
            // Only an entry for this same username can be updated: a URL match under
            // a different username is another account (or an entry saved without a
            // username), and overwriting its password would be wrong. That login is
            // offered as a new entry instead.
            var sameUser = matched.filter(function (e) {
              return decryptProtectedField(e, 'userName') === draft.username;
            });
            var target = null;
            var best = 0;
            sameUser.forEach(function (e) {
              var level = levelOf(e);
              if (level > best) {
                best = level;
                target = e;
              }
            });
            // Already in the vault with this password: nothing to offer. The draft
            // must go too, or the popup would show it as a save offer (it has no
            // kind yet).
            if (target && decryptProtectedField(target, 'password') === draft.password) {
              dropLoginPending(tabId);
              return;
            }
            setLoginPending(tabId, {
              url: tab.url,
              origin: draft.origin || '',
              username: draft.username,
              password: draft.password,
              createdAt: draft.createdAt,
              count: matched.length,
              kind: target ? 'update' : 'save',
              entryId: target ? target.id : null,
              entryTitle: target ? target.title : '',
            });
            flashBadge(tabId, matched.length);
            setTimeout(expireLoginPending, LOGIN_PENDING_TTL_MS + 1000);
          })
          .catch(function () {});
      });
    });
  }

  chrome.tabs.onRemoved.addListener(function (tabId) {
    dropLoginPending(tabId);
    if (badgeFlash && badgeFlash.tabId === tabId) stopBadgeFlash();
  });

  // The badge answers one question at a glance: can this tab be filled, and with
  // how many entries. A locked vault is a red cross on the icon - it is the state
  // the user has to act on, so it must not look like "no matches" (an empty badge).
  var updateBadgeForTab = function() {
    chrome.tabs.query({active: true, currentWindow: true}, function(tabs) {
      if (!tabs || tabs.length === 0) return;
      var tab = tabs[0];
      // A flashing badge belongs to the flash until it is done; writing the
      // normal count here would cut it short.
      if (badgeFlash && badgeFlash.tabId === tab.id) return;
      if (!tab || !tab.url || !tab.url.startsWith('http')) {
        if (tab) {
          applyNormalIcon(tab.id);
          setBadgeText({ text: '', tabId: tab.id });
        }
        return;
      }
      // The popup ranks against the tab plus its credential-bearing frames, so the
      // badge has to use the same list or the two disagree (a login form inside an
      // iframe used to show a match in the popup with a blank badge).
      Promise.all([unlockedEntries(), pageUrlsForTab(tab)]).then(function(results) {
        var entries = results[0];
        var pageUrls = results[1] || [tab.url];
        if (!entries) {
          lockBadgeOnTab(tab.id);
          return;
        }
        var count = entriesForPage(entries, pageUrls).length;
        if (count > 0) {
          applyNormalIcon(tab.id);
          setBadgeText({ text: String(count), tabId: tab.id });
          // No text colour: Chrome picks the one with the better contrast against
          // the blue, which is what it did before this badge work existed.
          setBadgeBackgroundColor({ color: '#4688F1', tabId: tab.id });
        } else {
          applyNormalIcon(tab.id);
          setBadgeText({ text: '', tabId: tab.id });
        }
      }).catch(function() {});
    });
  };

  function lockBadgeOnTab(tabId) {
    setBadgeText({ text: '', tabId: tabId });
    applyLockedIcon(tabId);
  }

  // Locking affects every tab at once, so stamp the cross on all of them instead
  // of waiting for each one to be activated.
  function lockBadgeOnAllTabs() {
    chrome.tabs.query({}, function(tabs) {
      (tabs || []).forEach(function(tab) {
        if (tab.url && tab.url.startsWith('http')) lockBadgeOnTab(tab.id);
      });
    });
  }

  chrome.tabs.onActivated.addListener(updateBadgeForTab);
  chrome.tabs.onUpdated.addListener(function(tabId, changeInfo) {
    if (changeInfo.status === 'complete') updateBadgeForTab();
  });

  chrome.alarms.onAlarm.addListener(function (alarm) {
    // 'clearClipboard' is the one-shot alarm scheduled with each clipboard copy;
    // it runs the same sweep so the expiry is applied at the moment the user
    // chose instead of at the next two-minute tick.
    if (alarm.name == 'forgetStuff' || alarm.name == 'clearClipboard') {
        forgetStuff();
        updateBadgeForTab();
        return;
    }
  });

  // forgetStuff has four triggers (the top-level call on service-worker start, the
  // alarm, onStartup and a port message) and they overlap: waking the worker for
  // the alarm also runs the top-level call. Without this guard each concurrent run
  // re-read the same expired key before clearForgetTimes had landed, so one expiry
  // fired one "Clipboard cleared" notification per run.
  var forgetInFlight = false;

  function forgetStuff() {
    if (forgetInFlight) return;
    forgetInFlight = true;
    console.log('Alarm Handler -- Check if we should clear Cache --', new Date());
    // Drop offers whose 5 minutes are up even if nobody opened the popup to notice.
    expireLoginPending();
    chrome.storage.local.get('rememberPeriod', function(items) {
      if (items.rememberPeriod === -2) {
        console.log('[forgetStuff] Forever mode, restoring cache from local');
        localMemory.getData('secureCache.entries').then(function(raw) {
          if (raw) {
            var entries = localMemory.deserialize(raw);
            if (entries && entries.length > 0) {
              protectedMemory.setData('secureCache.entries', entries);
            }
          }
        }).catch(function() {});
      } else {
        // The vault is locked now: stamp the cross instead of leaving the last
        // match count (or a blank badge) behind on every tab.
        clearAllLoginPending();
        protectedMemory
          .clearData('secureCache.entries')
          .then(function () {
            lockBadgeOnAllTabs();
          })
          .catch(function () {});
      }
    });
    settings.getAllForgetTimes().then(function (allTimes) {
      var now = Date.now();
      var forgotten = [];
      for (var key in allTimes) {
        // If the time has passed but is still positive...
        if (allTimes[key] < now && allTimes[key] > 0) {
          forgotten.push(key);
        }
      }
      if (!forgotten.length) return;

      // Claim the expired keys *before* acting. clearForgetTimes is a read-modify-
      // write on storage, so a second run starting in the same tick would still see
      // them and repeat every action below.
      return settings
        .clearForgetTimes(forgotten)
        .catch(function () {})
        .then(function () {
          forgotten.forEach(function (key) {
            switch (key) {
              case 'clearClipboard':
                clearClipboard();
                // "Clipboard cleared" is a clipboard event, not a password
                // expiration: gating it on 'expiration' hid it from anyone who
                // left the password-expiration toggle off.
                pushNotification(i18n.t('Clipboard cleared'), 'clipboard', 5);
                break;
              default:
                if (key.indexOf('password') >= 0) {
                  forgetPassword().then(() => {
                    pushNotification(i18n.t('Remember password expired'), 'expiration');
                  });
                } else {
                  console.error("I don't know what to do with key", key);
                }
            }
          });
        });
    }).catch(function (e) {
      console.warn('[forgetStuff] failed:', e);
    }).then(function () {
      forgetInFlight = false;
    });
  }

  function clearClipboard() {
    // Best-effort only: every failure below is swallowed so the expiry timer
    // and its notifications are never affected.
    console.info('Clearing clipboard');

    // Chrome MV3: the service worker has no DOM, so delegate to an offscreen
    // document. https://developer.chrome.com/docs/extensions/reference/api/offscreen
    if (chrome.offscreen && typeof chrome.offscreen.createDocument === 'function') {
      return clearClipboardOffscreen();
    }

    // Firefox MV2: the background is a page, so clear it directly.
    emptyClipboardWithDom();
  }

  function emptyClipboardWithDom() {
    try {
      var textarea = document.createElement('textarea');
      // Same as the offscreen path: an empty selection makes the copy command a
      // no-op, so copy a single space to actually replace the clipboard.
      textarea.value = ' ';
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    } catch (e) {
      console.warn('[clearClipboard] Could not clear clipboard:', e);
    }
  }

  function clearClipboardOffscreen() {
    var created = false;

    function close() {
      if (!created) return Promise.resolve();
      try {
        return chrome.offscreen.closeDocument().catch(function () {});
      } catch (e) {
        return Promise.resolve();
      }
    }

    var ensureDocument = function () {
      if (typeof chrome.offscreen.hasDocument === 'function') {
        return chrome.offscreen.hasDocument().then(function (exists) {
          return exists;
        });
      }
      // hasDocument() is unavailable before Chrome 116; just try to create it.
      return Promise.resolve(false);
    };

    // The offscreen document may not have registered its onMessage listener the
    // instant createDocument() resolves, so retry a few times before giving up.
    function sendClearMessage(attempt) {
      return chrome.runtime.sendMessage({ m: 'clearClipboard' }).catch(function (e) {
        if (attempt >= 3) throw e;
        return new Promise(function (resolve) {
          setTimeout(resolve, 150);
        }).then(function () {
          return sendClearMessage(attempt + 1);
        });
      });
    }

    return ensureDocument()
      .then(function (exists) {
        if (exists) return;
        return chrome.offscreen
          .createDocument({
            url: 'offscreen.html',
            reasons: ['CLIPBOARD'],
            justification: 'Clear the clipboard after the configured expiry interval',
          })
          .then(function () {
            created = true;
          })
          .catch(function () {
            // "Only a single offscreen document may be created" means one
            // already exists, which is fine for our purposes.
          });
      })
      .then(function () {
        return sendClearMessage(0);
      })
      .catch(function (e) {
        console.warn('[clearClipboard] Offscreen clear failed:', e);
      })
      .then(close, close);
  }

  function forgetPassword() {
    // The cache key belongs to settings: a database is stored under its cacheId,
    // not just its title, so composing the key here would drift.
    return settings.getCurrentMasterPasswordCacheKey().then(protectedMemory.clearData);
  }

  // The local-AI bridge: the extension dials out to the MCP bridge's loopback
  // WebSocket and serves the read-only protocol on it. Off unless the user
  // switches it on in the External Access settings.
  extAccess.ensureSchema().then(function () {
    extBridge = startExtBridge({
      extAccess: extAccess,
      getEntries: unlockedEntries,
      decrypt: decryptProtectedField,
      version: chrome.runtime.getManifest().version,
    });
  });
}

const settings = new Settings();
const protectedMemory = new ProtectedMemory('session');
const localMemory = new ProtectedMemory('local');

Background(protectedMemory, localMemory, settings);
