/* Immich 资料库整理：标签、重复项，以及现有回收站页面的原生保留策略提示。
 * 父构建把本文件放在 b110 / b78 之后；只使用 PHX 和照片菜单扩展点。 */
(function () {
  var WORDS = {
    en: {
      tags: "Tags", manageTags: "Manage tags", newTag: "New tag", childTag: "New child tag", rename: "Rename", remove: "Delete tag",
      deleteTagText: "This removes the tag from the library. Photos will not be deleted.", save: "Save", cancel: "Cancel", name: "Name", noTags: "No tags yet", loading: "Loading…", retry: "Retry",
      tagSaved: "Tag saved", tagDeleted: "Tag deleted", tagAdded: "Tag applied", tagRemoved: "Tag removed", tagNoChanges: "No changes", assetTags: "Photo tags", close: "Close",
      duplicates: "Duplicates", duplicateHint: "Keep the selected original. Other copies will be sent through Immich’s duplicate resolver.", duplicateKeep: "Keep", duplicateResolve: "Clean selected copies", duplicateDone: "Duplicate group resolved", duplicatePartial: "{n} copies were not completed", duplicateEmpty: "No duplicate groups", duplicateNative: "Duplicate detection uses Immich’s native feature.",
      trashPolicy: "Server retention", trashEmpty: "Empty trash", trashEmptyTitle: "Empty Immich trash?", trashEmptyText: "This is permanent and cannot be undone. NWEB only calls Immich’s native empty-trash operation.", trashEmptyButton: "Empty permanently", trashDone: "Trash emptied", trashUnknown: "The native retention setting is not readable with this account.", trashDays: "Immich server: {n} days", trashAuto: "Automatic cleanup is performed by Immich; NWEB does not delete locally.", trash30: "Immich server is set to 30 days. The background job timing is controlled by Immich.",
    },
    zh: {
      tags: "标签", manageTags: "管理标签", newTag: "新建标签", childTag: "新建子标签", rename: "重命名", remove: "删除标签",
      deleteTagText: "只会移除资料库标签，不会删除照片。", save: "保存", cancel: "取消", name: "名称", noTags: "还没有标签", loading: "正在加载…", retry: "重试",
      tagSaved: "标签已保存", tagDeleted: "标签已删除", tagAdded: "已打标签", tagRemoved: "已去标签", tagNoChanges: "没有变化", assetTags: "照片标签", close: "关闭",
      duplicates: "重复项", duplicateHint: "勾选要保留的原件，其他副本会交给 Immich 原生重复项处理。", duplicateKeep: "保留", duplicateResolve: "清理选中的副本", duplicateDone: "重复组已处理", duplicatePartial: "有 {n} 项未完成", duplicateEmpty: "没有重复项", duplicateNative: "重复检测使用 Immich 原生能力。",
      trashPolicy: "服务器保留策略", trashEmpty: "清空回收站", trashEmptyTitle: "清空 Immich 回收站？", trashEmptyText: "这是不可逆操作。NWEB 只调用 Immich 原生清空接口，不在本地另行删除。", trashEmptyButton: "永久清空", trashDone: "回收站已清空", trashUnknown: "当前 Immich 密钥无法读取原生保留配置。", trashDays: "Immich 服务器：{n} 天", trashAuto: "自动清理由 Immich 服务器执行；NWEB 不在本地删除。", trash30: "Immich 服务器配置为 30 天；后台任务何时执行由 Immich 决定。",
    },
    ja: {
      tags: "タグ", manageTags: "タグを管理", newTag: "タグを新規作成", childTag: "子タグを作成", rename: "名前を変更", remove: "タグを削除",
      deleteTagText: "ライブラリからタグだけを削除します。写真は削除されません。", save: "保存", cancel: "キャンセル", name: "名前", noTags: "タグはまだありません", loading: "読み込み中…", retry: "再試行",
      tagSaved: "タグを保存しました", tagDeleted: "タグを削除しました", tagAdded: "タグを付けました", tagRemoved: "タグを外しました", tagNoChanges: "変更はありません", assetTags: "写真のタグ", close: "閉じる",
      duplicates: "重複項目", duplicateHint: "残す原本を選択してください。他のコピーは Immich の標準処理に渡します。", duplicateKeep: "残す", duplicateResolve: "選択したコピーを整理", duplicateDone: "重複グループを処理しました", duplicatePartial: "{n}件は完了しませんでした", duplicateEmpty: "重複項目はありません", duplicateNative: "重複検出は Immich の標準機能を使用します。",
      trashPolicy: "サーバーの保持期間", trashEmpty: "ゴミ箱を空にする", trashEmptyTitle: "Immich のゴミ箱を空にしますか？", trashEmptyText: "元に戻せない操作です。NWEB は Immich 標準の空にする操作だけを呼び出します。", trashEmptyButton: "完全に削除", trashDone: "ゴミ箱を空にしました", trashUnknown: "この Immich キーでは標準の保持設定を読めません。", trashDays: "Immich サーバー：{n}日", trashAuto: "自動削除は Immich が実行します。NWEB はローカルで削除しません。", trash30: "Immich サーバーは 30 日に設定されています。実行時刻は Immich が管理します。",
    },
  };

  var state = { tags: null, tagBusy: false, tagError: null, form: null, asset: null, duplicates: null, dupBusy: false, trashPolicy: null };
  var demo = { tags: [{ id: "wlo-root", name: "旅行", value: "旅行", parentId: null }, { id: "wlo-child", name: "Example City", value: "旅行/Example City", parentId: "wlo-root" }] };
  var word = function (key, args) {
    var lang = typeof LANG === "string" && WORDS[LANG] ? LANG : "en";
    var value = (WORDS[lang] || WORDS.en)[key] || WORDS.en[key] || key;
    return value.replace(/\{(\w+)\}/g, function (_, name) { return args && args[name] != null ? String(args[name]) : ""; });
  };
  var esc = function (value) {
    if (typeof imesc === "function") return imesc(value == null ? "" : value);
    return String(value == null ? "" : value).replace(/[&<>\"]/g, function (ch) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[ch]; });
  };
  var later = function (fn) { return typeof phxLater === "function" ? phxLater(80, fn) : Promise.resolve().then(fn); };
  var live = function () { return !!(window.API && API.live); };
  var enabled = function (feature) {
    try { return !!(typeof phxImm === "function" && phxImm() && typeof phxOk === "function" && phxOk() && (!live() || !PHX.has || PHX.has(feature))); } catch (_) { return false; }
  };
  var writable = function (feature) { return enabled(feature) && (!live() || !PHX.has || PHX.has(feature + "Write")); };
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function demoReq(method, path, body) {
    if (path === "/tags" && method === "GET") return { items: clone(demo.tags), tree: [] };
    if (path === "/tags" && method === "POST") { var id = "wlo-tag-" + Date.now(), name = String(body && body.name || "").trim(); if (!name) throw aerr(400, "bad_request"); var row = { id: id, name: name, value: name, parentId: body.parentId || null }; demo.tags.push(row); return clone(row); }
    var tm = /^\/tags\/([^/]+)$/.exec(path), ta = /^\/tags\/([^/]+)\/assets$/.exec(path);
    if (tm && method === "PUT") { var trow = demo.tags.filter(function (x) { return x.id === decodeURIComponent(tm[1]); })[0]; if (!trow) throw aerr(404, "not_found"); trow.name = body.name || trow.name; return clone(trow); }
    if (tm && method === "DELETE") { demo.tags = demo.tags.filter(function (x) { return x.id !== decodeURIComponent(tm[1]); }); return { id: decodeURIComponent(tm[1]), deleted: true }; }
    if (ta && (method === "PUT" || method === "DELETE")) return { [method === "PUT" ? "added" : "removed"]: (body && body.assetIds) || [] };
    if (path === "/duplicates" && method === "GET") return { items: [] };
    if (path === "/trash/policy" && method === "GET") return { known: true, days: 30, automatic: true };
    if (path === "/trash/empty" && method === "POST") return { emptied: true, count: 0 };
    throw aerr(404, "not_found");
  }
  var req = function (method, path, body) { return live() ? areq(method, "/api/photos" + path, body) : later(function () { return demoReq(method, path, body); }); };

  function renderTagRows(rows, depth) {
    return (rows || []).map(function (row) {
      var canWrite = writable("tags");
      return '<div class="wlo-tag-row" style="--wlo-depth:' + depth + '"><div class="wlo-tag-main"><i class="wlo-tag-dot" data-icon>' + (IC.tag || "") + '</i><span>' + esc(row.name) + '</span><small>' + esc(row.value || "") + '</small></div>' +
        (canWrite ? '<button class="wlo-icon" data-icon data-wlo="new-child" data-id="' + esc(row.id) + '" aria-label="' + esc(word("childTag")) + '">' + (IC.plus || "") + '</button><button class="wlo-icon" data-icon data-wlo="rename-tag" data-id="' + esc(row.id) + '" aria-label="' + esc(word("rename")) + '">' + (IC.pencil || IC.pen || "") + '</button><button class="wlo-icon wlo-danger" data-icon data-wlo="delete-tag" data-id="' + esc(row.id) + '" aria-label="' + esc(word("remove")) + '">' + (IC.trash || "") + '</button>' : "") + '</div>' + renderTagRows(row.children, depth + 1);
    }).join("");
  }
  function tagsView(el) {
    if (!el) return;
    if (state.tagBusy && !state.tags) { el.innerHTML = '<div class="empty wlo-empty">' + (IC.tag || "") + '<b>' + esc(word("loading")) + '</b></div>'; return; }
    if (state.tagError && !state.tags) { el.innerHTML = '<div class="empty wlo-empty">' + (IC.tag || "") + '<b>' + esc(word("retry")) + '</b><span>' + esc(errText(state.tagError)) + '</span><button class="glass cap txt press" data-wlo="retry-tags">' + esc(word("retry")) + '</button></div>'; return; }
    var tree = state.tags && state.tags.tree || [], flat = state.tags && state.tags.items || [];
    el.innerHTML = '<div class="wlo-toolbar"><button class="glass cap txt press" data-wlo="new-root">' + (IC.plus || "") + '<span>' + esc(word("newTag")) + '</span></button><span class="grow"></span><small>' + flat.length + '</small></div>' + (tree.length ? '<div class="wlo-tree" role="tree">' + renderTagRows(tree, 0) + '</div>' : '<div class="empty wlo-empty">' + (IC.tag || "") + '<b>' + esc(word("noTags")) + '</b></div>');
  }
  function loadTags() {
    state.tagBusy = true; state.tagError = null; tagsView(document.getElementById("wlo-tags"));
    req("GET", "/tags").then(function (result) { state.tags = result || { items: [], tree: [] }; state.tagBusy = false; tagsView(document.getElementById("wlo-tags")); }, function (error) { state.tagBusy = false; state.tagError = error; tagsView(document.getElementById("wlo-tags")); });
  }
  function openTags() {
    OV.f = openTags;
    ov('<section class="pg phxpg wlo-page" id="wlo-tags-page" role="dialog" aria-modal="true" aria-label="' + esc(word("tags")) + '"><div class="wlo-ns" data-c="NavigationStack" data-covers="tabbar">' + ptop(esc(word("tags")), '<button class="glass round press" data-wlo="new-root" aria-label="' + esc(word("newTag")) + '">' + (IC.plus || "") + '</button>') + '<div class="wlo-scroll" id="wlo-tags" data-c="ScrollView"></div></div></section>');
    loadTags();
  }
  function openForm(mode, tag, parentId) {
    state.form = { mode: mode, tag: tag || null, parentId: parentId || null };
    OV.f = function () { openForm(mode, tag, parentId); };
    var title = mode === "new" ? (parentId ? word("childTag") : word("newTag")) : word("rename"), value = tag ? tag.name : "";
    ov('<div class="sheetwrap wlo-modal"><section class="glass sheet wlo-form" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><header data-icon><span></span><b>' + esc(title) + '</b><button data-wlo="close-form" aria-label="' + esc(word("close")) + '">' + (IC.x || "") + '</button></header><label><span>' + esc(word("name")) + '</span><input id="wlo-tag-name" maxlength="200" autocomplete="off" value="' + esc(value) + '"></label><div class="wlo-form-actions"><button class="glass cap txt press" data-wlo="close-form">' + esc(word("cancel")) + '</button><button class="prim press" data-wlo="save-tag">' + esc(word("save")) + '</button></div></section></div>');
    var input = document.getElementById("wlo-tag-name"); if (input) { input.focus(); input.select(); }
  }
  function saveForm() {
    var form = state.form, input = document.getElementById("wlo-tag-name"), name = input && input.value.trim(); if (!form || !name) return;
    var button = document.querySelector("#ov [data-wlo=save-tag]"); if (button) button.disabled = true;
    var call = form.mode === "new" ? req("POST", "/tags", { name: name, parentId: form.parentId }) : req("PUT", "/tags/" + encodeURIComponent(form.tag.id), { name: name });
    call.then(function () { state.form = null; shut(); loadTags(); toast(word("tagSaved")); }, function (error) { if (button) button.disabled = false; toast(errText(error)); });
  }
  function deleteTag(id) {
    var tag = state.tags && state.tags.items.filter(function (x) { return x.id === id; })[0]; if (!tag) return;
    ask2(word("remove"), word("deleteTagText"), word("remove"), function () { req("DELETE", "/tags/" + encodeURIComponent(id)).then(function () { toast(word("tagDeleted")); loadTags(); }, function (error) { toast(errText(error)); }); });
  }

  function assetOwn(item) { return !!item && item.mine !== false && !item.owner; }
  function assetTagsPaint() {
    var page = document.getElementById("wlo-asset-tags"); if (!page || !state.asset) return;
    var A = state.asset, tags = A.tags || [], selected = A.selected || {};
    page.innerHTML = '<header class="wlo-subhead" data-icon><b>' + esc(word("assetTags")) + '</b><button class="glass round press" data-wlo="close-asset" aria-label="' + esc(word("close")) + '">' + (IC.x || "") + '</button></header>' + (tags.length ? '<div class="wlo-checks" role="group">' + tags.map(function (tag) { var on = !!selected[tag.id]; return '<button class="wlo-check" data-icon role="checkbox" aria-checked="' + on + '" data-wlo="toggle-asset-tag" data-id="' + esc(tag.id) + '"><i>' + (on ? (IC.check || "") : "") + '</i><span>' + esc(tag.value || tag.name) + '</span></button>'; }).join("") + '</div>' : '<div class="empty wlo-empty"><b>' + esc(word("noTags")) + '</b></div>');
  }
  function openAssetTags(item) {
    if (!assetOwn(item) || !enabled("tags")) return;
    var token = {};
    state.asset = { item: item, tags: [], selected: {}, pending: {}, busy: true, token: token };
    OV.f = function () { openAssetTags(item); };
    ov('<section class="pg phxpg wlo-page wlo-asset-page" id="wlo-asset-page" role="dialog" aria-modal="true"><div class="wlo-ns" data-c="NavigationStack" data-covers="tabbar"><div id="wlo-asset-tags" class="wlo-scroll" data-c="ScrollView"></div></div></section>');
    var detail = API.photos && API.photos.get ? API.photos.get(item.id) : req("GET", "/" + encodeURIComponent(item.id));
    Promise.all([req("GET", "/tags"), detail]).then(function (result) {
      if (!state.asset || state.asset.token !== token) return;
      var rows = result[0] && result[0].items || [], ids = result[1] && Array.isArray(result[1].tagIds) ? result[1].tagIds : [], selected = {};
      ids.forEach(function (id) { selected[id] = true; });
      state.asset.tags = rows; state.asset.selected = selected; state.asset.busy = false; assetTagsPaint();
    }, function (error) { if (!state.asset || state.asset.token !== token) return; state.asset.busy = false; state.asset.error = error; assetTagsPaint(); toast(errText(error)); });
  }
  function toggleAssetTag(id) {
    var A = state.asset; if (!A || !A.item || A.pending[id]) return; var on = !!A.selected[id]; A.pending[id] = true; A.selected[id] = !on; assetTagsPaint();
    req(on ? "DELETE" : "PUT", "/tags/" + encodeURIComponent(id) + "/assets", { assetIds: [A.item.id] }).then(function (result) {
      if (state.asset !== A) return;
      var row = Array.isArray(result) ? result.filter(function (entry) { return entry && entry.id === A.item.id; })[0] : null;
      if (row && row.success === false) { A.selected[id] = on; toast(word("tagNoChanges")); }
      else toast(word(on ? "tagRemoved" : "tagAdded"));
      delete A.pending[id]; assetTagsPaint();
    }, function (error) { if (state.asset !== A) return; A.selected[id] = on; delete A.pending[id]; assetTagsPaint(); toast(errText(error)); });
  }
  function duplicatePaint() {
    var el = document.getElementById("wlo-duplicates"); if (!el) return;
    if (state.dupBusy && !state.duplicates) { el.innerHTML = '<div class="empty wlo-empty"><b>' + esc(word("loading")) + '</b></div>'; return; }
    var groups = state.duplicates && state.duplicates.items || [];
    if (!groups.length) { el.innerHTML = '<div class="empty wlo-empty">' + (IC.copy || IC.images || "") + '<b>' + esc(word("duplicateEmpty")) + '</b><span>' + esc(word("duplicateNative")) + '</span></div>'; return; }
    el.innerHTML = '<p class="wlo-note">' + esc(word("duplicateHint")) + '</p>' + groups.map(function (group, gi) {
      var keep = group._keep || {}; if (!Object.keys(keep).length) { (group.suggestedKeepAssetIds && group.suggestedKeepAssetIds.length ? group.suggestedKeepAssetIds : [group.assets[0] && group.assets[0].id]).forEach(function (id) { if (id) keep[id] = true; }); group._keep = keep; }
      return '<section class="wlo-dup" data-dup="' + esc(group.duplicateId) + '"><header><b>' + esc(word("duplicates")) + '</b><small>' + esc(String(group.assets.length)) + '</small></header><div class="wlo-dup-grid">' + group.assets.map(function (asset) { var on = !!keep[asset.id], src = "/api/photos/" + encodeURIComponent(asset.id) + "/image?size=thumb"; return '<button class="wlo-dup-item' + (on ? " on" : "") + '" role="checkbox" aria-checked="' + on + '" data-wlo="dup-keep" data-group="' + gi + '" data-id="' + esc(asset.id) + '"><img alt="" loading="lazy" src="' + esc(src) + '"><s class="wlo-dm" data-c="Overlay" data-align="fill"><i data-slot="tr">' + (on ? (IC.check || "") : "") + '</i><small data-slot="bl">' + esc(asset.name || asset.id.slice(0, 8)) + '</small></s></button>'; }).join("") + '</div><button class="prim press wlo-dup-go" data-wlo="resolve-dup" data-group="' + gi + '">' + esc(word("duplicateResolve")) + '</button></section>';
    }).join("");
  }
  function loadDuplicates() { state.dupBusy = true; state.duplicates = null; duplicatePaint(); req("GET", "/duplicates").then(function (result) { state.dupBusy = false; state.duplicates = result || { items: [] }; duplicatePaint(); }, function (error) { state.dupBusy = false; state.duplicates = { items: [] }; duplicatePaint(); toast(errText(error)); }); }
  function openDuplicates() { OV.f = openDuplicates; ov('<section class="pg phxpg wlo-page" id="wlo-duplicates-page" role="dialog" aria-modal="true" aria-label="' + esc(word("duplicates")) + '"><div class="wlo-ns" data-c="NavigationStack" data-covers="tabbar">' + ptop(esc(word("duplicates")), '<button class="glass round press" data-wlo="reload-duplicates" aria-label="' + esc(word("retry")) + '">' + (IC.refresh || "") + '</button>') + '<div class="wlo-scroll" id="wlo-duplicates" data-c="ScrollView"></div></div></section>'); loadDuplicates(); }
  function resolveDuplicate(index) {
    var group = state.duplicates && state.duplicates.items[index]; if (!group) return; var keep = Object.keys(group._keep || {}), trash = group.assets.map(function (asset) { return asset.id; }).filter(function (id) { return keep.indexOf(id) < 0; }); if (!keep.length || !trash.length) { toast(word("tagNoChanges")); return; }
    ask2(word("duplicateResolve"), word("duplicateHint"), word("duplicateResolve"), function () { req("POST", "/duplicates/resolve", { groups: [{ duplicateId: group.duplicateId, keepAssetIds: keep, trashAssetIds: trash }] }).then(function (result) { var rows = Array.isArray(result) ? result : [], failed = rows.filter(function (row) { return row && row.success === false; }).length; toast(word("duplicateDone") + (failed ? " · " + word("duplicatePartial", { n: failed }) : "")); loadDuplicates(); }, function (error) { toast(errText(error)); }); });
  }
  function trashPolicyPaint() {
    var page = document.getElementById("wlo-trash-policy"), policy = state.trashPolicy; if (!page || !policy) return;
    var text = policy.known ? word("trashDays", { n: policy.days }) : word("trashUnknown");
    page.innerHTML = '<div class="wlo-trash-policy"><i data-icon>' + (IC.info || "") + '</i><div><b>' + esc(text) + '</b><small>' + esc(policy.days === 30 ? word("trash30") : word("trashAuto")) + '</small></div></div>';
  }
  function patchTrash() {
    var page = document.getElementById("kstrp"); if (!page) return;
    if (!page.querySelector("#wlo-trash-policy")) {
      var policy = document.createElement("div"); policy.id = "wlo-trash-policy"; page.insertBefore(policy, page.firstChild);
      if (state.trashPolicy) trashPolicyPaint();
      else req("GET", "/trash/policy").then(function (value) { state.trashPolicy = value; trashPolicyPaint(); }, function () { state.trashPolicy = { known: false }; trashPolicyPaint(); });
    }
    var footer = page.querySelector(".kstrb"); if (footer && enabled("trashEmpty") && !footer.querySelector("[data-wlo=empty-trash]")) { var button = document.createElement("button"); button.className = "wlo-empty-trash"; button.type = "button"; button.dataset.wlo = "empty-trash"; button.dataset.icon = ""; button.innerHTML = (IC.trash || "") + "<span>" + esc(word("trashEmpty")) + "</span>"; footer.appendChild(button); }
  }
  function emptyTrash() { ask2(word("trashEmptyTitle"), word("trashEmptyText"), word("trashEmptyButton"), function () { req("POST", "/trash/empty", { confirm: true }).then(function () { toast(word("trashDone")); if (typeof ksTrLoad === "function") ksTrLoad(); }, function (error) { toast(errText(error)); }); }); }

  function install() {
    if (!window.PHX || !PHX.libRow) return;
    if (typeof phxLibOn === "function" && !window.__wloLibOn) {
      var baseLibOn = phxLibOn;
      window.__wloLibOn = true;
      phxLibOn = function () { return baseLibOn() || enabled("tags") || enabled("duplicates"); };
      if (typeof phxNav === "function") phxNav();
    }
    try { PHX.libRow({ key: "tags", feat: "tags", icon: IC.tag || "", label: function () { return word("tags"); }, act: function () { openTags(); } }); } catch (_) {}
    try { PHX.libRow({ key: "duplicates", feat: "duplicates", icon: IC.copy || IC.images || "", label: function () { return word("duplicates"); }, act: function () { openDuplicates(); } }); } catch (_) {}
    if (window.wlPhotoActions) window.wlPhotoActions.push({ key: "tags", icon: IC.tag || "", label: function () { return word("manageTags"); }, available: function (item) { return assetOwn(item) && writable("tags"); }, run: function (item) { openAssetTags(item); } });
    if (typeof phxInfo === "function" && !window.__wloInfo) {
      var baseInfo = phxInfo; window.__wloInfo = true;
      phxInfo = function (rows, detail) {
        var output = baseInfo(rows, detail), names = detail && Array.isArray(detail.tags) ? detail.tags.filter(function (name, index, all) { return typeof name === "string" && name && all.indexOf(name) === index; }) : [];
        if (names.length) output.push([word("assetTags"), names.map(function (name) { return esc(name); }).join("<br>")]);
        return output;
      };
    }
    if (window.PHX.on) PHX.on("draw", function () { patchTrash(); });
    var ovRoot = document.getElementById("ov"); if (ovRoot && window.MutationObserver) new MutationObserver(function () { patchTrash(); }).observe(ovRoot, { childList: true, subtree: true });
  }
  document.addEventListener("click", function (event) {
    var button = event.target.closest && event.target.closest("[data-wlo]"); if (!button) return;
    var action = button.dataset.wlo;
    if (["new-root", "new-child", "rename-tag", "delete-tag", "retry-tags", "close-form", "save-tag", "close-asset", "toggle-asset-tag", "dup-keep", "resolve-dup", "reload-duplicates", "empty-trash"].indexOf(action) < 0) return;
    event.preventDefault(); event.stopPropagation();
    if (action === "new-root") return openForm("new", null, null);
    if (action === "new-child") return openForm("new", null, button.dataset.id);
    if (action === "rename-tag") { var row = state.tags && state.tags.items.filter(function (x) { return x.id === button.dataset.id; })[0]; return row && openForm("rename", row, null); }
    if (action === "delete-tag") return deleteTag(button.dataset.id);
    if (action === "retry-tags") return loadTags();
    if (action === "close-form") { state.form = null; return shut(); }
    if (action === "save-tag") return saveForm();
    if (action === "close-asset") { state.asset = null; return shut(); }
    if (action === "toggle-asset-tag") return toggleAssetTag(button.dataset.id);
    if (action === "dup-keep") { var group = state.duplicates && state.duplicates.items[+button.dataset.group]; if (!group) return; group._keep = group._keep || {}; if (group._keep[button.dataset.id] && Object.keys(group._keep).length === 1) return; group._keep[button.dataset.id] = !group._keep[button.dataset.id]; if (!group._keep[button.dataset.id]) delete group._keep[button.dataset.id]; return duplicatePaint(); }
    if (action === "resolve-dup") return resolveDuplicate(+button.dataset.group);
    if (action === "reload-duplicates") return loadDuplicates();
    if (action === "empty-trash") return emptyTrash();
  }, true);
  try {
    window.API = window.API || {};
    API.photosx = API.photosx || {};
    API.photosx.libraryTags = function () { return req("GET", "/tags"); };
    API.photosx.libraryDuplicates = function () { return req("GET", "/duplicates"); };
    API.photosx.libraryTrashPolicy = function () { return req("GET", "/trash/policy"); };
  } catch (_) {}
  window.WLibraryOrganize = { openTags: openTags, openDuplicates: openDuplicates, openAssetTags: openAssetTags };
  install();
})();
