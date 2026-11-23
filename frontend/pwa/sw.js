/* NWEB service worker：网页推送 ＋ 应用壳离线可开。
   - push：后端（push.mjs）发来的 payload 是 {kind, title, body, url, tag, ts}，照着显示一条系统通知；
   - notificationclick：打开通知里的地址（只认本站的路径，别的一律回首页）；已经开着的 NWEB 窗口优先复用。
   - fetch：只管「打开页面」（导航请求，以及 / 和 /index.html）：先走网络，成功就把这份 index.html 存进缓存 nweb-shell-v1；
     网络失败（离线）才用缓存里的那份。/api/ 和其他资源一律不经过这里（照片、套图的离线数据由页面自己从 Cache Storage 取）。
     先走网络，所以联网时永远拿到新版页面；sw.js 本身由后端 no-store 提供，浏览器每次打开都会检查更新，新版立即接管（skipWaiting + claim）。
   /nview/ 下是 NView 外壳（另一个应用），一律不经过这里。
   由 NWEB 后端从 NWEB_WEB_DIR 提供（/sw.js，static.mjs 给它 no-store 和 Service-Worker-Allowed: /），真实模式的页面启动时注册，作用域 /。 */
const SHELL = "nweb-shell-v1";
self.addEventListener("install", (e) => {
  // 第一次安装时把应用壳先存一份（注册它的那次打开页面没经过 service worker）
  e.waitUntil(caches.open(SHELL).then((c) => fetch(new Request("/", { cache: "no-store", credentials: "same-origin" }))
    .then((r) => (r.ok && r.type === "basic" && /text\/html/.test(r.headers.get("content-type") || "") ? c.put("/index.html", r) : null))).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => /^nweb-shell-/.test(k) && k !== SHELL).map((k) => caches.delete(k))))
  .catch(() => {}).then(() => self.clients.claim())));

self.addEventListener("fetch", (e) => {
  const r = e.request;
  if (r.method !== "GET") return;
  let u; try { u = new URL(r.url); } catch (_) { return; }
  if (u.origin !== self.location.origin || u.pathname.startsWith("/api/")) return;
  if (u.pathname === "/nview" || u.pathname.startsWith("/nview/")) return;   // NView 外壳有自己的 service worker（作用域 /nview/），这里不碰，免得把它的页面当成应用壳存起来
  const shell = r.mode === "navigate" || u.pathname === "/" || u.pathname === "/index.html";
  if (!shell) return;
  e.respondWith(fetch(r).then((res) => {
    if (res.ok && res.type === "basic" && /text\/html/.test(res.headers.get("content-type") || "")) {
      const cp = res.clone(); caches.open(SHELL).then((c) => c.put("/index.html", cp)).catch(() => {});
    }
    return res;
  }, () => caches.open(SHELL).then((c) => c.match("/index.html")).then((m) => m || Response.error())));
});

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : "" }; }
  const title = typeof d.title === "string" && d.title ? d.title : "NWEB";
  const opts = {
    body: typeof d.body === "string" ? d.body : "",
    tag: typeof d.tag === "string" && d.tag ? d.tag : undefined,
    data: { url: typeof d.url === "string" ? d.url : "/" },
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    timestamp: typeof d.ts === "number" ? d.ts : Date.now(),
  };
  // 告诉开着的 NWEB 页面「有新推送」：动态类的推送让页面去刷新收件箱的未读状态（页面不轮询）；
  // 测试推送带 testId（页面发的「确认能收到」），原样带回去，页面据此判定这台设备确实收到了
  const tell = self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then((ws) => ws.forEach((w) => { try { w.postMessage({ nweb: "push", kind: typeof d.kind === "string" ? d.kind : "", testId: typeof d.testId === "string" ? d.testId : undefined }); } catch (_) {} }))
    .catch(() => {});
  e.waitUntil(Promise.all([self.registration.showNotification(title, opts), tell]));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  let url = "/";
  try {
    const u = new URL((e.notification.data && e.notification.data.url) || "/", self.location.origin);
    if (u.origin === self.location.origin) url = u.pathname + u.search + u.hash;   // 只打开本站地址
  } catch (_) {}
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin !== self.location.origin) continue;
      try { if ("navigate" in w) await w.navigate(url); } catch (_) {}
      return w.focus();
    }
    return self.clients.openWindow(url);
  })());
});
