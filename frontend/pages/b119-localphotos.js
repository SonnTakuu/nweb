/* ================= b119: local Photos in the Immich timeline (2.9) =================
   Contract: the local-photo bridge supplies only local-only rows and data: thumbnails;
   the browser never sends a local: id to NWEB or Immich.  The native
   bridge supplies only the local-only rows and data: thumbnails; server timeline
   rows remain the source of truth for everything else.

   This block is deliberately an adapter around FI2/b56.  It is inserted after the
   timeline and backup blocks have been spliced, so the existing b56 virtual layout,
   glass cells, and b62 cloud mark keep their ownership.  The adapter is inert in a
   browser, PWA, Emby source, or an older shell without localPhotos v1.
*/
(function () {
  var LP = {
    placeholder: "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=",
    generation: 0,
    meta: null,
    metaAt: 0,
    metaPromise: null,
    thumbs: new Map(),
    thumbPending: {},
    epoch: 0,
    permission: "undetermined",
    error: null,
    active: false,
    refreshTimer: 0
  };

  function lpImmich() {
    try {
      return typeof phxImm !== "function" || !!phxImm();
    } catch (_) {
      return false;
    }
  }

  function lpCap() {
    var n = window.NWEB_NATIVE, c = n && n.caps && n.caps.localPhotos;
    if (!n || n.platform !== "ios" || !c || +c.version !== 1 ||
        typeof window.NWEB_NATIVE_CALL !== "function" || !meU() || !lpImmich() || TL.s && TL.s.pid) return null;
    return c;
  }

  function lpOn() {
    var on = !!lpCap();
    if (on) LP.active = true;
    return on;
  }

  function lpDropLocalCache() {
    LP.epoch++;
    LP.meta = null;
    LP.metaPromise = null;
    if (LP.previewList) {
      if (CBL.l === LP.previewList) { cbLbOff(); CBL.l = []; }
      LP.previewList = null;
    }
    LP.thumbs.clear();
    LP.thumbPending = {};
    for (var lid in LMI) if (lid.indexOf("local:") === 0) delete LMI[lid];
    for (var did in LPD) if (did.indexOf("local:") === 0) delete LPD[did];
    for (var sid in S.sel) if (sid.indexOf("local:") === 0) delete S.sel[sid];
    if (PV.lv && PV.lv.items && PV.lv.items.some(lpIsLocal)) {
      try { shut(); } catch (_) {}
    }
    if (TL.S) for (var tk in TL.S) {
      var state = TL.S[tk];
      if (!state || state.pid) continue;
      state.meta = "idle"; state.err = null; state.busy = false;
      state.B = []; state.ix = {}; state.total = 0; state.H = 0; state.n = 0; state.cols = 0;
    }
  }

  function lpBridge(type, payload) {
    var epoch = LP.epoch, uid = meU()?.id;
    function current() { return epoch === LP.epoch && uid === meU()?.id && lpOn(); }
    return Promise.resolve().then(function () {
      if (!current()) throw aerr(409, "stale_local_photo");
      return window.NWEB_NATIVE_CALL(type, payload || {});
    }).then(function (result) {
      if (!current()) throw aerr(409, "stale_local_photo");
      return result;
    });
  }

  function lpNote(r) {
    var previous = LP.permission;
    if (r && r.permission != null) LP.permission = String(r.permission);
    if (previous !== LP.permission && (LP.permission === "denied" || LP.permission === "undetermined")) lpDropLocalCache();
    return r || {};
  }

  function lpKind() {
    var k = lpkind();
    return k === "photo" ? "image" : k === "video" ? "video" : null;
  }

  function lpMonth(it) {
    var d = tlDay(it);
    return d ? d.slice(0, 7) + "-01" : "";
  }

  function lpSort(a, b) {
    var at = Date.parse(a && a.takenAt), bt = Date.parse(b && b.takenAt);
    var ao = a && isFinite(+a.tzOffsetHours) ? +a.tzOffsetHours : 0;
    var bo = b && isFinite(+b.tzOffsetHours) ? +b.tzOffsetHours : 0;
    if (isNaN(at)) at = -Infinity;
    if (isNaN(bt)) bt = -Infinity;
    var av = at + ao * 36e5, bv = bt + bo * 36e5;
    if (av !== bv) return bv - av;
    return String(a && a.id || "").localeCompare(String(b && b.id || ""));
  }

  function lpSafeItem(x, key, wantedKind) {
    if (!x || x.localOnly !== true || typeof x.id !== "string" ||
        x.id.indexOf("local:") !== 0 || !x.takenAt || isNaN(Date.parse(x.takenAt))) return null;
    var kind = x.kind === "video" ? "video" : x.kind === "image" ? "photo" : null;
    if (!kind || wantedKind && kind !== (wantedKind === "image" ? "photo" : "video")) return null;
    var w = +x.width, h = +x.height, ratio = w > 0 && h > 0 ? w / h : +x.ratio;
    if (!(ratio > 0) || !isFinite(ratio)) ratio = 1;
    var off = x.tzOffsetHours == null ? null : +x.tzOffsetHours;
    if (off == null || !isFinite(off)) off = null;
    var duration = kind === "video" && x.duration != null ? +x.duration : null;
    if (duration != null && (!isFinite(duration) || duration < 0)) duration = null;
    var id = x.id, thumb = LP.placeholder;
    return {
      id: id,
      localId: id,
      localOnly: true,
      kind: kind,
      ratio: ratio,
      w: w > 0 ? Math.round(w) : Math.round(ratio * 1000),
      h: h > 0 ? Math.round(h) : 1000,
      takenAt: String(x.takenAt),
      tzOffsetHours: off,
      thumb: thumb,
      thumbhash: null,
      read: false,
      fav: false,
      mine: true,
      live: !!x.live,
      stack: null,
      duration: duration,
      city: x.city == null ? null : String(x.city),
      _lpMonth: key
    };
  }

  function lpReadBuckets(kind) {
    if (!lpOn()) return Promise.resolve(null);
    var now = Date.now(), cacheKey = kind || "all";
    if (LP.meta && LP.meta.kind === cacheKey && now - LP.metaAt < 20000) return Promise.resolve(LP.meta);
    if (LP.metaPromise && LP.metaPromise.kind === cacheKey) return LP.metaPromise;
    var p = lpBridge("localPhotos.buckets", kind ? {kind: kind} : {}).then(function (r) {
      r = lpNote(r);
      var seen = {}, buckets = [], total = 0;
      (Array.isArray(r.buckets) ? r.buckets : []).forEach(function (b) {
        var key = b && String(b.key || "");
        var n = b && +b.count;
        if (!/^\d{4}-\d\d-01$/.test(key) || !isFinite(n) || n <= 0 || seen[key]) return;
        seen[key] = 1;
        n = Math.floor(n);
        buckets.push({key: key, count: n});
        total += n;
      });
      buckets.sort(function (a, b) { return b.key.localeCompare(a.key); });
      var out = {kind: cacheKey, permission: LP.permission, buckets: buckets,
        total: isFinite(+r.total) ? Math.max(0, +r.total) : total};
      LP.generation++;
      LP.meta = out;
      LP.metaAt = Date.now();
      LP.error = null;
      return out;
    }).catch(function (e) {
      LP.error = e;
      /* A missing/denied bridge is a normal browser-like state. Do not take the
         server timeline down with it, and do not invent a permission prompt. */
      return {kind: cacheKey, permission: LP.permission, buckets: [], total: 0, failed: true};
    });
    p.kind = cacheKey;
    LP.metaPromise = p;
    return p.then(function (r) { if (LP.metaPromise === p) LP.metaPromise = null; return r; });
  }

  function lpPage(key, kind, offset, out) {
    var p = {key: key, offset: offset, limit: 200};
    if (kind) p.kind = kind;
    return lpBridge("localPhotos.list", p).then(function (r) {
      r = lpNote(r);
      var rows = Array.isArray(r.items) ? r.items : [];
      for (var i = 0; i < rows.length; i++) {
        var it = lpSafeItem(rows[i], key, kind);
        if (it && lpMonth(it) === key) out.push(it);
      }
      if (r.nextOffset == null) return out;
      var next = +r.nextOffset;
      if (!isFinite(next) || next < 0 || next <= offset || next > 10000000) return out;
      return lpPage(key, kind, Math.floor(next), out);
    });
  }

  function lpList(key) {
    if (!lpOn()) return Promise.resolve([]);
    var epoch = LP.epoch, kind = lpKind();
    return lpPage(key, kind, 0, []).then(function (items) {
      if (epoch !== LP.epoch) return [];
      var seen = {}, unique = [];
      /* Recent-added is an insertion-order view. Never rewrite it by capture
         time; recent-taken and the ordinary timeline use the capture order. */
      if (typeof photoTimelineOrder !== "function" || photoTimelineOrder() !== "createdAt") items.sort(lpSort);
      items.forEach(function (it) {
        if (seen[it.id]) return;
        seen[it.id] = 1;
        unique.push(it);
      });
      return unique;
    }).catch(function (e) {
      LP.error = e;
      /* The server rows remain usable if one iCloud/PhotoKit item disappears
         between buckets() and list(). A later native/visibility refresh retries. */
      return [];
    });
  }

  function lpServerItem(id) { return typeof id === "string" && id.indexOf("local:") !== 0; }
  function lpIsLocal(it) { return !!(it && it.localOnly === true && typeof it.id === "string" && it.id.indexOf("local:") === 0); }

  function lpMergeMeta(server, local) {
    server = server || {};
    if (!local || local.failed || !lpOn() || local.permission === "denied" || local.permission === "undetermined") return server;
    var map = {}, out = [], total = 0;
    (Array.isArray(server.buckets) ? server.buckets : []).forEach(function (b) {
      if (!b || !/^\d{4}-\d\d-01$/.test(String(b.key || ""))) return;
      var key = String(b.key), n = Math.max(0, Math.floor(+b.count || 0));
      map[key] = {key: key, count: n};
    });
    (local.buckets || []).forEach(function (b) {
      if (!b || !b.key) return;
      if (!map[b.key]) map[b.key] = {key: b.key, count: 0};
      map[b.key].count += Math.max(0, Math.floor(+b.count || 0));
    });
    Object.keys(map).sort(function (a, b) { return b.localeCompare(a); }).forEach(function (key) {
      if (map[key].count > 0) { out.push(map[key]); total += map[key].count; }
    });
    var result = {};
    for (var k in server) result[k] = server[k];
    result.buckets = out;
    result.total = isFinite(+server.total) ? Math.max(0, +server.total) + Math.max(0, +local.total || 0) : total;
    return result;
  }

  function lpMergeBucket(server, key, localItems) {
    server = server || {key: key, items: []};
    var rows = (Array.isArray(server.items) ? server.items : []).slice();
    (localItems || []).forEach(function (it) { rows.push(it); });
    /* Keep recent-added in server/bridge order. Other timeline modes are
       capture-time views and must re-sort when later server pages append. */
    if (typeof photoTimelineOrder !== "function" || photoTimelineOrder() !== "createdAt") rows.sort(lpSort);
    var seen = {}, out = [];
    rows.forEach(function (it) {
      if (!it || it.id == null || seen[it.id]) return;
      seen[it.id] = 1;
      out.push(it);
    });
    var result = {};
    for (var k in server) result[k] = server[k];
    result.key = key;
    result.items = out;
    result._lpMixed = localItems && localItems.length > 0;
    return result;
  }

  function lpThumb(id) {
    if (LP.thumbs.has(id)) return Promise.resolve(LP.thumbs.get(id));
    if (!lpOn()) return Promise.reject(aerr(0, "feature_unavailable"));
    if (LP.thumbPending[id]) return LP.thumbPending[id];
    var epoch = LP.epoch, p;
    p = lpBridge("localPhotos.thumbnail", {id: id}).then(function (r) {
      if (epoch !== LP.epoch) throw aerr(409, "stale_local_photo");
      var data = r && typeof r.dataUrl === "string" ? r.dataUrl : "";
      if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(data)) throw aerr(422, "bad_thumbnail");
      // The native bridge returns base64 images. Keep at most one grid node pool in JS.
      if (LP.thumbs.size >= 400) LP.thumbs.delete(LP.thumbs.keys().next().value);
      LP.thumbs.set(id, data);
      return data;
    }).finally(function () { if (LP.thumbPending[id] === p) delete LP.thumbPending[id]; });
    LP.thumbPending[id] = p;
    return p;
  }

  /* The ordinary viewer shows a phone-only photo from a larger preview the phone renders; small cache, never the network. */
  LP.big = new Map();
  function lpBig(id) {
    if (LP.big.has(id)) return Promise.resolve(LP.big.get(id));
    var epoch = LP.epoch;
    return lpBridge("localPhotos.thumbnail", {id: id, size: 1600}).then(function (r) {
      var data = r && typeof r.dataUrl === "string" ? r.dataUrl : "";
      if (epoch !== LP.epoch || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(data)) throw aerr(422, "bad_thumbnail");
      if (LP.big.size >= 8) LP.big.delete(LP.big.keys().next().value);
      LP.big.set(id, data);
      return data;
    });
  }

  function lpPaintThumb(node, it) {
    if (!lpIsLocal(it)) return;
    var id = it.id, im = node && node.firstChild;
    if (!im) return;
    node.dataset.lp = id;
    if (LP.thumbs.has(id)) {
      im.removeAttribute("data-src");
      im.src = LP.thumbs.get(id);
      return;
    }
    lpThumb(id).then(function (data) {
      if (!node.isConnected || node.dataset.tl !== id) return;
      im.removeAttribute("data-src");
      im.src = data;
    }, function () {});
  }

  function lpDetail(it) {
    var d = LPD[it.id];
    if (d) return d;
    d = {
      id: it.id, kind: it.kind, name: it.localId || it.id, fileName: it.localId || it.id,
      w: it.w, h: it.h, takenAt: it.takenAt, tzOffsetHours: it.tzOffsetHours,
      thumb: it.thumb || LP.placeholder, preview: it.thumb || LP.placeholder,
      full: it.thumb || LP.placeholder, original: it.thumb || LP.placeholder,
      read: false, fav: false, camera: {}, place: it.city ? {city: it.city} : null,
      owner: null, can: {fav: false, edit: false, album: false, share: false, delete: false, archive: false},
      video: it.kind === "video" ? {durationSec: it.duration || 0, w: it.w, h: it.h} : null,
      live: null
    };
    LPD[it.id] = d;
    lpThumb(it.id).then(function (data) {
      it.thumb = data;d.thumb = data;d.preview = data;d.full = data;d.original = data;
      var im = document.querySelector("#pvs .lvt");
      if (PV.lv && PV.lv.items[PV.n] === it && im) im.src = data;
    }, function () {});
    return d;
  }

  /* Server-only wrappers: local ids must never enter backup lookup, detail,
     favourite, read, upload, or any other NWEB endpoint. */
  var backup0 = TLH.backup;
  TLH.backup = function (it) { return lpIsLocal(it) ? "local" : (backup0 ? backup0(it) : null); };
  if (window.NWEB_BACKUP && typeof NWEB_BACKUP.lookup === "function") {
    var lookup0 = NWEB_BACKUP.lookup;
    NWEB_BACKUP.lookup = function (ids) {
      ids = (ids || []).filter(lpServerItem);
      return ids.length ? lookup0(ids) : Promise.resolve([]);
    };
  }
  var det0 = lpdet;
  lpdet = function (id) {
    var it = (LMI && LMI[id]) || (TL.selIt && TL.selIt[id]);
    return lpIsLocal(it) ? Promise.resolve(lpDetail(it)) : det0(id);
  };
  var read0 = lpread;
  lpread = function (id) {
    var it = (LMI && LMI[id]) || (TL.selIt && TL.selIt[id]);
    return lpIsLocal(it) ? undefined : read0(id);
  };
  var fav0 = lpfav;
  lpfav = function (id, v) {
    var it = (LMI && LMI[id]) || (TL.selIt && TL.selIt[id]);
    return lpIsLocal(it) ? Promise.reject(aerr(403, "local_only")) : fav0(id, v);
  };
  var open0 = lpopen;
  lpopen = function (id) {
    var it = (LMI && LMI[id]) || (TL.selIt && TL.selIt[id]);
    if (!lpIsLocal(it)) {
      /* A stale deep link must never fall through to API.photos.get(local:…). */
      if (String(id).indexOf("local:") === 0) return;
      return open0(id);
    }
    if (window.NWEB_LOCAL_PHOTOS && NWEB_LOCAL_PHOTOS.preview) return NWEB_LOCAL_PHOTOS.preview(it).catch(noop);
  };
  var sel0 = TLH.selection;
  TLH.selection = function () {
    var out = sel0(), ids = [], items = [];
    (out.ids || []).forEach(function (id, i) {
      var it = out.items && out.items[i];
      if (lpIsLocal(it) || String(id).indexOf("local:") === 0) return;
      ids.push(id); items.push(it || {id: id});
    });
    return {ids: ids, items: items};
  };
  var batch0 = lmbatch;
  lmbatch = function (action) {
    for (var id in S.sel) {
      var it = (LMI && LMI[id]) || (TL.selIt && TL.selIt[id]);
      if (lpIsLocal(it) || id.indexOf("local:") === 0) delete S.sel[id];
    }
    return batch0(action);
  };
  if (typeof pxPvSync === "function") {
    var pxSync0 = pxPvSync;
    pxPvSync = function (it) {
      pxSync0(it);
      if (!lpIsLocal(it) || !$("pv")) return;
      [$("pvfav"), $("pv").querySelector('[data-pxpv="album"]'),
        $("pv").querySelector('[data-pxpv="dl"]'), $("pv").querySelector('[data-pxpv="del"]'),
        $("pv").querySelector('[data-act1="share"]')].forEach(function (el) { if (el) el.style.display = "none"; });
      /* Nothing else in the bar acts on a phone-only photo (edit, people, ...); info and the native delete stay. */
      $("pv").querySelectorAll(".pbar button").forEach(function (el) {
        if (!el.matches('[data-pxpv="info"],[data-pxpv="del"],[data-pvinfo]')) el.style.display = "none";
      });
    };
  }

  /* Viewer pages: a phone-only photo draws its thumbnail at once, then the larger preview over it. */
  var lvimg0 = lvimg;
  lvimg = function (n) {
    var it = PV.lv && PV.lv.items[n];
    if (lpIsLocal(it)) {
      if (LP.thumbs.has(it.id)) it.thumb = LP.thumbs.get(it.id);
      var paint = function (data, big) {
        var box = document.querySelector('#pvs [data-lvi="' + n + '"]');
        if (!box || !PV.lv || PV.lv.items[n] !== it) return;
        var t0 = box.querySelector(".lvt"), p0 = box.querySelector(".lvp");
        if (t0 && !big) t0.src = data;
        if (p0) { p0.src = data; p0.classList.add("ok"); }
      };
      if (!LP.thumbs.has(it.id)) lpThumb(it.id).then(function (d) { it.thumb = d; paint(d, false); }, function () {});
      lpBig(it.id).then(function (d) { paint(d, true); }, function () {});
    }
    return lvimg0(n);
  };

  /* Cell images are the only binary data the page asks the bridge for. */
  var cell0 = tlCell;
  tlCell = function (it, x, y) {
    if (lpIsLocal(it) && !it.thumb) it.thumb = LP.placeholder;
    var nd = cell0(it, x, y);
    if (lpIsLocal(it)) lpPaintThumb(nd, it);
    else { delete nd.dataset.lp; }
    return nd;
  };

  /* Local photos are informational timeline rows, not server action targets.
     Keep the existing long-press gesture for server rows and skip local ids. */
  var pick0 = tlPick;
  tlPick = function (id, on) {
    var it = (LMI && LMI[id]) || (TL.selIt && TL.selIt[id]);
    if (lpIsLocal(it)) return;
    return pick0(id, on);
  };

  var meta0 = tlFetchMeta;
  tlFetchMeta = function () {
    var base = meta0();
    if (!lpOn()) return base;
    return base.then(function (server) {
      return lpReadBuckets(lpKind()).then(function (local) { return lpMergeMeta(server, local); });
    });
  };
  var bucket0 = tlFetchBucket;
  tlFetchBucket = function (key) {
    if (!lpOn()) return bucket0(key);
    /* The server may have no row for a month that only exists on the phone.
       Read both sides; use the local side when the server answers 404/empty,
       but keep a real server/network error when the bridge has no local rows. */
    var server = bucket0(key).then(function (r) { return r || {key: key, items: []}; }, function (e) {
      return {key: key, items: [], _lpServerError: e};
    });
    return Promise.all([server, lpList(key)]).then(function (pair) {
      var s = pair[0], local = pair[1] || [];
      if (s._lpServerError && !local.length) throw s._lpServerError;
      return lpMergeBucket(s, key, local);
    });
  };

  function lpInvalidate(hard) {
    var on = lpOn();
    if (!on && !LP.active) return;

    LP.active = on;
    LP.generation++;
    LP.meta = null;
    LP.metaAt = 0;
    LP.error = null;
    if (hard) {
      lpDropLocalCache();
    }
    if (TL.s) {
      if (hard) TL.s.meta = "idle";
      clearTimeout(LP.refreshTimer);
      LP.refreshTimer = setTimeout(function () {
        if (TL.s && tlShown()) {
          try { TLH.refresh(!!hard); } catch (_) {}
        }
      }, 120);
    }
  }

  addEventListener("nwebnative", function (e) {
    var d = e && e.detail || {}, type = d.type;
    if (type === "backup.item" || type === "backup.status" || type === "localPhotos.changed") lpInvalidate(true);
  });
  addEventListener("nwebnativechange", function () { lpInvalidate(true); });
  addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") lpInvalidate(true); }, true);

  window.NWEB_LOCAL_PHOTOS = {
    enabled: lpOn,
    sort: lpSort,
    mergeBucket: lpMergeBucket,
    state: function () { return {enabled: lpOn(), permission: LP.permission, generation: LP.generation,
      cachedBuckets: !!LP.meta, cachedThumbs: LP.thumbs.size};},
    refresh: function () { lpInvalidate(true); },
    thumbnail: function (id) { return lpThumb(id); },
    preview: function (it) {
      if (!lpIsLocal(it)) return Promise.resolve(false);
      PV.lv = {items: [it], L: null};
      viewer(0, [0]);
      return Promise.resolve(true);
    }
  };
  var lm0 = lmreset, auth0 = afterAuth;
  lmreset = function () { lpInvalidate(true); return lm0.apply(this, arguments); };
  afterAuth = function () { lpInvalidate(true); return auth0.apply(this, arguments); };
})();
