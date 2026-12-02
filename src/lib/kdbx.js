'use strict';

/*
 * kdbxweb plumbing shared by the popup and the settings page.
 *
 * The Argon2 implementation has to be registered on kdbxweb's CryptoEngine before
 * any KDBX4 database is opened *or created*. It used to live inside
 * keepassService; the settings page now creates databases as well, and it must not
 * pull in the whole service just to get this side effect.
 */

import * as kdbxweb from 'kdbxweb';
import argon2 from 'argon2-browser/dist/argon2-bundled.min.js';
import * as Base64 from 'base64-arraybuffer';

/*
 * Argon2 takes seconds and blocks the thread it runs on: on the popup's main thread it
 * froze the popup while a database was opened or saved (e.g. opening or saving an
 * entry). Run it in a worker; where none can be started, in place as before.
 */
let worker = null;
let workerFailed = false;
let lastCallId = 0;
const calls = new Map();

function hashInWorker(params) {
  return new Promise((resolve, reject) => {
    if (workerFailed || typeof Worker === 'undefined') throw new Error('no worker');
    if (!worker) {
      worker = new Worker(new URL('./argon2.worker.js', import.meta.url));
      worker.onmessage = (e) => {
        const call = calls.get(e.data.id);
        calls.delete(e.data.id);
        if (!call) return;
        if (e.data.error) call.reject(new Error(e.data.error));
        else call.resolve(e.data);
      };
      worker.onerror = () => {
        workerFailed = true;
        calls.forEach((call) => call.reject(new Error('argon2 worker failed')));
        calls.clear();
      };
    }
    const id = ++lastCallId;
    calls.set(id, { resolve, reject });
    worker.postMessage({ id, params });
  });
}

/*
 * Optional store of Argon2 results, set by keepassService (useArgon2Cache() there):
 * opening a file version whose key was derived before then skips the derivation.
 */
let argon2Cache = null;
export function setArgon2Cache(cache) {
  argon2Cache = cache;
}

kdbxweb.CryptoEngine.setArgon2Impl(
  (password, salt, memory, iterations, length, parallelism, type, version) => {
    console.log('Using argon2 implementation', version);
    const params = {
      pass: new Uint8Array(password),
      salt: new Uint8Array(salt),
      time: iterations,
      mem: memory,
      hashLen: length,
      parallelism,
      type,
      version,
    };
    const cache = argon2Cache;
    const id = [
      Base64.encode(params.salt.buffer),
      memory,
      iterations,
      length,
      parallelism,
      type,
      version,
    ].join(':');
    const pass = params.pass.slice(); // kdbxweb zeroes its buffers once it has the result
    return (cache ? cache.get(id, pass) : Promise.resolve(null))
      .catch(() => null)
      .then((cached) => {
        if (cached) return cached;
        return hashInWorker(params)
          .catch(() => argon2.hash(params))
          .then((v) => {
            if (cache) cache.set(id, pass, v.hash.slice()).catch(() => {});
            return v.hash;
          });
      });
  }
);

/*
 * Credentials from a password and an optional managed key file.
 *
 * Mirrors keepassService.getMasterKey(): an empty password together with a key
 * file means "no password", which kdbxweb expresses as a null password. The
 * key-file bytes are stored base64-encoded in the settings.
 */
export function credentialsFromPassword(password, keyFileInfo) {
  const hasKeyFile = !!(keyFileInfo && keyFileInfo.encodedKey);
  const protectedPassword =
    password === '' && hasKeyFile
      ? null
      : kdbxweb.ProtectedValue.fromString(typeof password === 'string' ? password : '');
  const fileKey = hasKeyFile ? Base64.decode(keyFileInfo.encodedKey) : null;
  return new kdbxweb.Credentials(protectedPassword, fileKey);
}

/**
 * Creates an empty KDBX4 database (kdbxweb's default parameters: Argon2d, AES,
 * gzip) with one group and one example entry in it, and returns the saved bytes.
 */
export async function createDatabase(name, credentials) {
  const db = kdbxweb.Kdbx.create(credentials, name);
  const group = db.createGroup(db.getDefaultGroup(), 'Default');
  const entry = db.createEntry(group);
  entry.fields.set('Title', 'Example');
  entry.fields.set('UserName', 'user@example.com');
  entry.fields.set('URL', 'https://example.com');
  entry.fields.set('Password', kdbxweb.ProtectedValue.fromString('example-password'));
  return db.save();
}

export function loadDatabase(bytes, credentials) {
  return kdbxweb.Kdbx.load(bytes, credentials);
}

/**
 * Re-encrypts the database with new credentials. kdbxweb's save() uses
 * `db.credentials`, so assigning them here is what changes the master key; the
 * KDF parameters of the file are preserved.
 */
export function saveWithCredentials(db, credentials) {
  db.credentials = credentials;
  return db.save();
}

export { kdbxweb };
