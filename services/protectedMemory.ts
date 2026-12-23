'use strict';

/**
 * Storage in storage.session or storage.local, just not in the clear.
 * contents in a casual scan of RAM.  Does not prevent an attacker with direct
 * access to the code from reading the contents. Kind of performative, TBH.
 */

import * as Base64 from 'base64-arraybuffer';
import browser from 'webextension-polyfill';

function ProtectedMemory(storageType: 'session' | 'local' = 'session') {
  var storage = storageType === 'local' ? browser.storage.local : browser.storage.session;
  var my = {
    getData: getData,
    setData: setData,
    clearData: clearData,
    serialize: serialize,
    deserialize: deserialize,
    hydrate: deserialize,
  };

  // Static initialization vector. Again, the point is to prevent casual scanning.
  var AES = {
    name: 'AES-CBC',
    iv: new Uint8Array([151, 130, 214, 18, 4, 148, 135, 72, 253, 242, 1, 203, 18, 45, 45, 180]),
  };

  // One in-flight key lookup/creation at a time. Without this, two concurrent
  // callers that both find no __key__ each generate a key and each store it — the
  // later storage.set wins, and whatever was encrypted with the losing key can
  // never be decrypted again. Firefox hit it when "remember forever" was chosen:
  // cacheMasterPassword() and showResults() both write `local` memory at the same
  // moment, and the remembered master password became undecryptable ->
  // "Session expired. Please re-unlock the database." on the next edit/save.
  var cryptoKeyPromise = null;

  function getCryptoKey() {
    if (!cryptoKeyPromise) {
      cryptoKeyPromise = loadOrCreateCryptoKey().finally(function () {
        cryptoKeyPromise = null;
      });
    }
    return cryptoKeyPromise;
  }

  async function loadOrCreateCryptoKey() {
    const key = (await storage.get('__key__'))['__key__'];
    if (key === undefined) {
      const newKey = await globalThis.crypto.subtle.generateKey(
        {
          name: AES.name,
          length: 256,
        },
        true,
        ['encrypt', 'decrypt']
      );
      const exported = await globalThis.crypto.subtle.exportKey('raw', newKey);
      const serialized = serialize(exported);
      await storage.set({ __key__: serialized });
      console.log('Generated protected memory key');
      return newKey;
    }
    const deSerialized = deserialize(key);
    const cryptoKey = await globalThis.crypto.subtle.importKey('raw', deSerialized, AES.name, false, [
      'encrypt',
      'decrypt',
    ]);
    return cryptoKey;
  }

  async function getData(key: string) {
    var encData = (await storage.get(key))[key];
    if (encData === undefined || typeof encData !== 'string') {
      console.log('Cache miss for ' + key);
      return Promise.resolve(undefined);
    }
    console.log('Cache hit for ' + key);
    return getCryptoKey()
      .then((cryptoKey) => {
        var encBytes = Base64.decode(encData);
        return globalThis.crypto.subtle.decrypt(AES, cryptoKey, encBytes);
      })
      .then(function (data) {
        var decoder = new TextDecoder();
        var decoded = decoder.decode(new Uint8Array(data));
        var parsed = JSON.parse(decoded);
        return dePrepData(parsed);
      });
  }

  function setData(key: string, data: any) {
    console.log('Set cache for ' + key);
    var preppedData = prepData(data);
    var encoder = new TextEncoder();
    var dataBytes = encoder.encode(JSON.stringify(preppedData));
    return getCryptoKey()
      .then((cryptoKey) => {
        return globalThis.crypto.subtle.encrypt(AES, cryptoKey, dataBytes);
      })
      .then(function (encData) {
        var dataString = Base64.encode(encData);
        return storage.set({ [key]: dataString });
      });
  }

  function clearData(key: string) {
    console.log('Clear protected memory.');
    if (key !== undefined) {
      return storage.remove(key);
    } else {
      return storage.clear();
    }
  }

  function serialize(data: any) {
    var preppedData = prepData(data);
    var encoder = new TextEncoder();
    var dataBytes = encoder.encode(JSON.stringify(preppedData));
    return Base64.encode(dataBytes);
  }

  function deserialize(serializedData: string) {
    if (serializedData === undefined || typeof serializedData !== 'string' || serializedData === '')
      return undefined;

    var dataBytes = Base64.decode(serializedData);
    var decoder = new TextDecoder();
    var decoded = decoder.decode(new Uint8Array(dataBytes));
    var parsed = JSON.parse(decoded);
    return dePrepData(parsed);
  }

  /**
   * Prep data for serializing by converting ArrayBuffer properties to base64 properties
   * Also makes a deep copy, so what is returned is not the original.
   */
  var randomString = 'Ựៅ'; // Base64.encode(crypto.getRandomValues(new Uint8Array(4)));
  function prepData(data: any) {
    if (data === null || data === undefined || typeof data !== 'object') return data;

    if (data.constructor == ArrayBuffer || data.constructor == Uint8Array) {
      return randomString + Base64.encode(data);
    } else if (data.constructor == Array) {
      var newArray = new Array(data.length);
      for (var i = 0; i < data.length; i++) {
        newArray[i] = prepData(data[i]);
      }
      return newArray;
    } else {
      var newObject: Record<string, unknown> = {};
      for (var prop in data) {
        newObject[prop] = prepData(data[prop]);
      }
      return newObject;
    }
  }

  function dePrepData(data: any) {
    if (
      data === null ||
      data === undefined ||
      (typeof data !== 'object' && typeof data !== 'string')
    )
      return data;

    if (typeof data === 'string') {
      if (data.indexOf(randomString) == 0) {
        data = data.slice(randomString.length);
        return new Uint8Array(Base64.decode(data));
      } else {
        return data;
      }
    } else if (data.constructor == Array) {
      for (var i = 0; i < data.length; i++) {
        data[i] = dePrepData(data[i]);
      }
    } else {
      for (var prop in data) {
        data[prop] = dePrepData(data[prop]);
      }
    }

    return data;
  }

  return my;
}

export { ProtectedMemory };
