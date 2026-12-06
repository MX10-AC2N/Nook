---
type: architectural
scope: global
domain: nook.frontend.sodium-lazy-load
tags: [nook, coder, 2026-12-06, dt-01, libsodium, lazy-load]
statement: "DT-01: the global layout never loads libsodium; it is fetched lazily by ensureSodium() (crypto.ts/e2ee.ts) at the first crypto operation and preloaded only on the chat route (chat/+layout.svelte preloadSodium) — verified in the Vite build manifest: no route has the libsodium chunk in its static import closure."
---
