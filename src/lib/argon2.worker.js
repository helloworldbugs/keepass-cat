'use strict';

// Argon2 for kdbxweb, off the page's main thread (see kdbx.js).
import argon2 from 'argon2-browser/dist/argon2-bundled.min.js';

self.onmessage = function (e) {
  argon2.hash(e.data.params).then(
    (v) => self.postMessage({ id: e.data.id, hash: v.hash }),
    (err) => self.postMessage({ id: e.data.id, error: String((err && err.message) || err) })
  );
};
