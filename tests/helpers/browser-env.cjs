const assert = require('node:assert/strict');

// IndexedDB mínimo em memória: só o que database.js usa (um store chave/valor).
function fakeIndexedDB({ initialVersion = 0, blockUpgrade = false } = {}) {
  const data = new Map();
  let failWrites = false;
  let version = initialVersion;
  let finishUpgrade;
  let closed = 0;
  const later = fn => setTimeout(fn, 0);
  const conn = {
    close() { closed++; },
    createObjectStore() { assert.equal(version, 0); },
    transaction() {
      const tx = {};
      const req = fn => {
        const request = {};
        later(() => { request.result = fn(); later(() => tx.oncomplete && tx.oncomplete()); });
        return request;
      };
      tx.objectStore = () => ({
        get: key => req(() => data.get(key)),
        put: (value, key) => {
          if (failWrites) {
            later(() => tx.onabort());
            return {};
          }
          return req(() => { data.set(key, value.slice()); return key; });
        },
        delete: key => req(() => { data.delete(key); })
      });
      return tx;
    }
  };
  return {
    data,
    get version() { return version; },
    get closed() { return closed; },
    unblockUpgrade() { blockUpgrade = false; finishUpgrade(); },
    setFailWrites(value) { failWrites = value; },
    open(_name, targetVersion) {
      const request = {};
      const finish = () => {
        request.result = conn;
        if (targetVersion > version) {
          request.onupgradeneeded?.({ oldVersion: version });
          version = targetVersion;
        }
        request.onsuccess();
      };
      later(() => {
        if (targetVersion < version) {
          request.error = new DOMException('Database version is newer', 'VersionError');
          request.onerror();
        } else if (targetVersion > version && blockUpgrade) {
          finishUpgrade = finish;
          request.onblocked();
        } else {
          finish();
        }
      });
      return request;
    }
  };
}

// Web Locks mínimo: concede o lock por origem (ifAvailable) e o libera no fim.
function originLocks() {
  const held = new Set();
  return {
    async request(name, options, callback) {
      assert.equal(options.ifAvailable, true);
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({ name }); }
      finally { held.delete(name); }
    }
  };
}

module.exports = { fakeIndexedDB, originLocks };
