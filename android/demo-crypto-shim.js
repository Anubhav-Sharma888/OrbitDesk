// Browser-safe shim for `node:crypto` used ONLY when bundling the offline
// sample-data demo workspace into the standalone Android WebView asset.
export function randomUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'demo-' + Math.random().toString(16).slice(2) + '-' + Date.now().toString(16);
}

export function createHash() {
  let buf = '';
  return {
    update(chunk) {
      buf += String(chunk);
      return this;
    },
    digest() {
      const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0x9e3779b1];
      return seeds
        .map((seed, idx) => {
          let h = seed >>> 0;
          for (let i = 0; i < buf.length; i++) {
            h ^= buf.charCodeAt(i);
            h = Math.imul(h, 0x01000193 + idx * 2) >>> 0;
          }
          return h.toString(16).padStart(8, '0');
        })
        .join('');
    },
  };
}
