/*
 * T-024 real pending-deletion surface.
 *
 * The native shell injects this file at document start through PhoneSyncWeb.
 * It deliberately owns only the web-side pending list and decisions API; the
 * native phone-sync bridge remains the owner of PhotoKit discovery and local
 * space release.  The controller is exposed on NWEBPhoneSync so the offline
 * command-line test can exercise the exact request/confirmation path without
 * opening a socket.
 */
(function (root) {
  "use strict";

  var PAGE_SIZE = 200;
  var MAX_PAGES = 50;
  var STYLE_ID = "nweb-phone-sync-style";
  var BAR_ID = "nweb-phone-sync-bar";
  var MODAL_ID = "nweb-phone-sync-modal";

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
      requestToken: 0,
      sessionKey: "",
    };
    var photoPageWasVisible = false;
    var alive = false;

    function capability() {
      var native = win.NWEB_NATIVE || {};
      return native.caps && native.caps.phoneSync || null;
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
        bar.addEventListener("click", function () { open(); });
        host.insertBefore(bar, host.firstChild);
      }
      bar.innerHTML = "<span class='nweb-ps-icon' aria-hidden='true'>▣</span><span><b>手机上已删除 " + esc(state.count) + " 张，请确认</b><small>服务器上还在；不点不会删除</small></span><span aria-hidden='true'>›</span>";
    }

    function renderModal() {
      if (!doc) return;
      var old = doc.getElementById(MODAL_ID);
      if (old) old.remove();
      if (!state.modal) return;
      ensureStyle();
      var overlay = doc.createElement("div");
      overlay.id = MODAL_ID;
      overlay.className = "nweb-ps-overlay";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      var page = currentPageItems();
      var selectedCount = selectedItems().length;
      var single = state.pending.length === 1;
      var html = "<div class='nweb-ps-dialog'><header><div><h2>请确认手机上已删除的照片</h2><p>服务器上的照片不会自动删除。</p></div><button type='button' data-ps='close' aria-label='关闭'>×</button></header>";
      if (state.loading) {
        html += "<div class='nweb-ps-status'>正在读取清单…</div>";
      } else if (state.error && !state.pending.length) {
        html += "<div class='nweb-ps-status nweb-ps-error'>" + esc(state.message || state.error) + "</div>";
      } else if (!state.pending.length) {
        html += "<div class='nweb-ps-status'>没有待确认的照片。</div>";
      } else {
        if (state.message) html += "<div class='nweb-ps-message' role='status'>" + esc(state.message) + "</div>";
        if (state.protection) {
          html += "<div class='nweb-ps-protect'><b>需要再次确认</b><p>其中一些照片仍被动态、收藏或评分使用。仍要把它们移入服务器回收站吗？</p><button type='button' data-ps='protect-confirm'>确认仍要删除</button></div>";
        }
        if (state.unknownOperation) {
          html += "<div class='nweb-ps-unknown'><b>结果未知</b><p>没有再次发送删除请求。</p><button type='button' data-ps='operation-status'>查看操作状态</button></div>";
        }
        html += "<div class='nweb-ps-toolbar'><span>已载入 " + esc(state.pending.length) + " 张" + (state.batchRemaining ? " · 剩余 " + esc(state.batchRemaining) + " 张未处理" : "") + "</span><button type='button' data-ps='invert'>反选</button></div>";
        if (single && page[0]) {
          var one = page[0];
          html += "<div class='nweb-ps-single'><img src='" + esc(one.thumb || "") + "' alt=''><p>" + esc(one.takenAt || one.groupDate || "") + "</p></div>";
        } else {
          html += "<div class='nweb-ps-grid'>";
          var lastGroup = null;
          page.forEach(function (item) {
            if (item.groupId !== lastGroup) {
              lastGroup = item.groupId;
              html += "<div class='nweb-ps-group'><b>" + esc(item.groupDate || "") + "</b>" + (item.largeGroup ? "<small>这一批照片一次性从手机上消失，默认不勾选；确定是你删的再勾选。</small>" : "") + "</div>";
            }
            var on = !!state.selection[item.id];
            html += "<button type='button' class='nweb-ps-card" + (on ? " selected" : "") + "' data-ps='toggle' data-id='" + esc(item.id) + "' aria-pressed='" + on + "'><img src='" + esc(item.thumb || "") + "' alt=''><span>" + esc(item.takenAt || item.groupDate || "") + "</span><i>" + (on ? "✓" : "") + "</i></button>";
          });
          html += "</div>";
        }
        if (state.pageCount > 1) html += "<nav class='nweb-ps-pages'><button type='button' data-ps='prev'" + (state.page <= 0 ? " disabled" : "") + ">上一页</button><span>" + (state.page + 1) + " / " + state.pageCount + "</span><button type='button' data-ps='next'" + (state.page + 1 >= state.pageCount ? " disabled" : "") + ">下一页</button></nav>";
        html += "<footer>";
        if (single) html += "<button type='button' class='nweb-ps-keep' data-ps='keep-selected'>保留</button><button type='button' class='nweb-ps-delete' data-ps='delete-selected'>删除</button>";
        else html += "<button type='button' class='nweb-ps-keep' data-ps='keep-all'>全部保留</button><button type='button' class='nweb-ps-delete' data-ps='delete-selected'" + (selectedCount ? "" : " disabled") + ">删除勾选的（" + selectedCount + "）</button>";
        html += "</footer>";

      }
      if (state.undoOperation) html += "<div class='nweb-ps-undo'><button type='button' data-ps='undo'>撤销这次删除</button></div>";
      html += "</div>";
      overlay.innerHTML = html;
      doc.body.appendChild(overlay);
      overlay.addEventListener("click", function (event) {
        var target = event.target.closest && event.target.closest("[data-ps]");
        if (!target || state.busy) return;
        var action = target.getAttribute("data-ps");
        if (action === "close") return close();
        if (action === "toggle") {
          var id = target.getAttribute("data-id");
          if (state.selection[id]) delete state.selection[id]; else state.selection[id] = true;
          return renderModal();
        }
        if (action === "invert") {
          state.pending.forEach(function (item) { if (state.selection[item.id]) delete state.selection[item.id]; else state.selection[item.id] = true; });
          return renderModal();
        }
        if (action === "prev") { state.page = Math.max(0, state.page - 1); return renderModal(); }
        if (action === "next") { state.page = Math.min(state.pageCount - 1, state.page + 1); return renderModal(); }
        if (action === "keep-all") return keepAll().catch(function () {});
        if (action === "keep-selected") return keepSelected().catch(function () {});
        if (action === "delete-selected") return deleteSelected().catch(function () {});
        if (action === "protect-confirm") return confirmProtection().catch(function () {});
        if (action === "operation-status") return getOperation().catch(function () {});
        if (action === "undo") return undo().catch(function () {});
      });
    }

    function ensureStyle() {
      if (!doc || doc.getElementById(STYLE_ID)) return;
      var style = doc.createElement("style");
      style.id = STYLE_ID;
      style.textContent = "#" + BAR_ID + "{display:flex;align-items:center;gap:10px;width:calc(100% - 24px);margin:8px 12px;padding:10px 13px;border:0;border-radius:16px;background:#fff3cd;color:#5b4300;text-align:left;font:inherit;box-shadow:0 1px 5px #0002}#" + BAR_ID + " b,#" + BAR_ID + " small{display:block}#" + BAR_ID + " small{margin-top:2px;font-size:12px;opacity:.8}#" + BAR_ID + " span:nth-child(2){flex:1}.nweb-ps-overlay{position:fixed;z-index:2147483000;inset:0;background:#0008;display:flex;align-items:center;justify-content:center;padding:16px}.nweb-ps-dialog{width:min(720px,100%);max-height:min(92vh,900px);overflow:auto;background:Canvas;color:CanvasText;border-radius:22px;padding:16px;box-shadow:0 18px 70px #0008}.nweb-ps-dialog header,.nweb-ps-dialog footer,.nweb-ps-toolbar,.nweb-ps-pages{display:flex;align-items:center;gap:10px}.nweb-ps-dialog header{justify-content:space-between}.nweb-ps-dialog h2{margin:0;font-size:20px}.nweb-ps-dialog p{margin:4px 0 0;opacity:.72}.nweb-ps-dialog header button{border:0;background:transparent;font-size:28px}.nweb-ps-toolbar{justify-content:space-between;margin:14px 0 8px}.nweb-ps-toolbar button,.nweb-ps-pages button,.nweb-ps-protect button,.nweb-ps-unknown button{border:1px solid #8885;background:transparent;border-radius:10px;padding:7px 11px;color:inherit}.nweb-ps-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}.nweb-ps-group{grid-column:1/-1;padding:10px 2px 3px;border-bottom:1px solid #8884}.nweb-ps-group small{display:block;margin-top:3px;color:#8b5a00}.nweb-ps-single{text-align:center;padding:10px 0 18px}.nweb-ps-single img{display:block;max-width:100%;max-height:55vh;margin:0 auto;border-radius:14px;object-fit:contain;background:#8882}.nweb-ps-single p{margin-top:8px}.nweb-ps-card{position:relative;min-width:0;padding:0;border:2px solid transparent;border-radius:12px;overflow:hidden;background:#8882;color:inherit;text-align:left}.nweb-ps-card.selected{border-color:#e33}.nweb-ps-card img{display:block;width:100%;aspect-ratio:1;object-fit:cover;background:#ddd}.nweb-ps-card span{display:block;padding:3px 5px;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.nweb-ps-card i{position:absolute;right:5px;top:5px;width:23px;height:23px;border-radius:50%;background:#d33;color:#fff;text-align:center;font-style:normal}.nweb-ps-pages{justify-content:center;margin:12px}.nweb-ps-dialog footer{position:sticky;bottom:0;padding-top:12px;background:Canvas}.nweb-ps-dialog footer button{flex:1;border:0;border-radius:12px;padding:11px;font:inherit}.nweb-ps-keep{background:#8883;color:inherit}.nweb-ps-delete{background:#d33;color:#fff}.nweb-ps-delete:disabled{opacity:.4}.nweb-ps-status,.nweb-ps-message,.nweb-ps-protect,.nweb-ps-unknown{margin:14px 0;padding:12px;border-radius:12px;background:#8882}.nweb-ps-protect{background:#fff3cd;color:#5b4300}.nweb-ps-unknown{background:#f8d7da;color:#842029}.nweb-ps-protect button,.nweb-ps-unknown button{margin-top:8px;background:Canvas;color:inherit}.nweb-ps-undo{text-align:center;margin-top:12px}.nweb-ps-undo button{border:0;background:transparent;color:#06c;padding:8px;font:inherit}@media(max-width:480px){.nweb-ps-grid{grid-template-columns:repeat(3,minmax(0,1fr))}.nweb-ps-dialog{border-radius:18px;padding:12px}}";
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
      if (state.owner !== accountKey()) {
        close();
        state.owner = accountKey();
        state.count = 0;
        state.summaryAt = 0;
        state.undoOperation = null;
        state.unknownOperation = null;
        photoPageWasVisible = false;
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

  root.NWEBPhoneSync = root.NWEBPhoneSync || {createController: makeController};
  if (root.document && !root.__nwebPhoneSyncController) {
    root.__nwebPhoneSyncController = makeController({win: root, document: root.document});
    root.__nwebPhoneSyncController.start();
  }
})(typeof window !== "undefined" ? window : globalThis);
