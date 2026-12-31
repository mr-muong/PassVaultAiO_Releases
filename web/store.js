// Small key/value store in IndexedDB for the web version (see browser.dart).
// Holds only the encrypted vault file and settings.
(() => {
  let db;
  const open = () => (db ??= new Promise((ok, no) => {
    const r = indexedDB.open('passvault', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { db = undefined; no(r.error); };
  }));
  const run = async (mode, body) => {
    const d = await open();
    return new Promise((ok, no) => {
      const tx = d.transaction('kv', mode);
      const req = body(tx.objectStore('kv'));
      tx.oncomplete = () => ok(req ? req.result : undefined);
      tx.onerror = tx.onabort = () => no(tx.error);
    });
  };
  window.pvStore = {
    get: (key) => run('readonly', (s) => s.get(key)),
    // All or nothing: the entries of one call are written together.
    put: (entries) => run('readwrite', (s) => { for (const [k, v] of entries) s.put(v, k); }),
    remove: (prefix) => run('readwrite', (s) => {
      s.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    }),
    persist: async () => { try { await navigator.storage?.persist?.(); } catch { /* optional */ } },
  };
})();
