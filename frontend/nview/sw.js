/* NView service worker（作用域 /nview/）：只为「能装成 PWA、离线也能打开外壳」。
   页面本身先走网络，成功就存一份；离线时用存的那份。被测页面（iframe 里）不归这里管。 */
const C = "nview-shell-v1";
self.addEventListener("install", (e) => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => /^nview-shell-/.test(k) && k !== C).map((k) => caches.delete(k)))).catch(() => {}).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const r = e.request;
  if (r.method !== "GET" || r.mode !== "navigate") return;
  const scope = new URL(self.registration.scope);
  const u = new URL(r.url);
  if (u.origin !== scope.origin || !u.pathname.startsWith(scope.pathname)) return;
  const key = scope.pathname;   // 外壳只有一页
  e.respondWith(fetch(r).then((res) => {
    if (res.ok && res.type === "basic" && /text\/html/.test(res.headers.get("content-type") || "")) { const cp = res.clone(); caches.open(C).then((c) => c.put(key, cp)).catch(() => {}); }
    return res;
  }, () => caches.open(C).then((c) => c.match(key)).then((m) => m || Response.error())));
});
