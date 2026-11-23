/* NWEB 原生控件桥（约定 31，src/nweb-backend/docs/31-iOS原生控件桥-接口约定.md）的模拟外壳。
   用法：作为浏览器的 init script（Playwright add_init_script / page.addInitScript）在页面脚本之前注入；
   本地演示页（out/web/index.html 或 out/nweb.html，离线演示数据）和联调时都可复用。
   地址参数：
     ncshell=iphone | duo | duol | duoin   形态（默认 iphone）；duol＝Duo 外屏分屏左窗（系统列在左）
     nccaps=0                               不报 caps.chrome（当旧外壳 build 4）
     ncminor=1                              报 v1.1（caps.chrome.minor=1，带 placement/edge）
     ncrender=back,tabs                     只“接管”列出的 id（测“只隐藏回执里列出的”）；不写＝声明里的全部
   页面里：
     __NCSHELL.calls                        收到的全部 NWEB_NATIVE_CALL（[type, payload]）
     __NCSHELL.sets                         收到的 chrome.set 声明
     __NCSHELL.last()                       最近一次声明
     __NCSHELL.tap(id, extra)               回发 chrome.tap（标签：tap("tab", {tab:"photos"})）
     __NCSHELL.layout(insets)               回发 chrome.layout（rendered 用最近一次回执） */
(function () {
  var q = new URLSearchParams(location.search);
  var kind = q.get("ncshell") || "iphone";
  var P = {
    iphone: { w: 402, h: 874, safe: { top: 62, right: 0, bottom: 34, left: 0 }, column: null, duo: false, placement: "bars", edge: null },
    duo: { w: 466, h: 678, safe: { top: 0, right: 84, bottom: 34, left: 0 }, column: { side: "right", width: 84 }, duo: true, placement: "verticalBar", edge: "right" },
    duol: { w: 466, h: 678, safe: { top: 0, right: 0, bottom: 34, left: 84 }, column: { side: "left", width: 84 }, duo: true, placement: "verticalBar", edge: "left" },
    duoin: { w: 951, h: 669, safe: { top: 0, right: 84, bottom: 21, left: 0 }, column: { side: "right", width: 84 }, duo: true, placement: "verticalBar", edge: "right" }
  }[kind] || null;
  if (!P) return;
  var caps = q.get("nccaps") === "0" ? {} : { chrome: { version: 1 } };
  if (caps.chrome && q.get("ncminor") === "1") { caps.chrome.minor = 1; caps.chrome.placement = P.placement; caps.chrome.edge = P.edge; }   // 约定 v1.1 §8.4
  var only = q.get("ncrender") ? q.get("ncrender").split(",") : null;
  window.NWEB_NATIVE = {
    platform: "ios", shell: "mock", channel: "test", idiom: "phone", duo: P.duo, column: P.column,
    screen: { w: P.w, h: P.h }, window: { w: P.w, h: P.h }, view: { w: P.w, h: P.h }, safe: P.safe, scale: 3,
    online: true, offline: false, demo: true, caps: caps
  };
  function sim() {
    var r = document.documentElement, s = P.safe;
    r.style.setProperty("--sim-t", s.top + "px"); r.style.setProperty("--sim-r", s.right + "px");
    r.style.setProperty("--sim-b", s.bottom + "px"); r.style.setProperty("--sim-l", s.left + "px");
  }
  if (document.documentElement) sim(); else document.addEventListener("readystatechange", sim, { once: true });
  var S = window.__NCSHELL = { calls: [], sets: [], receipts: [], kind: kind };
  var cp = function (x) { return JSON.parse(JSON.stringify(x == null ? null : x)); };
  function receipt(d) {
    if (!d) return { rendered: [] };
    var ids = [];
    if (d.nav) ids.push(d.nav.id);
    (d.items || []).forEach(function (x) { ids.push(x.id); });
    if (d.tabs) ids.push("tabs");
    if (only) ids = ids.filter(function (id) { return only.indexOf(id) >= 0; });
    return { rendered: ids, placement: P.placement, edge: P.edge, overflow: [] };
  }
  window.NWEB_NATIVE_CALL = function (type, payload) {
    S.calls.push([type, cp(payload)]);
    return new Promise(function (resolve) {
      setTimeout(function () {
        var r = {};
        if (type === "chrome.set") { S.sets.push(cp(payload)); r = receipt(payload); S.receipts.push(r); }
        else if (type === "chrome.clear") r = { rendered: [] };
        resolve(r);
      }, 5);
    });
  };
  function emit(type, payload) { dispatchEvent(new CustomEvent("nwebnative", { detail: { type: type, payload: payload } })); }
  S.last = function () { return S.sets[S.sets.length - 1] || null; };
  S.tap = function (id, extra) { var p = { id: id }; for (var k in extra || {}) p[k] = extra[k]; emit("chrome.tap", p); };
  S.layout = function (insets) {
    var r = S.receipts[S.receipts.length - 1] || { rendered: [] };
    emit("chrome.layout", { placement: P.placement, edge: P.edge, rendered: r.rendered, insets: insets || { top: 0, right: 0, bottom: 0, left: 0 } });
    dispatchEvent(new Event("nwebnativechange"));
  };
})();
