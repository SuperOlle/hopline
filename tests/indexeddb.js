"use strict";

// In-memory IndexedDB subset used by the device-key tests.
function indexedDbFixture(databases) {
  return {
    open(name) {
      const request = {};
      queueMicrotask(() => {
        let records = databases.get(name), absent = !records, aborted = false;
        records ??= new Map();
        request.result = {
          createObjectStore() { databases.set(name, records); },
          close() {},
          transaction() {
            const tx = { abort() { aborted = true; tx.onabort(); } };
            const writes = [];
            const store = {
              get(id) {
                const lookup = {};
                queueMicrotask(() => {
                  lookup.result = records.get(id);
                  lookup.onsuccess?.();
                });
                return lookup;
              },
              put(value, id) { writes.push(() => records.set(id, structuredClone(value))); },
              delete(id) { writes.push(() => records.delete(id)); }
            };
            tx.objectStore = () => store;
            queueMicrotask(() => queueMicrotask(() => {
              if (aborted) return;
              writes.forEach(write => write());
              tx.oncomplete();
            }));
            return tx;
          }
        };
        request.transaction = { abort() { aborted = true; } };
        if (absent) request.onupgradeneeded();
        if (aborted) request.onerror();
        else request.onsuccess();
      });
      return request;
    }
  };
}

module.exports = indexedDbFixture;
