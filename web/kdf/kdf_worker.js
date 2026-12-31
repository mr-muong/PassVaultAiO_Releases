// Argon2id for the web version, off the page's main thread.
// argon2.umd.min.js: hash-wasm 4.13.0 (MIT, see LICENSE-hash-wasm.txt),
// copied unchanged so that nothing is loaded from another site.
importScripts('argon2.umd.min.js');

self.onmessage = async (e) => {
  const r = e.data;
  try {
    const key = await self.hashwasm.argon2id({
      password: r.password,
      salt: r.salt,
      memorySize: r.memoryKiB,
      iterations: r.iterations,
      parallelism: r.parallelism,
      hashLength: r.keyLength,
      outputType: 'binary',
    });
    self.postMessage({ key });
  } catch (err) {
    self.postMessage({ error: String((err && err.message) || err) });
  } finally {
    r.password.fill(0);
  }
};
