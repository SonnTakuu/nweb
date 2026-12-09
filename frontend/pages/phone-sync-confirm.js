/*
 * T-024 real pending-deletion surface (docs/34 §1: the App and the web page show the same list).
 *
 * Part of the page itself (build.py inlines it at PHONE_SYNC_JS), so the browser, the PWA and the App
 * all run this one copy; the App no longer injects it.  It owns only the pending list and the decisions
 * API; the native phone-sync bridge remains the owner of PhotoKit discovery and local space release
 * ("free up space" stays App-only).  The controller is exposed on NWEBPhoneSync so the offline test
 * (frontend/test/phone-sync-confirm.test.mjs) can exercise the request/confirmation path without a socket.
 */
(function (root) {
  "use strict";

  var PAGE_SIZE = 200;
  var MAX_PAGES = 50;
  // App builds up to T-153 inject their own older copy at document start, with the ids
  // nweb-phone-sync-{bar,modal,style} and nweb-ps-* classes; these ids and the nweb-psy-* classes differ so
  // neither copy touches or restyles the other's nodes, and this copy's style hides the old bar (OLD_BAR_ID)
  // so the page shows one bar.
  var STYLE_ID = "nweb-psync-style";
  var BAR_ID = "nweb-psync-bar";
  var MODAL_ID = "nweb-psync-modal";
  var OLD_BAR_ID = "nweb-phone-sync-bar";

  function uuid() {
    try {
      if (root.crypto && typeof root.crypto.randomUUID === "function") return root.crypto.randomUUID();
    } catch (_) {}
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (letter) {
      var value = Math.floor(Math.random() * 16);
      return (letter === "x" ? value : ((value & 3) | 8)).toString(16);
    });
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>\"']/g, function (c) {
      return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;", "'":"&#39;"}[c];
    });
  }

  function errorCode(error) {
    return error && error.body && error.body.error && error.body.error.code || error && error.code || "unknown";
  }

  function errorMessage(error) {
    return error && error.body && error.body.error && error.body.error.message || error && error.message || "请求没有完成";
  }

  function request(fetcher, path, options) {
    var init = options || {};
    var headers = Object.assign({Accept: "application/json"}, init.headers || {});
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init = Object.assign({}, init, {body: JSON.stringify(init.body)});
    }
    init = Object.assign({credentials: "same-origin", redirect: "error", headers: headers}, init);
    return Promise.resolve(fetcher(path, init)).then(function (response) {
      return Promise.resolve(response.json ? response.json() : {}).catch(function () { return {}; }).then(function (body) {
        if (!response.ok) {
          var e = new Error(errorMessage({body: body}));
          e.status = response.status;
          e.body = body;
          throw e;
        }
        return body;
      });
    });
  }

  function makeController(options) {
    options = options || {};
    var win = options.win || root;
    var doc = options.document || win.document || null;
    var fetcher = options.fetch || (win.fetch && win.fetch.bind(win));
    var state = {
      count: 0,
      listVersion: 0,
      pending: [],
      snapshotId: null,
      total: 0,
      page: 0,
      pageCount: 0,
      selection: Object.create(null),
      modal: false,
      loading: false,
      busy: false,
      message: "",
      error: "",
      protection: null,
      operation: null,
      unknownOperation: null,
      undoOperation: null,
      batch: null,
      batchRemaining: 0,
      summaryAt: 0,
      summaryBusy: false,
      cached: false,
      zoom: -1,
      last: null,
      requestToken: 0,
      sessionKey: "",
    };
    var photoPageWasVisible = false;
    var alive = false;

    // The server's switch as the photo page sees it (/api/media/config photos.features.phoneSync: phone sync on,
    // Immich photos, this member bound), and only inside the App (T-153: Safari and the installed PWA show no
    // phone-album prompts). "Inside the App" is the page's own backup bridge check, bkNative().
    function capability() {
      try { return typeof win.bkNative === "function" && !!win.bkNative() && typeof win.phxHas === "function" && win.phxHas("phoneSync.pending"); } catch (_) { return false; }
    }

    function usable() {
      return !!(capability() && fetcher && win.API && win.API.live && accountKey());
    }

    function accountKey() {
      try {
        if (typeof win.meU === "function") {
          var user = win.meU();
          if (user && user.id != null) return String(user.id);
        }
      } catch (_) {}
      return "";
    }

    function sessionCurrent(token, key) {
      if (token == null) return accountKey() === key;
      return state.requestToken === token && state.sessionKey === key && accountKey() === key && state.modal;
    }

    function photosPage() {
      if (!doc || !doc.body) return false;
      var href = String(win.location && win.location.href || "");
      try {
        if (win.PHX && typeof win.PHX.ctx === "function") {
          var ctx = win.PHX.ctx();
          return ctx.g === 0 && (ctx.key === "grid" || ctx.key === "timeline");
        }
      } catch (_) {}
      return /(?:\/photos(?:\/|$)|[?&]go=photos(?:&|$))/.test(href);
    }

    function timeZone() {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch (_) { return "UTC"; }
    }

    function summary() {
      if (!usable() || state.summaryBusy || Date.now() - state.summaryAt < 15000) return Promise.resolve(state.count);
      var requestKey = accountKey();
      var requestToken = state.modal ? state.requestToken : null;
      state.summaryBusy = true;
      return request(fetcher, "/api/photos/phone-sync/pending/summary", {method: "GET"}).then(function (body) {
        if (!sessionCurrent(requestToken, requestKey)) return state.count;
        state.count = Number(body && body.count || 0);
        state.listVersion = Number(body && body.listVersion || 0);
        state.summaryAt = Date.now();
        state.error = "";
        state.cached = false;
        saveCount();
        renderBar();
        return state.count;
      }).catch(function (error) {
        if (!sessionCurrent(requestToken, requestKey)) return state.count;
        // Do not turn a backend error into a false zero-count bar.
        state.error = errorCode(error);
        return state.count;
      }).then(function (value) {
        state.summaryBusy = false;
        renderBar();
        return value;
      });
    }

    function pageRequest(cursor) {
      var query = "limit=" + PAGE_SIZE + "&timeZone=" + encodeURIComponent(timeZone());
      if (cursor) query += "&cursor=" + encodeURIComponent(cursor);
      return request(fetcher, "/api/photos/phone-sync/pending?" + query, {method: "GET"});
    }

    function flattenPage(page, groups, all) {
      (page.groups || []).forEach(function (group) {
        groups[group.groupId] = {
          id: group.groupId,
          date: group.date || "",
          large: !!group.large,
          defaultSelected: group.defaultSelected !== false,
          notice: group.notice || "",
        };
        (group.items || []).forEach(function (item) {
          var g = groups[group.groupId];
          all.push(Object.assign({}, item, {
            groupId: group.groupId,
            groupDate: g.date,
            largeGroup: g.large,
            defaultSelected: g.defaultSelected,
          }));
        });
      });
    }

    function loadPending() {
      if (!usable()) return Promise.reject(new Error("phone_sync_unavailable"));
      var requestKey = accountKey();
      var requestToken = state.modal ? state.requestToken : null;
      state.loading = true;
      state.error = "";
      var all = [];
      var groups = Object.create(null);
      var pages = 0;
      var first;
      function next(cursor) {
        if (++pages > MAX_PAGES) {
          var tooMany = new Error("snapshot_limit");
          tooMany.code = "snapshot_limit";
          throw tooMany;
        }
        return pageRequest(cursor).then(function (page) {
          first = first || page;
          flattenPage(page, groups, all);
          return page.nextCursor ? next(page.nextCursor) : page;
        });
      }
      return next(null).then(function () {
        if (!sessionCurrent(requestToken, requestKey)) { state.loading = false; return []; }
        state.snapshotId = first && first.snapshotId || null;
        state.total = Number(first && first.total || all.length);
        state.pending = all;
        state.page = 0;
        state.pageCount = Math.max(1, Math.ceil(all.length / 100));
        state.selection = Object.create(null);
        all.forEach(function (item) {
          if (item.defaultSelected && !item.largeGroup) state.selection[item.id] = true;
        });
        state.count = all.length;
        state.cached = false;
        saveCount();
        state.zoom = -1;
        state.last = null;
        state.listVersion = Number(first && first.listVersion || state.listVersion);
        state.loading = false;
        state.error = "";
        return all;
      }).catch(function (error) {
        if (!sessionCurrent(requestToken, requestKey)) return [];
        state.loading = false;
        state.error = errorCode(error);
        throw error;
      });
    }

    function selectedItems() {
      return state.pending.filter(function (item) { return !!state.selection[item.id]; });
    }

    function selectionPayload(items) {
      return {items: items.map(function (item) { return {id: item.id, version: item.version}; })};
    }

    function refreshAfterResolved() {
      state.operation = null;
      state.protection = null;
      state.page = 0;
      state.summaryAt = 0;
      return summary().then(function () {
        if (!state.count) {
          state.pending = [];
          renderModal();
          return [];
        }
        return loadPending().then(function (items) {
          renderModal();
          return items;
        });
      });
    }

    function decide(action, selection, extra, control) {
      if (!usable() || !state.modal || accountKey() !== state.sessionKey ||
          !state.snapshotId || state.busy || state.unknownOperation) return Promise.reject(new Error("not_ready"));
      control = control || {};
      var body = Object.assign({
        operationId: uuid(),
        snapshotId: state.snapshotId,
        action: action,
        selection: selection,
      }, extra || {});
      var requestKey = accountKey();
      var requestToken = state.requestToken;
      state.busy = true;
      state.message = action === "delete" ? "正在处理删除决定…" : "正在保留…";
      renderModal();
      return request(fetcher, "/api/photos/phone-sync/decisions", {method: "POST", body: body}).catch(function (error) {
        // A timeout or connection loss can happen after the server accepted
        // the operation. Keep the UUID so the UI can issue an explicit GET.
        error.operationId = body.operationId;
        throw error;
      }).then(function (result) {
        if (!sessionCurrent(requestToken, requestKey)) return null;
        state.busy = false;
        state.operation = result;
        state.protection = null;
        if (!result || result.state !== "completed") {
          // Unknown is a terminal UI state for this click.  The only follow-up
          // is an explicit GET operation, never an automatic second POST.
          state.unknownOperation = result && result.operationId || body.operationId;
          state.message = !result || result.state !== "partial" ? "结果未知，请查看操作状态；不会自动重试删除。" : "部分完成，请查看操作状态。";
          if (control.deferRefresh && state.batch) state.message += " 剩余 " + state.batchRemaining + " 张未处理。";
          renderModal();
          return result;
        }
        if (action === "delete" && result && result.undoAvailable) state.undoOperation = result.operationId || body.operationId;
        state.message = action === "delete" ? "已按你的决定处理。" : "已保留，不会再次询问。";
        if (control.deferRefresh) {
          if (typeof control.after === "function") return control.after(result);
          renderModal();
          return result;
        }
        return refreshAfterResolved().then(function () { return result; });
      }).catch(function (error) {
        if (!sessionCurrent(requestToken, requestKey)) return null;
        state.busy = false;
        var code = errorCode(error);
        if (code === "confirmation_required") {
          var info = error.body && error.body.error || {};
          state.protection = {
            action: action,
            selection: selection,
            items: info.items || [],
            confirmationVersion: info.confirmationVersion,
            control: control,
          };
          state.message = "这些照片仍被动态、收藏或评分使用；请再次确认。";
        } else if (!error.status) {
          state.unknownOperation = error.operationId || state.unknownOperation;
          state.message = "没有收到服务器回应；请查看操作状态，不会自动重试删除。";
        } else if (code === "list_conflict" || code === "snapshot_expired") {
          state.message = "清单有更新，请重新打开后再决定。";
          state.snapshotId = null;
        } else {
          state.message = errorMessage(error);
        }
        state.error = code;
        renderModal();
        throw error;
      });
    }

    function getOperation() {
      var id = state.unknownOperation;
      if (!id || state.busy) return Promise.reject(new Error("operation_not_available"));
      var requestKey = accountKey();
      var requestToken = state.requestToken;
      state.busy = true;
      return request(fetcher, "/api/photos/phone-sync/operations/" + encodeURIComponent(id), {method: "GET"}).then(function (result) {
        if (!sessionCurrent(requestToken, requestKey)) return null;
        state.busy = false;
        state.operation = result;
        if (result.state === "completed") {
          state.unknownOperation = null;
          state.message = "操作已完成。";
          return refreshAfterResolved().then(function () { return result; });
        }
        state.message = "操作状态：" + String(result.state || "未知") + "；没有自动重试。";
        renderModal();
        return result;
      }).catch(function (error) {
        if (!sessionCurrent(requestToken, requestKey)) return null;
        state.busy = false;
        state.message = errorMessage(error);
        state.error = errorCode(error);
        renderModal();
        throw error;
      });
    }

    function undo() {
      var original = state.undoOperation;
      if (!original || state.busy) return Promise.reject(new Error("undo_not_available"));
      var requestKey = accountKey();
      var requestToken = state.requestToken;
      state.busy = true;
      return request(fetcher, "/api/photos/phone-sync/operations/" + encodeURIComponent(original) + "/undo", {
        method: "POST",
        body: {operationId: uuid()},
      }).then(function (result) {
        if (!sessionCurrent(requestToken, requestKey)) return null;
        state.busy = false;
        state.undoOperation = null;
        state.message = result && (result.state === "unknown" || result.state === "partial") ? "撤销结果需要查看操作状态。" : "已撤销这次删除。";
        if (result && (result.state === "unknown" || result.state === "partial")) state.unknownOperation = result.operationId;
        return refreshAfterResolved().then(function () { return result; });
      }).catch(function (error) {
        if (!sessionCurrent(requestToken, requestKey)) return null;
        state.busy = false;
        state.message = errorMessage(error);
        state.error = errorCode(error);
        renderModal();
        throw error;
      });
    }

    function keepAll() {
      return decide("keep", {all: true});
    }

    function keepSelected() {
      return decide("keep", selectionPayload(selectedItems()));
    }

    function deleteBatches(items) {
      var total = items.length;
      state.batch = {items: items.slice(), index: 0};
      state.batchRemaining = total;
      function run(index) {
        if (!state.batch || state.batch.index !== index) return Promise.resolve(null);
        var batch = items.slice(index, index + 200);
        state.batchRemaining = total - index;
        state.message = "正在处理删除决定…剩余 " + state.batchRemaining + " 张";
        renderModal();
        return decide("delete", selectionPayload(batch), null, {
          deferRefresh: true,
          after: function (result) {
            var next = index + batch.length;
            if (result && result.state === "completed") {
              if (next < total) {
                state.batch.index = next;
                return run(next);
              }
              state.batch = null;
              state.batchRemaining = 0;
              return refreshAfterResolved().then(function () { return result; });
            }
            state.batchRemaining = total - next;
            state.message = "这批处理结果需要确认；剩余 " + state.batchRemaining + " 张未处理。";
            renderModal();
            return result;
          },
        }).catch(function (error) {
          // Stop at partial/unknown/409/network errors. The remaining count
          // stays visible and no next batch is posted automatically.
          state.batchRemaining = total - index;
          renderModal();
          return null;
        });
      }
      return run(0);
    }

    function deleteSelected() {
      var items = selectedItems();
      if (!items.length) {
        state.message = "请先选择要删除的照片。";
        renderModal();
        return Promise.resolve(null);
      }
      if (items.length > 200) return deleteBatches(items);
      return decide("delete", selectionPayload(items));
    }

    function confirmProtection() {
      if (!state.protection) return Promise.reject(new Error("protection_not_pending"));
      var p = state.protection;
      return decide(p.action, p.selection, {acknowledgeProtection: true, confirmationVersion: p.confirmationVersion}, p.control || {});
    }

    function currentPageItems() {
      var start = state.page * 100;
      return state.pending.slice(start, start + 100);
    }

    // Text comes from the page dictionary (zh/ja/en, same keys as the b94 prototype) when the page has it.
    function tr(key, vars, fallback) {
      try {
        if (typeof win.t === "function") {
          var s = win.t(key, vars || {});
          if (s && s !== key) return String(s);
        }
      } catch (_) {}
      return String(fallback).replace(/\{(\w+)\}/g, function (_, k) { return vars && vars[k] != null ? vars[k] : ""; });
    }

    function cacheKey() { return "nweb-ps-count:" + accountKey(); }
    function saveCount() { try { win.localStorage && win.localStorage.setItem(cacheKey(), String(state.count)); } catch (_) {} }
    function loadCount() {
      try {
        var v = win.localStorage && win.localStorage.getItem(cacheKey());
        if (v != null && /^\d+$/.test(v)) { state.count = Number(v); state.cached = true; }
      } catch (_) {}
    }

    function renderBar() {
      if (!doc || !usable() || !photosPage()) {
        var old = doc && doc.getElementById(BAR_ID);
        if (old) old.remove();
        return;
      }
      var host = doc.querySelector("#phxv") || doc.querySelector("#view") || doc.querySelector("[data-page='photos']");
      if (!host) return;
      var bar = doc.getElementById(BAR_ID);
      if (!state.count) {
        if (bar) bar.remove();
        return;
      }
      if (!bar) {
        bar = doc.createElement("button");
        bar.id = BAR_ID;
        bar.type = "button";
        bar.setAttribute("aria-haspopup", "dialog");
        bar.addEventListener("click", function () { open(); });
        host.insertBefore(bar, host.firstChild);
      }
      // docs/34 §1: 本地已经删除了的照片，请确认（N）; §8: offline keeps the cached number and says it is not up to date.
      var n = state.count;
      var title = n === 1 ? tr("ps.bar1", {n: 1}, "本地已经删除了的照片，请确认（1）") : tr("ps.bar", {n: Number(n).toLocaleString()}, "本地已经删除了的照片，请确认（{n}）");
      var stale = state.error || state.cached ? "<em class='nweb-psy-stale'>" + esc(tr("ps.stale", null, "未更新")) + "</em>" : "";
      var html = "<span class='nweb-psy-icon' aria-hidden='true'>▣</span><span><b>" + esc(title) + stale + "</b><small>" + esc(tr("ps.barSub", null, "服务器上还在；不点不会删除")) + "</small></span><span aria-hidden='true'>›</span>";
      if (bar.innerHTML !== html) bar.innerHTML = html;
    }

    // Day headings use the timeline's own date format when the page has it (同 b94：2026年11月25日周三).
    function dayLabel(item) {
      var v = item.groupDate || "";
      try { if (/^\d{4}-\d{2}-\d{2}$/.test(v) && typeof win.tlDayLabel === "function") return String(win.tlDayLabel(v)); } catch (_) {}
      return v;
    }

    function icon(name, fallback) {
      try { if (win.IC && typeof win.IC[name] === "string" && win.IC[name]) return win.IC[name]; } catch (_) {}
      return fallback;
    }

    function shotLabel(item) {
      var ms = Date.parse(item.takenAt || "");
      if (isNaN(ms)) return item.groupDate || "";
      var d = new Date(ms);
      return d.toLocaleDateString() + " " + d.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
    }

    function statusBlocks() {
      var html = "";
      if (state.message) html += "<div class='nweb-psy-message' role='status'>" + esc(state.message) + "</div>";
      if (state.protection) {
        html += "<div class='nweb-psy-protect'><b>需要再次确认</b><p>其中一些照片仍被动态、收藏或评分使用。仍要把它们移入服务器回收站吗？</p><button type='button' data-psc='protect-confirm'>确认仍要删除</button></div>";
      }
      if (state.unknownOperation) {
        html += "<div class='nweb-psy-unknown'><b>结果未知</b><p>没有再次发送删除请求。</p><button type='button' data-psc='operation-status'>查看操作状态</button></div>";
      }
      if (state.undoOperation) html += "<div class='nweb-psy-undo'><button type='button' data-psc='undo'>撤销这次删除</button></div>";
      return html;
    }

    // One photo: an iOS-style confirm with the picture (b94 psOne). Several: the full-screen picker (b94 psPick):
    // grouped by day, tap the corner for the large view, long-press and drag to tick a run.
    function renderModal() {
      if (!doc) return;
      var old = doc.getElementById(MODAL_ID);
      var keepScroll = old && old.querySelector(".nweb-psy-body");
      var scrollTop = keepScroll ? keepScroll.scrollTop : 0;
      if (old) old.remove();
      if (!state.modal) return;
      ensureStyle();
      var overlay = doc.createElement("div");
      overlay.id = MODAL_ID;
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.setAttribute("data-c", "FullScreenCover");   // 整层＝全屏层容器（定位、层级、铺满由它给）
      overlay.setAttribute("data-open", "");
      var single = state.pending.length === 1 && !state.loading;
      var html;
      if (single) {
        var one = state.pending[0];
        overlay.className = "nweb-psy-overlay nweb-psy-one";
        html = "<section class='nweb-psy-alert' role='alertdialog'><b>" + esc(tr("ps.one.t", null, "确认删除以下 1 张照片")) + "</b>" +
          "<figure><img src='" + esc(one.thumb || "") + "' alt='' draggable='false'><figcaption>" + esc(shotLabel(one)) + "</figcaption></figure>" +
          "<p>" + esc(tr("ps.one.x", null, "这张在手机上已经删了，服务器上还在。删除后先进服务器回收站，30 天内可以恢复。")) + "</p>" + statusBlocks() +
          "<div class='nweb-psy-alertb'><button type='button' data-psc='keep-selected'>" + esc(tr("ps.keep", null, "保留")) + "</button><button type='button' class='red' data-psc='delete-selected'>" + esc(tr("ps.del", null, "删除")) + "</button></div></section>";
      } else {
        overlay.className = "nweb-psy-overlay nweb-psy-page";
        var page = currentPageItems();
        var selectedCount = selectedItems().length;
        html = "<header class='nweb-psy-top'><button type='button' class='nweb-psy-round' data-icon data-psc='close' aria-label='" + esc(tr("ps.close", null, "关闭")) + "'>" + icon("psl", "‹") + "</button><h2>" + esc(tr("ps.pk.title", null, "手机上已删除的照片")) + "</h2>" +
          "<button type='button' class='nweb-psy-cap' data-psc='invert'" + (state.pending.length ? "" : " disabled") + ">" + esc(tr("ps.pk.inv", null, "反选")) + "</button></header><div class='nweb-psy-body' data-c='ScrollView' data-bare>";
        if (state.loading) {
          html += "<div class='nweb-psy-status'>正在读取清单…</div>";
        } else if (state.error && !state.pending.length) {
          html += "<div class='nweb-psy-status nweb-psy-error'>" + esc(state.message || state.error) + "</div>";
        } else if (!state.pending.length) {
          html += statusBlocks() + "<div class='nweb-psy-status'>没有待确认的照片。</div>";
        } else {
          html += "<div class='nweb-psy-sec' data-c='Section' data-sticky><div class='nweb-psy-count' data-c='SectionHeader' role='status' aria-live='polite'></div>" + statusBlocks() +
            "<p class='nweb-psy-note'>" + esc(tr("ps.pk.note", null, "这些照片在手机上已经删了，服务器上还在。勾选的移到服务器回收站，30 天内可以恢复；没勾的保留，以后不再问。")) + "</p>";
          var lastKey = null, inGrid = false;
          page.forEach(function (item, j) {
            var i = state.page * 100 + j;
            var key = item.groupId + "|" + dayLabel(item);
            if (key !== lastKey) {
              if (inGrid) html += "</div>";
              lastKey = key;
              html += "<h3 class='nweb-psy-day'>" + esc(dayLabel(item)) + "</h3>" + (item.largeGroup ? "<p class='nweb-psy-large'>这一批照片一次性从手机上消失，默认不勾选；确定是你删的再勾选。</p>" : "") + "<div class='nweb-psy-grid' role='group'>";
              inGrid = true;
            }
            var on = !!state.selection[item.id];
            html += "<div class='nweb-psy-cell" + (on ? " on" : "") + "'><button type='button' class='nweb-psy-ck' role='checkbox' aria-checked='" + on + "' data-psc='toggle' data-id='" + esc(item.id) + "' data-i='" + i + "' aria-label='" + esc(shotLabel(item)) + "'><img src='" + esc(item.thumb || "") + "' alt='' loading='lazy' draggable='false'></button>" +
              "<s data-c='Overlay' data-align='fill'><i class='nweb-psy-mk' data-slot='br' aria-hidden='true'>✓</i><button type='button' class='nweb-psy-zm' data-slot='tl' data-psc='zoom' data-i='" + i + "' aria-label='" + esc(tr("ps.pk.zoom", null, "查看大图")) + "'>" + icon("pszm", "⤢") + "</button></s></div>";
          });
          if (inGrid) html += "</div>";
          if (state.pageCount > 1) html += "<nav class='nweb-psy-pages'><button type='button' data-psc='prev'" + (state.page <= 0 ? " disabled" : "") + ">上一页</button><span>" + (state.page + 1) + " / " + state.pageCount + "</span><button type='button' data-psc='next'" + (state.page + 1 >= state.pageCount ? " disabled" : "") + ">下一页</button></nav>";
          html += "</div>";
        }
        html += "</div>";
        if (state.pending.length) html += "<div class='nweb-psy-bar' data-c='SafeAreaInset' data-edge='bottom'><button type='button' class='nweb-psy-keep' data-psc='keep-all'>" + esc(tr("ps.pk.keepAll", null, "全部保留")) + "</button><button type='button' class='nweb-psy-delete' data-psc='delete-selected'" + (selectedCount ? "" : " disabled") + ">" + esc(tr("ps.pk.del", {n: selectedCount}, "删除勾选的（{n}）")) + "</button></div>";
      }
      overlay.innerHTML = html;
      // In the page's overlay layer #ov (as its own full-screen pages), so the App's native chrome bridge sees a
      // modal on top and stops drawing the tab bar and header buttons over the picker.
      (doc.getElementById("ov") || doc.body).appendChild(overlay);
      var body = overlay.querySelector(".nweb-psy-body");
      if (body && scrollTop) body.scrollTop = scrollTop;
      syncSelection();
      if (state.zoom >= 0) renderZoom(state.zoom);
      bindOverlay(overlay);
    }

    // Selection changes repaint only the ticks and counts, so the grid keeps its scroll position.
    function syncSelection() {
      var overlay = doc && doc.getElementById(MODAL_ID);
      if (!overlay) return;
      var n = selectedItems().length;
      var count = overlay.querySelector(".nweb-psy-count");
      if (count) count.textContent = tr("ps.pk.count", {n: n, m: state.pending.length}, "已选 {n} / 共 {m}") + (state.batchRemaining ? " · 剩余 " + state.batchRemaining + " 张未处理" : "");
      [].forEach.call(overlay.querySelectorAll(".nweb-psy-ck"), function (b) {
        var on = !!state.selection[b.getAttribute("data-id")];
        if (b.getAttribute("aria-checked") !== String(on)) { b.setAttribute("aria-checked", String(on)); b.parentNode.classList.toggle("on", on); }
      });
      var del = overlay.querySelector(".nweb-psy-page [data-psc='delete-selected']");
      if (del) { del.disabled = !n; del.textContent = tr("ps.pk.del", {n: n}, "删除勾选的（{n}）"); }
      var zc = overlay.querySelector("[data-psc='zoom-tick']");
      if (zc && state.zoom >= 0 && state.pending[state.zoom]) {
        var zon = !!state.selection[state.pending[state.zoom].id];
        zc.setAttribute("aria-checked", String(zon));
        zc.classList.toggle("on", zon);
      }
    }

    function flip(id) { if (state.selection[id]) delete state.selection[id]; else state.selection[id] = true; }
    function setRange(a, z, on) {
      if (a > z) { var x = a; a = z; z = x; }
      for (var i = a; i <= z; i++) { var it = state.pending[i]; if (!it) continue; if (on) state.selection[it.id] = true; else delete state.selection[it.id]; }
    }

    // The large view inside the picker: previous / next, tick, swipe.
    function renderZoom(i) {
      var overlay = doc && doc.getElementById(MODAL_ID);
      if (!overlay) return;
      var old = overlay.querySelector(".nweb-psy-lb");
      if (old) old.remove();
      var m = state.pending.length, it = state.pending[i];
      if (!it) { state.zoom = -1; return; }
      state.zoom = i;
      var on = !!state.selection[it.id];
      overlay.insertAdjacentHTML("beforeend", "<div class='nweb-psy-lb' data-c='FullScreenCover' data-open role='dialog' aria-modal='true' aria-label='" + esc(tr("ps.pk.zoom", null, "查看大图")) + "'>" +
        "<div class='nweb-psy-lbt'><button type='button' class='nweb-psy-round' data-icon data-psc='zoom-close' aria-label='" + esc(tr("ps.close", null, "关闭")) + "'>×</button><span>" + esc(tr("ps.pk.ofN", {i: i + 1, m: m}, "第 {i} 张，共 {m} 张")) + "<small>" + esc(shotLabel(it)) + "</small></span></div>" +
        "<div class='nweb-psy-lbi'><img src='" + esc(it.thumb || "") + "' alt='' draggable='false'></div>" +
        "<div class='nweb-psy-lbb'><button type='button' class='nweb-psy-round' data-icon data-psc='zoom-prev' aria-label='" + esc(tr("ps.pk.prev", null, "上一张")) + "'" + (i ? "" : " disabled") + ">‹</button>" +
        "<button type='button' class='nweb-psy-lbc" + (on ? " on" : "") + "' role='checkbox' aria-checked='" + on + "' data-psc='zoom-tick'><i aria-hidden='true'>✓</i>" + esc(tr("ps.pk.check", null, "勾选删除")) + "</button>" +
        "<button type='button' class='nweb-psy-round' data-icon data-psc='zoom-next' aria-label='" + esc(tr("ps.pk.next", null, "下一张")) + "'" + (i < m - 1 ? "" : " disabled") + ">›</button></div></div>");
    }

    function bindOverlay(overlay) {
      overlay.addEventListener("click", function (event) {
        if (event.target === overlay && overlay.classList.contains("nweb-psy-one")) { if (!state.busy) close(); return; }   // 点遮罩（整层本身）＝关
        var target = event.target.closest && event.target.closest("[data-psc]");
        if (!target) return;
        var action = target.getAttribute("data-psc");
        if (action === "zoom-close") { var zi = state.zoom; state.zoom = -1; var lb = overlay.querySelector(".nweb-psy-lb"); if (lb) lb.remove(); var c0 = overlay.querySelector(".nweb-psy-ck[data-i='" + zi + "']"); if (c0) c0.focus({preventScroll: true}); return; }
        if (action === "zoom-prev") return renderZoom(state.zoom - 1);
        if (action === "zoom-next") return renderZoom(state.zoom + 1);
        if (action === "zoom-tick") { var zt = state.pending[state.zoom]; if (zt) { flip(zt.id); state.last = state.zoom; } return syncSelection(); }
        if (action === "zoom") return renderZoom(Number(target.getAttribute("data-i")));
        if (state.busy) return;
        if (action === "close") return close();
        if (action === "toggle") {
          if (Date.now() - drag.at < 600) return;
          var i = Number(target.getAttribute("data-i")), it = state.pending[i];
          if (!it) return;
          if (event.shiftKey && state.last != null && state.pending[state.last]) setRange(state.last, i, !state.selection[it.id]); else flip(it.id);
          state.last = i;
          return syncSelection();
        }
        if (action === "invert") { state.pending.forEach(function (item) { flip(item.id); }); return syncSelection(); }
        if (action === "prev") { state.page = Math.max(0, state.page - 1); var b0 = overlay.querySelector(".nweb-psy-body"); if (b0) b0.scrollTop = 0; return renderModal(); }
        if (action === "next") { state.page = Math.min(state.pageCount - 1, state.page + 1); var b1 = overlay.querySelector(".nweb-psy-body"); if (b1) b1.scrollTop = 0; return renderModal(); }
        if (action === "keep-all") return keepAll().catch(function () {});
        if (action === "keep-selected") return keepSelected().catch(function () {});
        if (action === "delete-selected") return deleteSelected().catch(function () {});
        if (action === "protect-confirm") return confirmProtection().catch(function () {});
        if (action === "operation-status") return getOperation().catch(function () {});
        if (action === "undo") return undo().catch(function () {});
      });
      // Long-press a picture, keep the finger down and move: tick / untick everything in between (as the timeline's multi-select).
      overlay.addEventListener("pointerdown", function (e) {
        endDrag();
        var c = e.target.closest && e.target.closest(".nweb-psy-ck");
        if (!c || e.button > 0) return;
        var i = Number(c.getAttribute("data-i"));
        drag.lp = {x: e.clientX, y: e.clientY, id: e.pointerId, t: setTimeout(function () {
          drag.lp = null;
          var it = state.pending[i];
          if (!it) return;
          drag.at = Date.now();
          var on = !state.selection[it.id];
          drag.run = {id: e.pointerId, a: i, cur: i, on: on, base: Object.assign(Object.create(null), state.selection)};
          setRange(i, i, on);
          state.last = i;
          syncSelection();
          doc.addEventListener("touchmove", stopScroll, {passive: false});
          try { if (win.navigator && win.navigator.vibrate) win.navigator.vibrate(8); } catch (_) {}
        }, 450)};
      });
      overlay.addEventListener("pointermove", function (e) {
        var p = drag.lp, g = drag.run;
        if (p && e.pointerId === p.id && (Math.abs(e.clientX - p.x) > 8 || Math.abs(e.clientY - p.y) > 8)) { clearTimeout(p.t); drag.lp = null; }
        if (!g || e.pointerId !== g.id) return;
        drag.at = Date.now();
        var el = doc.elementFromPoint(e.clientX, e.clientY), c = el && el.closest && el.closest(".nweb-psy-ck");
        if (!c) return;
        var i = Number(c.getAttribute("data-i"));
        if (i === g.cur) return;
        g.cur = i;
        state.selection = Object.assign(Object.create(null), g.base);
        setRange(g.a, i, g.on);
        state.last = i;
        syncSelection();
      });
      ["pointerup", "pointercancel"].forEach(function (name) { overlay.addEventListener(name, function () { if (drag.run) drag.at = Date.now(); endDrag(); }); });
      overlay.addEventListener("contextmenu", function (e) { if (e.target.closest && e.target.closest(".nweb-psy-grid,.nweb-psy-lb,.nweb-psy-alert figure")) e.preventDefault(); });
      var swipe = null;
      overlay.addEventListener("pointerdown", function (e) { swipe = e.target.closest && e.target.closest(".nweb-psy-lbi") ? {x: e.clientX, y: e.clientY} : null; });
      overlay.addEventListener("pointerup", function (e) {
        if (!swipe) return;
        var dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
        swipe = null;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) renderZoom(state.zoom + (dx < 0 ? 1 : -1));
      });
    }

    var drag = {lp: null, run: null, at: 0};
    function stopScroll(e) { if (drag.run && e.cancelable) e.preventDefault(); }
    function endDrag() {
      if (drag.lp) { clearTimeout(drag.lp.t); drag.lp = null; }
      if (drag.run) { drag.run = null; if (doc) doc.removeEventListener("touchmove", stopScroll, {passive: false}); }
    }

    function ensureStyle() {
      if (!doc || doc.getElementById(STYLE_ID)) return;
      var style = doc.createElement("style");
      style.id = STYLE_ID;
      style.textContent = [
        "#" + OLD_BAR_ID + "{display:none!important}",
        // Side margins also clear the page's safe-area / native system column (--esl/--esr, as the page's own banners .offb; 没有外壳给的就取容器的 inset 减默认的 16).
        "#" + BAR_ID + "{--psy-p:16px;display:flex;align-items:center;gap:10px;width:calc(100% - 24px - var(--esl,calc(var(--dq-inset-leading) - var(--psy-p))) - var(--esr,calc(var(--dq-inset-trailing) - var(--psy-p))));margin:8px calc(12px + var(--esr,calc(var(--dq-inset-trailing) - var(--psy-p)))) 8px calc(12px + var(--esl,calc(var(--dq-inset-leading) - var(--psy-p))));padding:10px 13px;border:0;border-radius:16px;background:#fff3cd;color:#5b4300;text-align:left;font:inherit;box-shadow:0 1px 5px #0002}",
        "#" + BAR_ID + " b,#" + BAR_ID + " small{display:block}#" + BAR_ID + " small{margin-top:2px;font-size:12px;opacity:.8}#" + BAR_ID + " span:nth-child(2){flex:1}",
        ".nweb-psy-stale{display:inline-block;margin-left:6px;padding:0 6px;border-radius:6px;background:#5b430022;font-style:normal;font-weight:500;font-size:12px;vertical-align:1px}",
        "/* 整层是 FullScreenCover（定位、层级、铺满由容器给）；容器缺省黑底白字，这里改回页面色 */.nweb-psy-overlay{color:var(--ink,CanvasText);font:inherit;background:transparent}",
        ".nweb-psy-one{flex-direction:row;align-items:center;justify-content:center;padding:16px;background:#0006}",
        ".nweb-psy-alert{position:relative;flex:0 1 300px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);overflow:auto;padding:18px 0 0;border-radius:22px;text-align:center;background:color-mix(in srgb,var(--sxcard,Canvas) 88%,transparent);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);box-shadow:0 18px 60px #0006}",
        ".nweb-psy-alert>b{display:block;font-size:17px;line-height:22px}.nweb-psy-alert>b,.nweb-psy-alert>figure,.nweb-psy-alert>p{padding-inline:16px}.nweb-psy-alert figure{margin:12px 0 0;display:flex;flex-direction:column;align-items:center;gap:6px}",
        ".nweb-psy-alert figure img{display:block;max-width:100%;max-height:min(220px,34vh);border-radius:12px;object-fit:contain;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}",
        ".nweb-psy-alert figcaption{font-size:12px;opacity:.7}.nweb-psy-alert>p{margin:10px 0 14px;font-size:13px;line-height:18px}",
        ".nweb-psy-alertb{display:flex;margin:0;box-shadow:0 -.5px 0 #8886}.nweb-psy-alertb button{flex:1;min-height:46px;border:0;background:none;font:inherit;font-size:17px;color:var(--accent,#0a84ff)}.nweb-psy-alertb button+button{box-shadow:-.5px 0 0 #8886}.nweb-psy-alertb .red{color:var(--red-ink,#b20900);font-weight:600}",
        ".nweb-psy-page{display:flex;flex-direction:column;background:var(--page,Canvas)}",
        ".nweb-psy-top{display:flex;align-items:center;gap:10px;padding:calc(env(safe-area-inset-top) + 8px) calc(env(safe-area-inset-right) + 16px) 8px calc(env(safe-area-inset-left) + 16px)}",
        ".nweb-psy-top h2{flex:1;margin:0;font-size:17px;font-weight:600;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".nweb-psy-round{flex:none;min-width:44px;min-height:44px;--dq-icon-size:18px;border-radius:50%;border:0;display:grid;place-items:center;font-size:24px;line-height:1;color:inherit;background:rgba(120,120,128,.16)}.nweb-psy-round:disabled{opacity:.35}",
        ".nweb-psy-cap{flex:none;min-width:64px;min-height:44px;padding:0 16px;border-radius:22px;border:0;font:inherit;font-weight:600;color:inherit;background:rgba(120,120,128,.16)}",
        "/* 正文是 ScrollView[data-bare]（本页自己留好内边距，只借容器的吸顶段头）；bare 缺省 flex:none，这里写回铺满 */.nweb-psy-overlay>.nweb-psy-body[data-bare]{flex:1 1 0;min-height:0;overflow:auto;-webkit-overflow-scrolling:touch;padding:0 env(safe-area-inset-right) calc(env(safe-area-inset-bottom) + 96px) env(safe-area-inset-left)}.nweb-psy-sec{display:block}",
        "/* 已选条数是 Section[data-sticky] 的 SectionHeader（吸顶由容器给） */.nweb-psy-overlay .nweb-psy-sec[data-sticky]>.nweb-psy-count[data-c=SectionHeader]{padding:8px 16px;font-weight:600;font-size:15px;line-height:normal;color:inherit;background:var(--page,Canvas);font-variant-numeric:tabular-nums}",
        ".nweb-psy-note{margin:0 16px 4px;font-size:13px;line-height:18px;opacity:.7}.nweb-psy-day{margin:14px 16px 6px;font-size:15px;font-weight:600}.nweb-psy-large{margin:0 16px 6px;font-size:13px;line-height:18px;color:#a26b00}",
        ".nweb-psy-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:2px;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}",
        "@media (min-width:900px){.nweb-psy-body>*{max-width:1080px;margin-left:auto;margin-right:auto}.nweb-psy-grid{grid-template-columns:repeat(auto-fill,minmax(120px,1fr))}}",
        ".nweb-psy-cell{position:relative;aspect-ratio:1}.nweb-psy-ck{width:100%;height:100%;padding:0;border:0;background:rgba(120,120,128,.15);display:block;-webkit-tap-highlight-color:transparent;touch-action:pan-y}",
        ".nweb-psy-ck img{width:100%;height:100%;object-fit:cover;display:block;-webkit-user-drag:none;pointer-events:none;transition:opacity .15s}.nweb-psy-cell:not(.on) .nweb-psy-ck img{opacity:.55}",
        "/* 对勾和放大钮是格子上的 Overlay 槽（br／tl），位置由容器给 */.nweb-psy-mk{--dq-slot-pad:6px;min-width:24px;min-height:24px;justify-content:center;border-radius:50%;font-style:normal;font-size:14px;font-weight:700;color:transparent;box-shadow:0 0 0 1.5px #fff inset,0 1px 3px rgba(0,0,0,.3);background:rgba(0,0,0,.18)}.nweb-psy-cell.on .nweb-psy-mk{background:#ff3b30;color:#fff}",
        ".nweb-psy-zm .ic,.nweb-psy-round .ic{stroke:currentColor}.nweb-psy-zm{--dq-slot-pad:4px;--dq-slot-icon:18px;pointer-events:auto!important;min-width:32px;min-height:32px;justify-content:center;border-radius:50%;background:rgba(0,0,0,.32);color:#fff;border:0;padding:0;font-size:15px}",
        "/* 底栏是 SafeAreaInset[data-edge=bottom]（贴底、层级由容器给）；这里写回原来贴边的玻璃条，不要容器的渐隐垫层 */.nweb-psy-overlay>.nweb-psy-bar[data-edge=bottom]{bottom:0;align-items:stretch;gap:10px;padding:10px calc(env(safe-area-inset-right) + 16px) calc(env(safe-area-inset-bottom) + 12px) calc(env(safe-area-inset-left) + 16px);background:color-mix(in srgb,var(--page,Canvas) 86%,transparent);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);box-shadow:0 -.5px 0 rgba(0,0,0,.15)}",
        ".nweb-psy-bar::before{display:none}.nweb-psy-bar button{flex:1;min-height:50px;border-radius:25px;font:inherit;font-weight:600;font-size:16px;border:0;color:inherit;background:rgba(120,120,128,.16)}.nweb-psy-bar .nweb-psy-delete{background:#ff3b30;color:#fff}.nweb-psy-bar .nweb-psy-delete:disabled{opacity:.4}",
        "@media (min-width:900px){.nweb-psy-bar{justify-content:center}.nweb-psy-bar button{flex:0 1 300px}}",
        ".nweb-psy-status,.nweb-psy-message,.nweb-psy-protect,.nweb-psy-unknown{margin:8px 16px;padding:10px 12px;border-radius:14px;background:rgba(120,120,128,.12);font-size:14px;line-height:19px}.nweb-psy-error{color:#c00}",
        ".nweb-psy-protect{background:#ff9f0a22}.nweb-psy-protect p,.nweb-psy-unknown p{margin:4px 0 8px}",
        ".nweb-psy-protect button,.nweb-psy-unknown button,.nweb-psy-pages button{border:1px solid #8885;background:transparent;border-radius:10px;padding:7px 11px;color:inherit;font:inherit}",
        ".nweb-psy-undo{text-align:center;margin:8px 0}.nweb-psy-undo button{border:0;background:transparent;color:var(--accent,#0a84ff);padding:8px;font:inherit;font-weight:600}",
        ".nweb-psy-pages{display:flex;align-items:center;justify-content:center;gap:12px;margin:14px 16px}",
        "/* 大图层是嵌在整层里的 FullScreenCover（缺省黑底白字、纵排，正好是原来的样子） */.nweb-psy-lb{background:#000;color:#fff}",
        ".nweb-psy-lbt{display:flex;align-items:center;gap:12px;padding:calc(env(safe-area-inset-top) + 8px) calc(env(safe-area-inset-right) + 16px) 8px calc(env(safe-area-inset-left) + 16px)}",
        ".nweb-psy-lbt span{font-weight:600;font-size:15px;display:flex;flex-direction:column;font-variant-numeric:tabular-nums}.nweb-psy-lbt small{font-weight:400;font-size:12px;opacity:.75}",
        ".nweb-psy-lbi{flex:1;min-height:0;display:grid;place-items:center;padding:8px;touch-action:pan-y}.nweb-psy-lbi img{max-width:100%;max-height:100%;object-fit:contain;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}",
        ".nweb-psy-lbb{display:flex;align-items:center;justify-content:center;gap:18px;padding:10px 16px calc(env(safe-area-inset-bottom) + 16px)}.nweb-psy-lb .nweb-psy-round{background:rgba(255,255,255,.16);color:#fff}",
        ".nweb-psy-lbc{display:flex;align-items:center;gap:8px;min-height:46px;padding:0 18px;border-radius:23px;border:0;font:inherit;font-weight:600;color:#fff;background:rgba(255,255,255,.16)}",
        ".nweb-psy-lbc i{min-width:22px;min-height:22px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:13px;color:transparent;box-shadow:0 0 0 1.5px currentColor inset}.nweb-psy-lbc.on i{background:#ff3b30;color:#fff;box-shadow:none}",
        "@media (prefers-reduced-motion:reduce){.nweb-psy-ck img{transition:none}}"
      ].join("");
      (doc.head || doc.documentElement).appendChild(style);
    }

    function open() {
      if (!usable()) return Promise.resolve(null);
      state.requestToken += 1;
      state.snapshotId = null;
      state.pending = [];
      if (state.owner !== accountKey()) {
        state.undoOperation = null;
        state.unknownOperation = null;
        state.count = 0;
        state.summaryAt = 0;
      }
      state.owner = accountKey();
      state.zoom = -1;
      state.sessionKey = state.owner;
      state.modal = true;
      state.loading = true;
      state.message = "";
      state.error = "";
      renderModal();
      return summary().then(function () { return loadPending(); }).then(function (items) {
        if (!sessionCurrent(state.requestToken, state.sessionKey)) return null;
        state.loading = false;
        renderModal();
        return items;
      }).catch(function (error) {
        if (!sessionCurrent(state.requestToken, state.sessionKey)) return null;
        state.loading = false;
        state.error = errorCode(error);
        state.message = errorMessage(error);
        renderModal();
        return null;
      });
    }

    function close() {
      state.requestToken += 1;
      state.modal = false;
      state.sessionKey = "";
      state.busy = false;
      state.protection = null;
      state.zoom = -1;
      endDrag();
      if (doc) {
        var overlay = doc.getElementById(MODAL_ID);
        if (overlay) overlay.remove();
      }
    }

    function mount() {
      if (!alive || !usable() || !photosPage()) {
        if (!usable()) close();
        if (!photosPage()) photoPageWasVisible = false;
        if (doc) {
          var old = doc.getElementById(BAR_ID);
          if (old) old.remove();
        }
        return;
      }
      ensureStyle();
      renderBar();
      if (state.modal && !doc.getElementById(MODAL_ID)) close();   // the page cleared #ov (shut()): the picker is gone
      if (state.owner !== accountKey()) {
        close();
        state.owner = accountKey();
        state.count = 0;
        state.cached = false;
        state.summaryAt = 0;
        state.undoOperation = null;
        state.unknownOperation = null;
        photoPageWasVisible = false;
        loadCount();
        renderBar();
      }
      var entered = !photoPageWasVisible;
      photoPageWasVisible = true;
      if (entered) summary();
    }

    function start() {
      if (alive || !doc) return api;
      alive = true;
      var onNativeChange = function () {
        if (state.sessionKey && accountKey() !== state.sessionKey) close();
        state.summaryAt = 0;
        mount();
        if (photosPage()) summary();
      };
      var onNative = function (event) {
        var detail = event && event.detail || {};
        if (detail.type === "phoneSync.changed") onNativeChange();
      };
      var onVisible = function () {
        if (doc.hidden || doc.visibilityState === "hidden") return close();
        state.summaryAt = 0;
        mount();
        if (photosPage()) summary();
      };
      var onRoute = function () { mount(); };
      var bindPageHooks = function () {
        if (win.PHX && typeof win.PHX.on === "function") win.PHX.on("draw", onRoute);
        if (win.addEventListener) {
          win.addEventListener("nwebnativechange", onNativeChange);
          win.addEventListener("nwebnative", onNative);
          win.addEventListener("popstate", onRoute);
          win.addEventListener("hashchange", onRoute);
          win.addEventListener("pageshow", onRoute);
        }
        doc.addEventListener("visibilitychange", onVisible);
        if (doc.readyState !== "loading") mount();
      };
      if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", bindPageHooks, {once: true}); else bindPageHooks();
      state._onNativeChange = onNativeChange;
      state._onNative = onNative;
      state._onVisible = onVisible;
      state._onRoute = onRoute;
      return api;
    }

    function stop() {
      alive = false;
      if (win.removeEventListener) {
        if (state._onNativeChange) win.removeEventListener("nwebnativechange", state._onNativeChange);
        if (state._onNative) win.removeEventListener("nwebnative", state._onNative);
        if (state._onRoute) {
          win.removeEventListener("popstate", state._onRoute);
          win.removeEventListener("hashchange", state._onRoute);
          win.removeEventListener("pageshow", state._onRoute);
        }
      }
      if (state._onVisible) doc.removeEventListener("visibilitychange", state._onVisible);
      close();
      if (doc) {
        var bar = doc.getElementById(BAR_ID), style = doc.getElementById(STYLE_ID);
        if (bar) bar.remove();
        if (style) style.remove();
      }
    }

    var api = {
      state: state,
      start: start,
      stop: stop,
      mount: mount,
      open: open,
      close: close,
      refreshSummary: summary,
      loadPending: loadPending,
      toggle: function (id) { if (state.selection[id]) delete state.selection[id]; else state.selection[id] = true; renderModal(); },
      invert: function () { state.pending.forEach(function (item) { if (state.selection[item.id]) delete state.selection[item.id]; else state.selection[item.id] = true; }); renderModal(); },
      keepAll: keepAll,
      keepSelected: keepSelected,
      deleteSelected: deleteSelected,
      confirmProtection: confirmProtection,
      getOperation: getOperation,
      undo: undo,
      render: renderModal,
    };
    return api;
  }

  // Unconditional: an older App's injected copy has already set NWEBPhoneSync / __nwebPhoneSyncController.
  root.NWEBPhoneSync = {createController: makeController};
  if (root.document) {
    root.__nwebPhoneSyncWeb = makeController({win: root, document: root.document});
    root.__nwebPhoneSyncWeb.start();
  }
})(typeof window !== "undefined" ? window : globalThis);
