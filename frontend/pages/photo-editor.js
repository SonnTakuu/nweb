/* NWEB 看图与照片编辑：照片编辑器（工具条、裁剪框、滑块、预设、渲染）页面代码。T-411（t_f30ed4cc）原样抽出，构建时内联。 */
/*@@seg:editor*/
function pePhotoPath(e) {
  return "/api/photo-edit/photos/" + encodeURIComponent(e.key);
}

// These failures are known commit outcomes. The operation itself is not safe to
// blindly re-submit after the server has settled it; clear only that operation
// and leave PE.r in the editor so the next save creates a fresh operation with
// the same draft bytes. Unknown results keep their operation for status lookup.
var PE_RETRYABLE_CODES = {
  photo_edit_metadata_invalid: true,
  photo_edit_metadata_processing: true,
  photo_edit_metadata_failed: true,
  photo_edit_permission_denied: true,
  photo_edit_candidate_cleanup_failed: true,
  media_render_processing: true,
  mac_renderer_unavailable: true,
  media_render_failed: true
};

function peErrorCode(error) {
  return typeof error === "string" ? error : error && error.code;
}

function peRetryable(error) {
  return !!PE_RETRYABLE_CODES[peErrorCode(error)];
}

function peNeedsReconnect(error) {
  var code = peErrorCode(error);
  return code === "immich_key_insufficient" || code === "photo_edit_permission_denied";
}

function peEditError(error) {
  var code = peErrorCode(error) || "";
  if (/^(hdr_|dynamic_hdr|dolby_vision)/.test(code)) return t("pe.store.hdrIntegrity");
  if (/^(live_metadata|still_metadata|still_photo_time|live_pair_not_verified)/.test(code)) return t("pe.store.liveIntegrity");
  if (/^(portrait_mask|skin_face_detection)/.test(code)) return t("pe.store.maskUnavailable");
  var keys = {
    mac_renderer_unavailable: "pe.store.macOffline",
    edit_conflict: "pe.store.conflict", edit_busy: "pe.store.busy",
    edit_account_changed: "pe.store.account", immich_key_insufficient: "pe.store.reconnectNeeded",
    unsupported_format: "pe.store.format", hdr_requires_verified_renderer: "pe.store.format",
    bad_recipe: "pe.store.recipe", unsupported_adjustment: "pe.store.recipe", unsupported_combination: "pe.store.recipe",
    invalid_source: "pe.store.format", unsupported_output: "pe.store.format", render_failed: "pe.store.format",
    hdr_render_unavailable: "pe.store.format", media_render_unavailable: "pe.store.format", source_decode_failed: "pe.store.format",
    video_not_supported: "pe.store.videoPreview", live_not_supported: "pe.store.videoPreview",
    baseline_unavailable: "pe.store.format", invalid_output: "pe.store.format",
    not_owner: "pe.store.owner", image_only: "pe.store.paired", raw_not_supported: "pe.store.format", paired_media_not_ready: "pe.store.paired",
    render_validation_unavailable: "pe.store.format", edit_limit: "pe.store.limit",
    duplicate_output: "pe.store.duplicate", result_unknown: "pe.store.unknown",
    baseline_missing: "pe.store.revertOriginalMissing", revert_original_removed: "pe.store.revertOriginalRemoved",
    revert_original_trashed: "pe.store.revertOriginalTrashed", revert_trashed: "pe.store.revertOriginalTrashed",
    revert_original_visible: "pe.store.revertOriginalVisible", revert_visible: "pe.store.revertOriginalVisible",
    revert_original_offline: "pe.store.revertOriginalOffline", revert_offline: "pe.store.revertOriginalOffline",
    revert_original_changed: "pe.store.revertOriginalChanged", revert_changed: "pe.store.revertOriginalChanged",
    revert_original_missing: "pe.store.revertOriginalMissing", revert_missing: "pe.store.revertOriginalMissing",
    revert_original_unavailable: "pe.store.revertOriginalUnavailable", revert_unavailable: "pe.store.revertOriginalUnavailable",
    metadata_not_verified: "pe.store.metadataFailed",
    photo_edit_metadata_invalid: "pe.store.metadataInvalid",
    photo_edit_metadata_processing: "pe.store.metadataProcessing",
    photo_edit_metadata_failed: "pe.store.metadataFailed",
    photo_edit_permission_denied: "pe.store.permissionDenied",
    photo_edit_candidate_cleanup_failed: "pe.store.candidateCleanup"
  };
  if (error && keys[error.code]) return t(keys[error.code], {code: error.code});
  return error && error.code ? errText(error) : t("pe.store.failed");
}

function peRevertReason(code) {
  return peEditError({code: code || "revert_original_unavailable"});
}

async function peResponse(response) {
  if (response.ok) return response;
  var body = await response.json().catch(function () { return {}; });
  throw aerr(response.status, body.error && body.error.code || "http_" + response.status);
}

async function peReadPhoto(url) {
  var response = await peResponse(await fetch(url, {credentials: "same-origin", cache: "no-store"}));
  var photoUrl = URL.createObjectURL(await response.blob());
  try {
    var photo = new Image();
    photo.src = photoUrl;
    await photo.decode();
    return photo;
  } finally {
    URL.revokeObjectURL(photoUrl);
  }
}

async function pePrepareLive(e) {
  var detail = await lpdet(e.key);
  e.face = !!(detail.people && detail.people.length);
  if (phxImm()) {
    e.note = null;
    e.reconnect = false;
    try {
      var ctx = e.context = await areq("GET", pePhotoPath(e));
      e.it._peEdited = !!(ctx.revision > 0 || ctx.canRevertOriginal);
      e.revertReason = ctx.revertOriginalReason ? peRevertReason(ctx.revertOriginalReason) : null;
      if (ctx.canReplace) {
        var query = new URLSearchParams({revision: String(ctx.revision), baselineTag: ctx.baselineTag});
        return await peReadPhoto(pePhotoPath(e) + "/baseline?" + query);
      }
      e.note = peEditError({code: ctx.replaceReason});
      e.reconnect = peNeedsReconnect(ctx.replaceReason);
    } catch (error) {
      if (error.status === 404) e.note = t("pe.store.unavailable");
      else if (error.name === "EncodingError") e.note = t("pe.store.format");
      else e.note = peEditError(error);
      e.reconnect = peNeedsReconnect(error);
    }
  }
  // This path is preview-only. A converted library thumbnail is never uploaded.
  return peReadPhoto(lpprev(e.it));
}

function peSaving(busy) {
  PE.busy = busy;
  var el = PE.el;
  if (!el) return;
  el.querySelectorAll(".pe-top button,#pepanel,#pemodes,#pestage").forEach(function (node) {
    node.inert = busy;
  });
  var done = el.querySelector('[data-pe="done"]');
  done.textContent = t(busy ? "pe.saving" : "pe.done");
  done.setAttribute("aria-busy", String(busy));
  done.disabled = busy || !!PE.e.note || !!PE.e.mediaError;
}

function peShowPending(error) {
  var done = PE.el.querySelector('[data-pe="done"]');
  done.disabled = false;
  if (peRetryable(error)) {
    done.textContent = t("pe.store.retry");
    peStoreNotice(peEditError(error), peNeedsReconnect(error));
    return;
  }
  done.textContent = t("pe.store.check");
  peStoreNotice(t("pe.store.unknown"));
}

function peStoreNotice(message, reconnect, warning) {
  if (!PE.el) return;
  var note = PE.el.querySelector(".pe-demo");
  if (warning === false) delete note.dataset.warning;
  else note.dataset.warning = "";
  note.textContent = message;
  if (reconnect && typeof PHX !== "undefined" && PHX.bindOpen) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "glass cap txt press pe-reconnect";
    button.dataset.pe = "reconnect";
    button.textContent = t("pe.store.reconnect");
    note.appendChild(document.createTextNode(" "));
    note.appendChild(button);
  }
}

async function peReconnectRefresh() {
  var e = PE.e;
  if (!e || !e.remote || !PE.el) return;
  try {
    var photo = await pePrepareLive(e);
    if (PE.e !== e || !PE.el) return;
    if (photo) {
      PE.src[e.key] = photo;
      PE.av[e.key] = peAnalyze(photo);
      e.a = photo.width / photo.height;
      if (PE.R) PE.R.src(photo);
    }
    if (e.context && e.context.canReplace && !e.note) peStoreNotice(e.revertReason || t("pe.store.immich"), false, false);
    else peStoreNotice(e.note || e.revertReason || t("pe.store.permission"), e.reconnect);
    peSaving(false);
    peSync();
    peDraw();
  } catch (error) {
    if (PE.e !== e || !PE.el) return;
    e.note = peEditError(error);
    e.reconnect = peNeedsReconnect(error);
    peStoreNotice(e.note, e.reconnect);
    peSaving(false);
  }
}

function peOperationId() {
  var bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  var hex = Array.from(bytes, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join("-");
}

async function peLiveOutput(e, recipe) {
  var src = PE.src[e.key];
  var render = PE.X || (PE.X = peGL(document.createElement("canvas")));
  render.src(src);
  var dims = peOdims(recipe, src.width, src.height, false);
  var width = Math.max(1, Math.round(dims[0])), height = Math.max(1, Math.round(dims[1]));
  if (render.draw(peU(recipe, e.key, false), width, height) === false || render.cv.width !== width || render.cv.height !== height) {
    throw aerr(422, "invalid_output");
  }
  var blob = await new Promise(function (resolve) { render.cv.toBlob(resolve, "image/jpeg", .95); });
  if (!blob || !blob.size) throw aerr(422, "invalid_output");
  if (blob.size > 128 * 1024 * 1024) throw aerr(413, "edit_limit");
  return blob;
}

function pePendingKey(e) {
  return "nweb-photo-edit:" + lmuid() + ":" + e.key;
}
function pePending(e, path) {
  e.pending = path;
  try {
    if (path) sessionStorage.setItem(pePendingKey(e), path);
    else sessionStorage.removeItem(pePendingKey(e));
  } catch (_) {}
}

async function peCommitLive(e, action) {
  var ctx = e.context, replace = action === "replace";
  var recipe = peCopy(PE.r), src = PE.src[e.key];
  var blob = replace ? await peLiveOutput(e, recipe) : null;
  e.renderedOutput = blob;
  var operation = peOperationId();
  var path = "/api/photo-edit/operations/" + operation;
  var request = {operationId: operation, action: action, expectedRevision: ctx.revision, baselineTag: ctx.baselineTag};
  if (replace) {
    /* Keep the proven SDR upload envelope byte-for-byte compatible.  Its
       transform must use the decoded baseline dimensions, not the timeline
       thumbnail dimensions used by the UI. */
    request.recipe = typeof peServerRender === "function" && peServerRender(e, recipe) && typeof peMediaRecipe === "function"
      ? peMediaRecipe(e, recipe)
      : {renderVersion: "web-sdr-1", faceTransform: peFaceTransform(recipe, src.width, src.height)};
  }
  pePending(e, path);
  try {
    await areq("POST", pePhotoPath(e) + "/operations", request);
    if (replace) {
      var name = (LPD[e.key] && LPD[e.key].fileName || "photo").replace(/\.[^.]*$/, "");
      var filename = name.slice(0, 150).replace(/[/\\\x00-\x1f]/g, "_") + ".jpg";
      var uploaded = await peResponse(await fetch(path + "/output?filename=" + encodeURIComponent(filename), {
        method: "PUT", credentials: "same-origin", headers: {"Content-Type": blob.type}, body: blob
      }));
      if ((await uploaded.json()).state !== "uploaded") throw aerr(409, "result_unknown");
    }
    var result = await areq("POST", path + "/commit", {});
    if (result.state !== "committed") throw aerr(409, "result_unknown");
    return result;
  } catch (error) {
    // A lost acknowledgment is possible after any write. Read the operation
    // before cancelling an unused draft or telling the user what happened.
    var state = await areq("GET", path).catch(function () { return null; });
    if (state && state.state === "committed") return state;
    // Only an explicit failed state is safe to settle locally. Unknown,
    // missing, or still-running states must keep the operation for status.
    if (state && state.state === "failed" && peRetryable(state.code)) {
      pePending(e, null);
      throw aerr(409, state.code);
    }
    if (state && state.state === "draft") {
      try { await areq("DELETE", path); }
      catch (_) { throw aerr(409, "result_unknown"); }
    }
    if (state && ["cleanup_needed","unknown","uploading","preparing","publishing","cleaning","uploaded"].includes(state.state)) {
      throw aerr(409, "result_unknown");
    }
    if (!state && (!error.status || error.status >= 500)) {
      throw aerr(409, "result_unknown");
    }
    pePending(e, null);
    throw error;
  }
}

async function peResumeLive(e) {
  var status;
  try { status = await areq("GET", e.pending); }
  catch (error) {
    if (error.status === 404) pePending(e, null);
    throw error;
  }
  if (status.state === "committed") return status;
  // Unknown means that a write may still have happened. Leave the operation
  // in sessionStorage and show “Check status”; never submit it blindly.
  if (status.state === "unknown") {
    throw aerr(409, "result_unknown");
  }
  if (e.serverRender && ["draft", "motion_uploaded", "uploaded"].includes(status.state) && typeof peServerRenderAndCommit === "function") {
    return peServerRenderAndCommit(e, e.pending, status.state);
  }
  if (status.state === "uploaded" || status.state === "cleanup_needed") {
    try {
      status = await areq("POST", e.pending + "/commit", {});
    } catch (error) {
      // The commit response may be lost, but the operation status tells us
      // whether this was a settled known failure or an unknown write.
      var settled = await areq("GET", e.pending).catch(function () { return null; });
      if (settled && settled.state === "committed") return settled;
      if (settled && settled.state === "failed" && peRetryable(settled.code)) {
        pePending(e, null);
        throw aerr(409, settled.code);
      }
      if (settled && settled.state === "failed") {
        pePending(e, null);
        throw aerr(409, settled.code || peErrorCode(error) || "edit_conflict");
      }
      throw aerr(409, "result_unknown");
    }
  }
  if (status.state === "committed") return status;
  if (status.state === "failed" && peRetryable(status.code)) {
    pePending(e, null);
    throw aerr(409, status.code);
  }
  if (status.state === "draft") {
    if (e.serverRender) {
      try { status = await areq("POST", e.pending + "/commit", {}); }
      catch (_) { throw aerr(409, "result_unknown"); }
      if (status && status.state === "committed") return status;
    } else await areq("DELETE", e.pending);
  }
  if (["draft","cancelled","failed","abandoned"].includes(status.state)) {
    pePending(e, null);
    throw aerr(409, status.code || "edit_conflict");
  }
  throw aerr(409, "result_unknown");
}

function peFreshPhoto(e, result) {
  e.it._peEdited = result.action === "replace";
  var media = result && result.media;
  if (media && typeof media === "object") {
    [e.it, LPD[e.key], LMI[e.key]].forEach(function (item) {
      if (!item) return;
      if (media.thumb) item.thumb = media.thumb;
      if (media.preview) item.preview = media.preview;
      if (media.playback) item.playback = media.playback;
      if (media.poster) item.poster = media.poster;
      if (media.kind) item.mediaKind = media.kind;
    });
  }
  delete LPD[e.key];
  delete PSW.ar[e.key];
  if (typeof pe7VersionItem === "function") pe7VersionItem(e.it, result.revision);
  else e.it.thumb = "/api/photos/" + encodeURIComponent(e.key) + "/image?size=thumb&v=edit-r" + encodeURIComponent(result.revision);
  if (LMI[e.key]) {
    if (typeof pe7VersionItem === "function") pe7VersionItem(LMI[e.key], result.revision);
    else LMI[e.key].thumb = e.it.thumb;
  }
  var id = CSS.escape(e.key);
  var localThumb = pePendingThumb(e.it);
  document.querySelectorAll('[data-tl="' + id + '"] img,[data-it="' + id + '"] img').forEach(function (img) {
    img.removeAttribute("data-src");
    img.src = localThumb || e.it.thumb;
  });
}

async function peLiveSave(action) {
  var e = PE.e;
  if (PE.busy || !e.context || (action === "replace" && e.note && !e.pending)) return;
  peSaving(true);
  try {
    var result = e.pending ? await peResumeLive(e) : await peCommitLive(e, action);
    pePending(e, null);
    if (PE.e !== e) return;
    var previewState = peTrackSavedPhoto(e, result, result.action === "replace" ? e.renderedOutput : null);
    e.renderedOutput = null;
    peFreshPhoto(e, result);
    if (typeof pe7RefreshVisible === "function") pe7RefreshVisible(e.key, previewState);
    peClose();
    peRefresh();
    var warnings = [result.warning, result.peopleWarning].concat(result.memoryWarnings || []).filter(Boolean);
    toast([t(result.action === "replace" ? "pe.store.saved" : "pe.reverted")].concat(warnings).join(" · "));
  } catch (error) {
    if (PE.e !== e) return;
    var message = peEditError(error);
    e.reconnect = peNeedsReconnect(error);
    if (e.reconnect) e.note = message;
    peSaving(false);
    if (e.pending) peShowPending(error);
    else peStoreNotice(message, e.reconnect);
  }
}

/* Photo editor. The demo uses synthetic scenes. Live photos read versioned
   source pixels and write to Immich through the photo-edit API. */
IC.peEdit={{I:sliders-horizontal}};IC.peAuto={{I:wand-sparkles}};IC.peExp={{I:sun}};IC.peHi={{I:sun-medium}};IC.peSh={{I:sun-dim}};IC.peCon={{I:contrast}};IC.peSat={{I:droplet}};IC.peWarm={{I:thermometer}};
IC.peCrop={{I:crop}};IC.peRot={{I:rotate-ccw-square}};IC.peFlip={{I:flip-vertical-2}};IC.peUndo={{I:undo-2}};IC.peRedo={{I:redo-2}};IC.peTrim={{I:scissors}};IC.peBeauty={{I:sparkles}};
IC.peSmooth={{I:scan-face}};IC.peBright={{I:smile}};IC.peLive={{I:circle-dot}};IC.pePlay={{I:play}};IC.pePause={{I:pause}};IC.peCmp={{I:square-split-horizontal}};IC.peLand={{I:rectangle-horizontal}};IC.pePort={{I:rectangle-vertical}};IC.peRev={{I:history}};
IC.peVivid=IC.peCon;IC.peBrightness=IC.peExp;IC.peBlack=IC.peSh;IC.peVibrance=IC.peSat;IC.peTint=IC.peWarm;IC.peSharp=IC.peCon;IC.peVignette=IC.peCon;IC.peFilter=IC.peCon;
var PE={ed:{},fl:{},src:{},av:{},e:null,r:null,base:null,h:[],hi:0,mode:"adjust",sel:{adjust:"exp",beauty:"smooth"},cmp:false,raf:0,R:null,X:null,V:null,vid:null,fc:null,dur:30,wide:false,busy:false,live:false,
 mac:/Mac|iPhone|iPad|iPod/.test(navigator.platform||navigator.userAgent||"")};
var PEA=[["auto","peAuto",0,100],["exp","peExp",-100,100],["hi","peHi",-100,100],["sh","peSh",-100,100],["con","peCon",-100,100],["sat","peSat",-100,100],["warm","peWarm",-100,100],
    ["vivid","peVivid",-100,100],["brightness","peBrightness",-100,100],["black","peBlack",-100,100],["vibrance","peVibrance",-100,100],["tint","peTint",-100,100],["sharp","peSharp",0,100],["vignette","peVignette",0,100]],
    PEB=[["smooth","peSmooth",0,100],["bright","peBright",0,100]],
    PEAR=[["free",0,"pe.c.free"],["orig",-1,"pe.c.orig"],["1:1",1,"pe.c.sq"],["4:3",4/3],["3:2",1.5],["16:9",16/9]];
function peR0(){return{auto:0,exp:0,hi:0,sh:0,con:0,sat:0,warm:0,vivid:0,brightness:0,black:0,vibrance:0,tint:0,sharp:0,vignette:0,straighten:0,filter:"none",smooth:0,bright:0,off:{},rot:0,flip:false,crop:[0,0,1,1],ar:"free",port:false,live:true,tin:0,tout:null}}
function peCopy(r){return JSON.parse(JSON.stringify(r))}
function peIdent(r){if(!r)return true;var k,z=peR0();for(k in z)if(typeof z[k]==="number"&&k!=="tin"&&Math.abs(r[k]||0)>.001&&!r.off[k])return false;
 return(!r.filter||r.filter==="none")&&!r.rot&&!r.flip&&r.live!==false&&r.tin<.05&&r.tout==null&&Math.abs(r.crop[0])+Math.abs(r.crop[1])+Math.abs(1-r.crop[2])+Math.abs(1-r.crop[3])<.002}
function peHash(s){var h=2166136261;s=String(s);for(var i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return h>>>0}
function peRnd(a){return function(){a|=0;a=a+0x6D2B79F5|0;var t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
function peMix(a,b,k){return[0,1,2].map(function(i){return Math.round(a[i]+(b[i]-a[i])*k)})}
function peCss3(c){return"rgb("+c[0]+","+c[1]+","+c[2]+")"}
function peClamp(v,a,b){return v<a?a:v>b?b:v}
function peFmt(v){v=Math.round(v);return v>0?"+"+v:String(v)}
function peTime(s){s=Math.max(0,s||0);var m=Math.floor(s/60),x=s-m*60;return m+":"+(x<10?"0":"")+x.toFixed(1)}
/* ---- the item shown in the viewer ---- */
function peCur(){if(!$("pv")||PV.src)return null;
 if(PV.lv){var it=PV.lv.items[PV.n];if(!it)return null;return{key:it.id,it:it,remote:phxMode()==="live",video:it.kind==="video",live:it.kind!=="video"&&peLive0(it),a:it.w&&it.h?it.w/it.h:it.ratio||1,mine:it.mine!==false,col:peColIt(it)}}
 if(phxMode()!=="demo")return null;
 var n=PV.n;if(n==null)return null;return{key:"p"+n,n:n,video:isv(n),live:false,a:ar(n),mine:true,col:peColCls(c(n))}}
function peLive0(it){return(typeof PE.lv0==="function"&&PE.lv0(it))||peDemoLive(it)}
function peDemoLive(it){return!!(it&&it.live&&typeof phxMode==="function"&&phxMode()==="demo")}   /* demo: the grid's Live mark wins (some demo details said "not Live") */
function peColIt(it){var m=it.thumb&&/rgb\((\d+)%2C(\d+)%2C(\d+)\)/.exec(it.thumb);if(m){var a=[+m[1],+m[2],+m[3]];return{a:a,b:peMix(a,[0,0,0],.4)}}return it._c?peColCls(it._c):{a:[110,130,160],b:[40,50,70]}}
var PECOL={c1:[[179,38,30],[255,138,0]],c2:[[122,28,18],[226,73,31]],c3:[[207,216,220],[144,164,174]],c4:[[141,110,99],[215,204,200]],c5:[[62,39,35],[109,76,65]],c6:[[244,143,177],[252,228,236]],c7:[[38,50,56],[69,90,100]],c8:[[230,81,0],[255,183,77]],c9:[[27,94,32],[129,199,132]]};   /* 示例色块 .c1–.c9 渐变前两个色标（与 CSS 同值；不再建元素读计算样式） */
function peColCls(cl){var q=PECOL[cl]||[[110,130,160],null];return{a:q[0].slice(),b:q[1]?q[1].slice():peMix(q[0],[0,0,0],.4)}}
/* demo flags: HDR (items 2, 3 and 7 of each demo month / p1, p2 in the default demo) and "has a face" (items 2 and 4 / p1, p3), plus a hashed sprinkle */
function peFlags(e){if(e.remote)return{hdr:e.hdr===true||!!(e.context&&e.context.hdr===true),face:!!e.face};var k=e.key,f=PE.fl[k];if(f)return f;var h=peHash(k),m=/-0+(\d)$/.exec(k)||/^p(\d+)$/.exec(k),i=m?+m[1]:-1;
 f={hdr:!e.video&&(i===1||i===2||i===6||h%9===4),face:!e.video&&(i===1||i===3||h%5===2)};return PE.fl[k]=f}
/* ---- the sample "photo" (the demo has no image files). v2: painted to read like a photo — layered ridges with aerial haze and
   rock texture, clouds, a sun that clips to white, a lake reflecting the sky, a dark shore with detail in the shadows, slightly
   flat overall (so Auto has something to fix); some have a person whose skin has pores, uneven redness and a few blemishes. ---- */
function peNoise(R,n){var c=document.createElement("canvas");c.width=c.height=n;var g=c.getContext("2d"),d=g.createImageData(n,n);for(var i=0;i<d.data.length;i+=4){d.data[i]=d.data[i+1]=d.data[i+2]=R()*255;d.data[i+3]=255}g.putImageData(d,0,0);return c}
/* fractal noise field 0..255 at W×H (octaves of smooth value noise; sx / sy stretch it) */
function peField(R,W,H,oct,sx,sy){var c=document.createElement("canvas");c.width=W;c.height=H;var g=c.getContext("2d");g.imageSmoothingEnabled=true;g.imageSmoothingQuality="high";g.fillStyle="#808080";g.fillRect(0,0,W,H);
 oct.forEach(function(n,i){g.globalAlpha=i?.5:1;var a=Math.round(n*(sx||1)),b=Math.round(n*(sy||1));g.drawImage(peNoise(R,Math.max(a,b)),0,0,Math.max(a,b)*W/a,Math.max(a,b)*H/b)});
 var d=g.getImageData(0,0,W,H).data,o=new Uint8Array(W*H);for(var i=0,j=0;j<o.length;i+=4,j++)o[j]=d[i];return o}
function peRidge(R,n,rough){var a=new Float32Array(n+1);a[0]=R();a[n]=R();for(var s=n;s>1;s>>=1){var h=s>>1;for(var i=h;i<n;i+=s)a[i]=(a[i-h]+a[i+h])/2+(R()-.5)*rough*s/n}return a}
function peScene(e){var a=e.a||1,L=1440,W=a>=1?L:Math.round(L*a),H=a>=1?Math.round(L/a):L,cv=document.createElement("canvas");cv.width=W;cv.height=H;
 var g=cv.getContext("2d"),R=peRnd(peHash(e.key)),C=e.col,f=peFlags(e),M=Math.min(W,H),mx=peMix,cs=peCss3,i,x,y,j,hz=Math.round(H*.7),
  sky0=mx(mx(C.a,[120,150,200],.35),[255,255,255],.25),sky1=mx(mx(C.a,[255,200,150],.4),[255,255,255],.35);
 var sk=g.createLinearGradient(0,0,0,hz);sk.addColorStop(0,cs(mx(sky0,[30,40,70],.25)));sk.addColorStop(.55,cs(sky0));sk.addColorStop(1,cs(sky1));g.fillStyle=sk;g.fillRect(0,0,W,hz+2);
 var sx=W*(.6+R()*.28),sy=H*(.14+R()*.14),sr=M*.04,sg=g.createRadialGradient(sx,sy,0,sx,sy,M*(f.hdr?.75:.5));sg.addColorStop(0,"rgba(255,253,245,1)");sg.addColorStop(.06,"rgba(255,246,222,.95)");sg.addColorStop(.25,"rgba(255,226,180,.35)");sg.addColorStop(1,"rgba(255,220,170,0)");
 g.fillStyle=sg;g.fillRect(0,0,W,hz+2);
 /* clouds: stretched fractal noise, lit from the sun's side */
 var d=g.getImageData(0,0,W,H),p=d.data,Fc=peField(R,W,H,[3,6,12,24,48],.3,1);
 for(y=0;y<hz;y++){var fy=1-y/hz;for(x=0;x<W;x++){j=y*W+x;var v=(Fc[j]-128)/128,cl=peClamp((v-.05)*2.6,0,1)*(.35+.65*fy);if(cl<=0)continue;
  var lit=1-Math.min(1,Math.hypot(x-sx,y-sy)/(M*.9)),k=j*4,cr=225+30*lit,cgc=222+22*lit,cb=226+6*lit,sh=1-.22*peClamp((Fc[j+W*3<Fc.length?j+W*3:j]-Fc[j])/30,0,1);
  p[k]+=(cr*sh-p[k])*cl*.85;p[k+1]+=(cgc*sh-p[k+1])*cl*.85;p[k+2]+=(cb*sh-p[k+2])*cl*.85}}
 g.putImageData(d,0,0);
 /* ridges: far to near, hazier far away */
 var mask=new Uint8Array(W*H);
 for(var l=0;l<4;l++){var rg=peRidge(R,512,.9-l*.12),base=H*(.42+l*.075),amp=H*(.2-l*.03),far=1-l/3,col=mx(mx(C.b,[40,48,60],.55),[14,16,20],l*.22);col=mx(col,sky1,.55*far);
  g.beginPath();g.moveTo(0,H);for(i=0;i<=512;i++){g.lineTo(i/512*W,base-amp*(rg[i]*.9+.1))}g.lineTo(W,H);g.closePath();
  var mg=g.createLinearGradient(0,base-amp,0,hz);mg.addColorStop(0,cs(mx(col,[255,255,255],.08*far)));mg.addColorStop(1,cs(mx(col,sky1,.25*far)));g.fillStyle=mg;g.fill();
  var md=g.getImageData(0,0,W,hz).data;for(j=0;j<W*hz;j++)if(Math.abs(md[j*4]-p[j*4])+Math.abs(md[j*4+2]-p[j*4+2])>3)mask[j]=l+1;p=md}
 /* lake: mirrored sky / ridges with ripples, darker and cooler */
 var D=g.getImageData(0,0,W,H),q=D.data,src=new Uint8ClampedArray(q),Fw=peField(R,W,H,[8,32,128],1,.15),wc=mx(C.b,[20,40,60],.6);
 for(y=hz;y<H;y++){var t=(y-hz)/(H-hz);for(x=0;x<W;x++){j=y*W+x;var off=Math.round((Fw[j]-128)/128*(3+t*14)),xs=peClamp(x+off,0,W-1),ys=peClamp(2*hz-y-Math.round(t*6),0,hz-1),s=(ys*W+xs)*4,k=j*4,dk=.62-.18*t;
  q[k]=src[s]*dk+wc[0]*(1-dk)*.6;q[k+1]=src[s+1]*dk+wc[1]*(1-dk)*.6;q[k+2]=src[s+2]*dk+wc[2]*(1-dk)*.7}}
 g.putImageData(D,0,0);
 /* glitter under the sun and a dark shore with grass */
 g.fillStyle="rgba(255,244,220,.5)";for(i=0;i<70;i++){var gy=hz+Math.pow(R(),1.6)*(H-hz)*.6;g.fillRect(sx+(R()-.5)*M*.12*(1+(gy-hz)/(H-hz)*3),gy,M*(.004+R()*.02),1.5)}
 var sh0=H*.9,sc=mx(C.b,[12,14,10],.82);g.fillStyle=cs(sc);g.beginPath();g.moveTo(0,H);var srg=peRidge(R,256,.5);for(i=0;i<=256;i++)g.lineTo(i/256*W,sh0-H*.05*srg[i]);g.lineTo(W,H);g.closePath();g.fill();
 g.lineCap="round";for(i=0;i<900;i++){x=R()*W;var by=sh0-H*.05*srg[Math.round(x/W*256)]+R()*H*.02,hh=H*(.01+R()*.035),cc=mx(sc,[70,80,50],R()*.5);g.strokeStyle=cs(cc);g.lineWidth=1+R()*1.5;g.beginPath();g.moveTo(x,by);g.quadraticCurveTo(x+(R()-.5)*8,by-hh*.6,x+(R()-.5)*14,by-hh);g.stroke()}
 /* trees on the near ridge */
 for(i=0;i<22;i++){x=R()*W;var ty=hz-R()*H*.03,th=M*(.04+R()*.07),tw=th*.28;g.fillStyle=cs(mx(C.b,[10,16,12],.75+R()*.1));g.beginPath();g.moveTo(x,ty-th);for(var s2=0;s2<5;s2++){var yy=ty-th+th*(s2+1)/5;g.lineTo(x+tw*(s2+1)/5+R()*3,yy);g.lineTo(x+tw*(s2+.4)/5,yy-2)}g.lineTo(x-tw,ty);g.closePath();g.fill()}
 var pre=f.face?g.getImageData(0,0,W,H).data:null,F=f.face?peFace(g,W,H,M,R,C,sx):null;
 /* texture: rock on the ridges, skin (pores, redness), film grain; a little haze so the picture is slightly flat */
 var E=g.getImageData(0,0,W,H),z=E.data,Ft=peField(R,W,H,[6,18,54,160]),Fb=F?peField(R,W,H,[24,48]):null;
 for(y=0;y<H;y++)for(x=0;x<W;x++){j=y*W+x;var k2=j*4,n=(R()-.5)*6,m2=mask[j];
  if(pre&&(pre[k2]!==z[k2]||pre[k2+2]!==z[k2+2]))m2=0;   /* the person is drawn over the ridges: no rock texture on them */
  if(m2){var j2=j>3*W+3?j-3*W-3:j,sl=(Ft[j]-Ft[j2])*.7+(Ft[j]-128)*.14*(m2/4+.3);n+=sl}
  if(F){var u=(x-F.x)/F.rx,v2=(y-F.y)/F.ry,r2=u*u+v2*v2;if(r2<1){var fall=1-r2*r2;n+=(R()-.5)*10*fall+(Ft[j]-128)*.05*fall;var red=peClamp((Fb[j]-140)/40,0,1)*fall;z[k2]+=red*14;z[k2+1]-=red*6;z[k2+2]-=red*4}}
  z[k2]+=n;z[k2+1]+=n*.97;z[k2+2]+=n*.93;z[k2]=z[k2]*.9+18;z[k2+1]=z[k2+1]*.9+18;z[k2+2]=z[k2+2]*.9+20}
 g.putImageData(E,0,0);
 var vg=g.createRadialGradient(W/2,H/2,M*.4,W/2,H/2,Math.hypot(W,H)*.62);vg.addColorStop(0,"rgba(0,0,0,0)");vg.addColorStop(1,"rgba(0,0,0,.3)");g.fillStyle=vg;g.fillRect(0,0,W,H);
 return cv}
function peFace(g,W,H,M,R,C,sunx){var SK=[[236,196,170],[224,172,138],[198,142,106],[156,104,72],[112,74,52]],sk=SK[Math.floor(R()*SK.length)],cx=W*.5,cy=H*.6,rx=M*.13,ry=M*.17,cs=peCss3,mx=peMix,
  lx=sunx>cx?1:-1,hair=mx(sk,[18,12,9],.86),cloth=mx(C.b,[40,44,58],.5),rg=function(x,y,r0,r1,stops){var q=g.createRadialGradient(x,y,r0,x,y,r1);stops.forEach(function(s){q.addColorStop(s[0],s[1])});return q},i;
 /* hair behind, shoulders, neck */
 g.fillStyle=cs(hair);g.beginPath();g.ellipse(cx,cy+ry*.15,rx*1.28,ry*1.25,0,0,7);g.fill();
 var shg=g.createLinearGradient(cx-rx*3,0,cx+rx*3,0);shg.addColorStop(0,cs(mx(cloth,[0,0,0],.45)));shg.addColorStop(.5+lx*.15,cs(mx(cloth,[255,255,255],.12)));shg.addColorStop(1,cs(mx(cloth,[0,0,0],.4)));
 g.fillStyle=shg;g.beginPath();g.moveTo(cx-rx*3.2,H);g.bezierCurveTo(cx-rx*3,cy+ry*1.35,cx-rx*1.2,cy+ry*1.15,cx,cy+ry*1.15);g.bezierCurveTo(cx+rx*1.2,cy+ry*1.15,cx+rx*3,cy+ry*1.35,cx+rx*3.2,H);g.closePath();g.fill();
 var ng=g.createLinearGradient(0,cy+ry*.6,0,cy+ry*1.2);ng.addColorStop(0,cs(mx(sk,[30,15,10],.42)));ng.addColorStop(1,cs(mx(sk,[0,0,0],.12)));g.fillStyle=ng;g.fillRect(cx-rx*.45,cy+ry*.55,rx*.9,ry*.7);
 /* face: lit from the sun's side, jaw and temples in shade */
 g.fillStyle=rg(cx+lx*rx*.35,cy-ry*.3,rx*.05,ry*1.25,[[0,cs(mx(sk,[255,240,225],.2))],[.55,cs(sk)],[1,cs(mx(sk,[40,20,15],.38))]]);g.beginPath();g.ellipse(cx,cy,rx,ry,0,0,7);g.fill();
 g.fillStyle=rg(cx-lx*rx*.7,cy+ry*.1,0,rx*.9,[[0,"rgba(60,30,20,.22)"],[1,"rgba(60,30,20,0)"]]);g.beginPath();g.ellipse(cx,cy,rx,ry,0,0,7);g.fill();
 [-1,1].forEach(function(sd){var ex=cx+sd*rx*.4,ey=cy-ry*.08;
  g.fillStyle=rg(ex,ey,0,rx*.38,[[0,"rgba(70,35,25,.28)"],[1,"rgba(70,35,25,0)"]]);g.fillRect(ex-rx*.4,ey-rx*.4,rx*.8,rx*.8);
  g.fillStyle=rg(ex,ey,0,rx*.17,[[0,"#ece6df"],[.8,"#d9cfc6"],[1,"rgba(200,180,170,.4)"]]);g.beginPath();g.ellipse(ex,ey,rx*.18,ry*.055,0,0,7);g.fill();
  g.fillStyle=rg(ex,ey,0,ry*.05,[[0,"#1a100a"],[.45,"#3d2616"],[.9,"#5a3a22"],[1,"rgba(40,25,15,.8)"]]);g.beginPath();g.arc(ex,ey,ry*.048,0,7);g.fill();
  g.fillStyle="rgba(255,255,255,.85)";g.beginPath();g.arc(ex+lx*ry*.015,ey-ry*.015,ry*.009,0,7);g.fill();
  g.strokeStyle="rgba(40,22,15,.7)";g.lineWidth=M*.004;g.beginPath();g.ellipse(ex,ey+ry*.01,rx*.19,ry*.06,0,Math.PI*1.08,Math.PI*1.92);g.stroke();
  for(var b=0;b<46;b++){var bt=b/45,bx=ex-rx*.24+bt*rx*.48,byy=ey-ry*.13-Math.sin(bt*Math.PI)*ry*.035;g.strokeStyle="rgba("+hair.join(",")+","+(.35+R()*.4)+")";g.lineWidth=M*(.0015+R()*.0015);g.beginPath();g.moveTo(bx,byy+ry*.008);g.lineTo(bx+rx*.04,byy-ry*.006);g.stroke()}
  g.fillStyle=rg(cx+sd*rx*.48,cy+ry*.22,0,rx*.32,[[0,"rgba(205,90,80,.16)"],[1,"rgba(205,90,80,0)"]]);g.fillRect(cx-rx,cy-ry,rx*2,ry*2)});
 g.fillStyle=rg(cx-lx*rx*.08,cy+ry*.15,0,rx*.2,[[0,"rgba(70,35,25,.3)"],[1,"rgba(70,35,25,0)"]]);g.beginPath();g.ellipse(cx-lx*rx*.06,cy+ry*.12,rx*.1,ry*.18,0,0,7);g.fill();
 g.fillStyle="rgba(255,240,230,.3)";g.beginPath();g.ellipse(cx+lx*rx*.03,cy+ry*.2,rx*.04,ry*.03,0,0,7);g.fill();
 var lg=g.createLinearGradient(0,cy+ry*.4,0,cy+ry*.56);lg.addColorStop(0,cs(mx(sk,[120,40,40],.55)));lg.addColorStop(1,cs(mx(sk,[200,90,90],.45)));g.fillStyle=lg;
 g.beginPath();g.moveTo(cx-rx*.3,cy+ry*.47);g.quadraticCurveTo(cx,cy+ry*.4,cx+rx*.3,cy+ry*.47);g.quadraticCurveTo(cx,cy+ry*.6,cx-rx*.3,cy+ry*.47);g.fill();
 g.strokeStyle="rgba(70,25,25,.55)";g.lineWidth=M*.0025;g.beginPath();g.moveTo(cx-rx*.3,cy+ry*.47);g.quadraticCurveTo(cx,cy+ry*.5,cx+rx*.3,cy+ry*.47);g.stroke();
 /* blemishes */
 for(i=0;i<28;i++){var an=R()*6.283,rr=Math.sqrt(R())*.75,x=cx+Math.cos(an)*rx*rr,y=cy+ry*.15+Math.sin(an)*ry*rr*.7,s=M*(.003+R()*.005);g.fillStyle=rg(x,y,0,s,[[0,"rgba(170,60,55,.5)"],[1,"rgba(170,60,55,0)"]]);g.fillRect(x-s,y-s,s*2,s*2)}
 /* hair on top: strands */
 g.lineCap="round";for(i=0;i<700;i++){var t0=R(),hx=cx-rx*1.1+t0*rx*2.2,hy=cy-ry*(.98-Math.pow(Math.abs(t0-.5)*2,2)*.5),len=ry*(.25+R()*.35);g.strokeStyle=cs(mx(hair,[120,90,70],R()*.3));g.globalAlpha=.55+R()*.4;g.lineWidth=M*(.0015+R()*.002);
  g.beginPath();g.moveTo(hx,hy-ry*.12);g.quadraticCurveTo(hx+(t0-.5)*rx*.6,hy+len*.3,hx+(t0-.5)*rx*1.1,hy+len*(t0>.15&&t0<.85?.45:1.4));g.stroke()}
 g.globalAlpha=1;return{x:cx,y:cy+ry*.12,rx:rx*.92,ry:ry*.85}}
/* Auto: measured once per picture, then a fixed set of values (docs/29 §1.2: no "different every time") */
function peAnalyze(src){var c=document.createElement("canvas");c.width=c.height=64;var g=c.getContext("2d");g.drawImage(src,0,0,64,64);var p=g.getImageData(0,0,64,64).data,L=[],sr=0,sb=0,ss=0,n=0,i;
 for(i=0;i<p.length;i+=4){var r=p[i]/255,G=p[i+1]/255,b=p[i+2]/255,mx=Math.max(r,G,b),mn=Math.min(r,G,b);L.push(.2126*r+.7152*G+.0722*b);sr+=r;sb+=b;ss+=mx?(mx-mn)/mx:0;n++}
 L.sort(function(a,b){return a-b});var mean=0;for(i=0;i<n;i++)mean+=L[i];mean/=n;var p5=L[n*.05|0],p95=L[n*.95|0];
 return{ex:peClamp((.5-mean)*1.3,-.4,.5),hi:p95>.88?-.4:-.15,sh:p5<.15?.4:.18,co:p95-p5<.55?.25:.08,sa:ss/n<.4?.26:.1,wa:peClamp((sb-sr)/n*.9,-.3,.3)}}
/* Renderer is provided by b92-photoedit-effects.js. */
/* recipe -> shader values (Auto adds its fixed set, scaled by its strength;
   new controls enter here so preview, bake and viewer use one uniform object). */
function peU(r,key,full){
 var A=PE.av[key]||{},k=r.off.auto?0:r.auto/100,g=function(n){return r.off[n]?0:r[n]/100},beautyPreview=!(PE.e&&PE.e.remote)||PE.e.portraitPreview===true;
 var u={ex:g("exp")+k*(A.ex||0),hi:g("hi")+k*(A.hi||0),sh:g("sh")+k*(A.sh||0),co:g("con")+k*(A.con||0),sa:g("sat")+k*(A.sat||0),wa:g("warm")+k*(A.warm||0),sm:beautyPreview?g("smooth"):0,br:beautyPreview?g("bright"):0,rot:r.rot,fl:r.flip,cr:full?[0,0,1,1]:r.crop};
 u.vivid=g("vivid");u.lum=g("brightness");u.blk=g("black");u.vibr=g("vibrance");u.tint=g("tint");u.sharp=g("sharp");u.vign=g("vignette");u.st=(r.straighten||0)*Math.PI/180;
 u.filt=r.off.filter?0:(typeof peFxFilterId==="function"?peFxFilterId(r.filter):0);return u}
function peOdims(r,w,h,full){var W=r.rot%2?h:w,H=r.rot%2?w:h;return full?[W,H]:[W*r.crop[2],H*r.crop[3]]}
/* video frames are cover-cropped into the photo's shape */
function peFrame(v,fc){var g=fc.getContext("2d"),vw=v.videoWidth||16,vh=v.videoHeight||9,s=Math.max(fc.width/vw,fc.height/vh);g.drawImage(v,(fc.width-vw*s)/2,(fc.height-vh*s)/2,vw*s,vh*s);return fc}
function peFC(a,L){var c=document.createElement("canvas");L=L||960;c.width=a>=1?L:Math.round(L*a);c.height=a>=1?Math.round(L/a):L;return c}
/* ================= the editor ================= */
async function peOpen(){if(photoReadOnly())return;var e=peCur();if(!PE.on||!e||!e.mine||$("pe"))return;
 if(!phxImm())e.note=t("pe.store.emby");
 if(e.remote){
  var button=document.querySelector('#pv [data-pe="edit"]');if(!button||button.disabled)return;
  button.disabled=true;button.setAttribute("aria-busy","true");
  try{
   var photo=await pePrepareLive(e);
   if(!button.isConnected||peCur()?.it!==e.it)return;
   if(photo){PE.src[e.key]=photo;PE.av[e.key]=peAnalyze(photo);e.a=photo.width/photo.height}
   if(e.video&&!e.mediaUrl)e.note=e.note||t("pe.store.videoPreview");
   if(!e.live)e.live=false;
  }catch(error){if(button.isConnected)toast(e.note||peEditError(error));return}
  finally{button.disabled=false;button.removeAttribute("aria-busy")}
 }
 pvvoff&&$("pv")&&pvvoff();if(typeof pxLiveOff==="function")pxLiveOff();
 PE.e=e;e.f=peFlags(e);var s=!e.remote&&PE.ed[e.key];PE.r=s?peCopy(s.r):peR0();PE.base=peCopy(PE.r);PE.h=[JSON.stringify(PE.r)];PE.hi=0;PE.cmp=false;PE.busy=false;PE.play=false;
 PE.mode=e.video?"trim":"adjust";PE.wide=peWideNow();
 if(!e.video&&!e.remote){if(!PE.src[e.key])PE.src[e.key]=peScene(e);if(!PE.av[e.key])PE.av[e.key]=peAnalyze(PE.src[e.key])}
 var el=document.createElement("section");el.id="pe";el.className="pe";el.setAttribute("data-c","FullScreenCover");el.setAttribute("data-guard","");/* E0 全屏媒体层；data-guard：Esc／返回先问页面（有没存的改动） */el.setAttribute("role","dialog");el.setAttribute("aria-modal","true");el.setAttribute("aria-label",t(e.video?"pe.titleV":"pe.title"));
 el.innerHTML='<header class="pe-top"><div class="pe-bar" data-c="Toolbar" data-placement="top"><button class="glass cap txt press pe-cancel" data-placement="leading" data-pe="cancel">'+t("pe.cancel")+'</button>'+   /* E1 顶栏：取消｜撤销·重做·对比（同底胶囊组，principal）｜完成 */
  '<div data-placement="principal"><div class="glass cap pbar inrow pe-grp" role="group" aria-label="'+t(e.video?"pe.titleV":"pe.title")+'">'+
  '<button class="press" data-pe="undo" aria-label="'+t("pe.undo")+'" aria-keyshortcuts="'+(PE.mac?"Meta+Z":"Control+Z")+'">'+IC.peUndo+'</button>'+
  '<button class="press" data-pe="redo" aria-label="'+t("pe.redo")+'" aria-keyshortcuts="'+(PE.mac?"Meta+Shift+Z":"Control+Y")+'">'+IC.peRedo+'</button>'+
  '<button class="press pe-cmpb" data-pe="cmp" aria-label="'+t("pe.cmp")+'" aria-pressed="false">'+IC.peCmp+"</button></div></div>"+
  '<button class="cap txt press pe-done" data-placement="trailing" data-pe="done">'+t("pe.done")+"</button></div>"+
  '<div class="pe-sub">'+(e.f.hdr?'<span class="pe-hdr" role="img" aria-label="'+t("pe.hdr")+'">HDR</span>':"")+
  '<button class="glass cap txt press pe-rev" data-pe="revert">'+t("pe.revert")+"</button></div></header>"+
  '<div class="pe-stage" id="pestage" data-c="ZStack" data-measure><div class="pe-view" id="peview"><canvas id="pecv" aria-hidden="true"></canvas></div>'+
  '<div data-c="Overlay" data-align="fill"><span class="glass cap txt pe-cmpl" data-slot="tc" id="pecmpl" aria-hidden="true">'+t("pe.orig")+'</span>'+   /* E2 说明条：底座 Overlay 槽 tc／bc */
  '<p class="pe-demo" data-slot="bc" role="status"'+(e.note?' data-warning':'')+'>'+(e.note||e.previewNotice||e.revertReason||t(e.remote?"pe.store.immich":e.video?"pe.demoV":"pe.demo"))+"</p></div></div>"+
  '<div class="pe-panel" id="pepanel"></div><nav class="pe-modes"><div class="glass cap pe-mg" role="tablist" aria-label="'+t("pe.modes")+'" id="pemodes"></div></nav>';   /* E2 模式条：同底胶囊组 */
 $("ov").appendChild(el);glassUp();PE.el=el;PE.box=null;el.addEventListener("keydown",peKeys);
 el.addEventListener("dqmeasure",function(ev){if(ev.target.id!=="pestage")return;PE.box={w:ev.detail.width,h:ev.detail.height};peDraw()});   /* 舞台大小由容器 data-measure 报，页面不量 */
 el.addEventListener("dqdismiss",function(ev){ev.preventDefault();var no=document.querySelector('.sheetwrap.a2 [data-a2="0"]');if(no){no.click();return}if(PE.busy)return;peCancel()});   /* Esc／系统返回／下滑：有没存的改动先问（data-guard） */
 DQLayout.present(el);
 if(e.note)peStoreNotice(e.note,e.reconnect);
 PE.R=peGL($("pecv"));
  if(e.video||e.live){PE.vid=document.createElement("video");PE.vid.muted=true;PE.vid.setAttribute("muted","");PE.vid.setAttribute("playsinline","");PE.vid.preload="auto";var remoteVideo=e.remote&&(e.video||e.live),videoSrc=e.mediaUrl||e.liveUrl||(!remoteVideo?asset("sample.mp4"):"");
  var hintedDuration=Number(e.detail&&e.detail.video&&(e.detail.video.durationSec||e.detail.video.duration)||e.context&&e.context.video&&(e.context.video.durationSec||e.context.video.duration)||e.context&&e.context.durationSec||0);
  PE.dur=hintedDuration>0?hintedDuration:(remoteVideo?0:30);PE.fc=peFC(e.a,960);PE.vid.src=videoSrc;
  PE.vid.addEventListener("loadedmetadata",function(){PE.dur=PE.vid.duration||hintedDuration||0;if(e.video){if(PE.dur>0){PE.vid.currentTime=PE.r.tin||0;peTrimPaint();peStrip()}else{e.mediaError=true;peStoreNotice(t("pe.store.format"));peSaving(false)}}});
  PE.vid.addEventListener("error",function(){if(!remoteVideo)return;e.mediaError=true;PE.dur=0;peStoreNotice(t("pe.store.format"));peSaving(false)});
  PE.vid.addEventListener("seeked",function(){if(PE.vsrc())peVidFrame()});PE.vid.addEventListener("loadeddata",function(){if(PE.vsrc())peVidFrame()})}
 if(!e.video){try{PE.R.src(PE.src[e.key])}catch(error){peClose();toast(t("pe.store.limit"));return}}
 el.querySelector('[data-pe="done"]').disabled=!!e.note;
 if(e.remote&&e.context){try{var pending=sessionStorage.getItem(pePendingKey(e));
  if(/^\/api\/photo-edit\/operations\/[a-f0-9-]{36}$/.test(pending)){e.pending=pending;peShowPending()}}catch(_){}}
 peModes();pePanel();peSync();peDraw();
 el.tabIndex=-1;el.focus({preventScroll:true})}   /* the dialog itself takes focus (no ring on a tab after a tap); Tab goes on from there */
PE.vsrc=function(){return PE.e&&(PE.e.video||PE.mode==="live"&&PE.play)};
var PEWIDE=matchMedia("(min-width:820px) and (min-aspect-ratio:21/20)");   /* 宽窗：≥820 且横向（媒体查询，不量窗口） */
function peWideNow(){return PEWIDE.matches}
function peTeardown(){var el=$("pe");if(PE.vid){try{PE.vid.pause()}catch(_){}PE.vid.removeAttribute("src");PE.vid.load&&PE.vid.load();PE.vid=null}cancelAnimationFrame(PE.raf);PE.raf=0;PE.play=false;
 PE.R?.dispose?.();
 if(PE.e&&PE.e.remote){delete PE.src[PE.e.key];delete PE.av[PE.e.key];PE.X?.dispose?.();PE.X=null}
 if(el)el.remove();PE.e=null;PE.el=null;PE.R=null;var b=document.querySelector('#pv [data-pe="edit"]');if(b)b.focus()}
function peClose(){var el=$("pe");if(el&&DQLayout.stack().indexOf(el)>=0&&DQLayout.dismiss(el))return;peTeardown()}   /* 关闭交呈现栈：关掉最上一层并派发 dqclose，由下面收尾 */
document.addEventListener("dqclose",function(ev){if(ev.target&&ev.target.id==="pe")peTeardown()});
function peDirty(){return JSON.stringify(PE.r)!==JSON.stringify(PE.base)}
function peCancel(){if(PE.busy)return;if(!peDirty()){peClose();return}ask2(t("pe.discT"),t("pe.discX"),t("pe.disc"),function(){peClose()})}
/* ---- history (this session only, at most 50 steps) ---- */
function peHist(){var s=JSON.stringify(PE.r);if(PE.h[PE.hi]===s)return;PE.h=PE.h.slice(0,PE.hi+1);PE.h.push(s);if(PE.h.length>51)PE.h.shift();PE.hi=PE.h.length-1;peSync()}
function peUndo(){if(PE.hi<=0||PE.busy)return;PE.hi--;PE.r=JSON.parse(PE.h[PE.hi]);peAfter()}
function peRedo(){if(PE.hi>=PE.h.length-1||PE.busy)return;PE.hi++;PE.r=JSON.parse(PE.h[PE.hi]);peAfter()}
function peAfter(){pePanel(true);peSync();peDraw();if(PE.e&&PE.e.video&&PE.vid&&PE.vid.readyState)PE.vid.currentTime=peClamp(PE.vid.currentTime,PE.r.tin,PE.r.tout==null?PE.dur:PE.r.tout)}
function peSync(){var el=PE.el;if(!el)return;var q=function(k){return el.querySelector('[data-pe="'+k+'"]')};q("undo").disabled=PE.hi<=0;q("redo").disabled=PE.hi>=PE.h.length-1;
 var rv=q("revert"),canRev=PE.e.remote?!!(PE.e.context&&PE.e.context.canRevertOriginal):!!PE.ed[PE.e.key],why=PE.e.remote&&PE.e.revertReason;rv.style.display=(canRev||why)?"":"none";rv.disabled=!canRev;rv.title=why||"";rv.setAttribute("aria-label",why||t("pe.revert"));el.classList.toggle("dirty",peDirty())}
/* ---- painting ---- */
function peDraw(){if(PE.raf)return;PE.raf=requestAnimationFrame(function(){PE.raf=0;pePaint()})}
function peVidFrame(){if(!PE.e||!PE.vid||!PE.R)return;PE.R.src(peFrame(PE.vid,PE.fc));pePaint()}
function pePaint(){var e=PE.e,R=PE.R;if(!e||!R)return;var st=$("pestage"),vw=$("peview"),cv=$("pecv");if(!st||!PE.box)return;
 var crop=PE.mode==="crop",r=PE.cmp?PE.base:PE.r,sw0=e.video||PE.mode==="live"&&PE.play?PE.fc:PE.src[e.key],sw=sw0?sw0.width:16,sh=sw0?sw0.height:9,dpr=Math.min(2.5,devicePixelRatio||1);
 $("pecmpl").style.display=PE.cmp?"":"none";
 if(crop){var L=peCropView(),iw=L.O[0]*L.k,ih=L.O[1]*L.k,vx=Math.max(0,L.ix),vy=Math.max(0,L.iy),vw2=Math.max(1,Math.min(L.W,L.ix+iw)-vx),vh2=Math.max(1,Math.min(L.H,L.iy+ih)-vy),
   u=peU(r,e.key,true),W0=Math.min(4096,Math.round(vw2*dpr));u.rot=PE.r.rot;u.fl=PE.r.flip;u.cr=[(vx-L.ix)/iw,(vy-L.iy)/ih,vw2/iw,vh2/ih];   /* only the part of the picture that is on screen, sharp at any zoom */
  vw.style.cssText="position:absolute;left:"+vx+"px;top:"+vy+"px;width:"+vw2+"px;height:"+vh2+"px";R.draw(u,W0,Math.max(1,Math.round(W0*vh2/vw2)));peCropPaint(L);return}
 var D=peOdims(r,sw,sh,false),pad=8,bw=PE.box.w-pad*2,bh=PE.box.h-pad*2-16,k=Math.min(bw/D[0],bh/D[1]),dw=Math.max(1,Math.round(D[0]*k)),dh=Math.max(1,Math.round(D[1]*k)),
  W=Math.min(Math.round(dw*dpr),Math.round(D[0])),H=Math.max(1,Math.round(W*dh/dw));

 if(vw.hasAttribute("style"))vw.removeAttribute("style");   /* 画面框的位置和大小归 CSS（.pe-view 铺满舞台留边、画布 object-fit:contain），这里只出图 */
 R.draw(peU(r,e.key,false),W,H);var cb=$("pecrop");if(cb)cb.remove();PE.cf=null}
/* ---- mode tabs ---- */
function peModesList(){var e=PE.e,L=e.video?["trim","adjust","crop"]:["adjust","crop","beauty"].concat(e.live?["live"]:[]),i=L.indexOf("crop");if(i<0)L.push("filter");else L.splice(i,0,"filter");if(e&&e.remote&&typeof peServerBeautySupported==="function"&&!peServerBeautySupported(e))L=L.filter(function(x){return x!=="beauty"});if(e&&e.remote&&typeof peServerSupported==="function"&&!peServerSupported(e,"filter"))L=L.filter(function(x){return x!=="filter"});return L}
function peModes(){var IM={adjust:IC.peEdit,crop:IC.peCrop,beauty:IC.peBeauty,filter:IC.peFilter,live:IC.peLive,trim:IC.peTrim};
 $("pemodes").innerHTML=peModesList().map(function(m){var on=m===PE.mode;return'<button role="tab" class="pe-mode" data-pem="'+m+'" aria-selected="'+on+'" tabindex="'+(on?0:-1)+'" aria-controls="pepanel">'+IM[m]+"<span>"+t("pe.m."+m)+"</span></button>"}).join("")}
function peMode(m){if(m===PE.mode)return;if(PE.play)pePlay(false);PE.mode=m;PE.el.dataset.mode=m;peModes();pePanel();peDraw();if(m!=="live"&&PE.e&&!PE.e.video&&PE.R)PE.R.src(PE.src[PE.e.key])}
/* ---- panels ---- */
function peSV(){return PE.wide?"":' data-c="ScrollView" data-axis="horizontal"'}   /* E3：窄档的横向一排（调整项、比例、滤镜）是底座横向 ScrollView，伸到屏幕边；宽档竖排不用 */
function peItems(){var L=PE.mode==="beauty"?PEB:PEA;if(!PE.e||!PE.e.remote||typeof peServerSupported!=="function")return L;return L.filter(function(x){return peServerSupported(PE.e,x[0])})}
function pePanel(keep){var p=$("pepanel"),m=PE.mode,e=PE.e;if(!p)return;PE.el.dataset.mode=m;PE.el.dataset.wide=PE.wide?"1":"0";
 if(m==="filter"){peFxFilterPanel(keep);return}
 if(m==="adjust"||m==="beauty"){var L=peItems(),portraitUnavailable=m==="beauty"&&(e.portraitAvailable===false||(e.remote&&typeof peServerBeautySupported==="function"&&!peServerBeautySupported(e))),nf=m==="beauty"&&(!e.f.face||portraitUnavailable),sel=PE.sel[m];if(!L.some(function(x){return x[0]===sel}))sel=PE.sel[m]=L[0]&&L[0][0];
  if(keep&&p.querySelector(".pe-tools")){peToolsPaint();return}
  var beautyNote=!e.f.face?"pe.noFace":portraitUnavailable?"pe.bUnavailable":e.remote&&!e.portraitPreview?"pe.bServerNote":"pe.bNote";
  p.innerHTML=(m==="beauty"?'<p class="pe-hint">'+t(beautyNote)+"</p>":"")+'<div class="pe-name" aria-hidden="true"><b></b><span></span></div>'+
   '<div class="pe-tools"'+peSV()+' role="group" aria-label="'+t("pe.tools")+'">'+L.map(function(x){return'<button class="pe-tool" data-pet="'+x[0]+'"'+(nf?" disabled":"")+'><span class="pe-dial"><i class="pe-ring"></i><i class="pe-ic">'+IC[x[1]]+'</i></span><span class="pe-tl">'+t((m==="beauty"?"pe.b.":"pe.a.")+x[0])+'</span><span class="pe-tv"></span></button>'}).join("")+"</div>"+
   '<div class="pe-ru" role="slider" tabindex="0"'+(nf?' aria-disabled="true"':"")+'></div>';
  peRuler(p.querySelector(".pe-ru"));peToolsPaint();var sb=p.querySelector('[data-pet="'+sel+'"]');if(sb&&!PE.wide)sb.scrollIntoView({block:"nearest",inline:"center"});return}
 if(m==="crop"){var r=PE.r;p.innerHTML='<div class="pe-ars"'+peSV()+' role="radiogroup" aria-label="'+t("pe.c.ratio")+'">'+PEAR.map(function(x){return'<button class="pe-chip" role="radio" data-pear="'+x[0]+'" aria-checked="'+(r.ar===x[0])+'">'+(x[2]?t(x[2]):x[0])+"</button>"}).join("")+"</div>"+
   '<div class="pe-cra"><button class="glass round press" data-pe="orient" aria-label="'+t(r.port?"pe.c.port":"pe.c.land")+'" aria-pressed="'+r.port+'">'+(r.port?IC.pePort:IC.peLand)+'</button>'+
   '<button class="glass round press" data-pe="rot" aria-label="'+t("pe.c.rot")+'">'+IC.peRot+'</button><button class="glass round press" data-pe="flip" aria-label="'+t("pe.c.flip")+'">'+IC.peFlip+'</button>'+
   '<button class="glass cap txt press" data-pe="reset">'+t("pe.c.reset")+"</button></div>";
  var ob=p.querySelector('[data-pe="orient"]');ob.disabled=r.ar==="free"||r.ar==="1:1";peFxStraightenPanel();return}
 if(m==="live"){p.innerHTML='<div class="pe-lv"><button class="glass cap txt press" data-pe="lvplay" aria-pressed="'+!!PE.play+'">'+(PE.play?IC.pePause+"<span>"+t("pe.l.stop"):IC.pePlay+"<span>"+t("pe.l.play"))+'</span></button>'+
   '<button class="cap txt press pe-lvtg" data-pe="lvtg" aria-pressed="'+(PE.r.live!==false)+'">'+IC.peLive+"<span>"+t("pe.l.on")+"</span></button></div>"+
   '<p class="pe-hint">'+t(PE.r.live!==false?"pe.l.note":"pe.l.offNote")+"</p>";return}
 if(m==="trim"){if(!keep||!$("pestrip"))p.innerHTML='<div class="pe-trim"><button class="glass round press" data-pe="vplay" aria-label="'+t("pe.t.play")+'">'+IC.pePlay+'</button>'+
   '<div class="pe-strip" role="group" aria-label="'+t("pe.t.strip")+'"><div class="pe-trk" id="pestrip"><div class="pe-frames"><div class="pe-fr" id="peframes"></div><i class="pe-sel" id="pesel"></i></div>'+
   '<button class="pe-h pe-hl" role="slider" data-peh="in" aria-label="'+t("pe.t.start")+'"></button><button class="pe-h pe-hr" role="slider" data-peh="out" aria-label="'+t("pe.t.end")+'"></button>'+
   '<i class="pe-ph" id="peph" role="slider" tabindex="0" data-peh="head" aria-label="'+t("pe.t.head")+'"></i></div></div></div><p class="pe-tt" id="pett" aria-live="polite"></p>';
  peStrip();peTrimPaint()}}
function peToolsPaint(){var p=$("pepanel"),m=PE.mode,L=peItems(),r=PE.r,sel=PE.sel[m],x0=null;if(!p)return;
 L.forEach(function(x){var b=p.querySelector('[data-pet="'+x[0]+'"]');if(!b)return;var v=r[x[0]],off=!!r.off[x[0]],fr=Math.abs(v)/(x[3]-Math.max(x[2],0)),on=x[0]===sel,nm=t((m==="beauty"?"pe.b.":"pe.a.")+x[0]);if(on)x0=x;
  b.setAttribute("aria-pressed",on);b.classList.toggle("on",on);b.classList.toggle("off",off);b.setAttribute("aria-label",nm+" "+(off?t("pe.off"):peFmt(v)));
  b.querySelector(".pe-tv").textContent=off?t("pe.off"):v?peFmt(v):"";
  b.querySelector(".pe-ring").style.background=v&&!off?"conic-gradient("+(v<0?"rgba(255,255,255,.22) 0 "+(1-fr)+"turn,var(--pey) 0":"var(--pey) 0 "+fr+"turn,rgba(255,255,255,.22) 0")+")":""});
 if(!x0)return;var nb=p.querySelector(".pe-name");nb.firstChild.textContent=t((m==="beauty"?"pe.b.":"pe.a.")+x0[0]);nb.lastChild.textContent=r.off[x0[0]]?t("pe.off"):peFmt(r[x0[0]]);
 var ru=p.querySelector(".pe-ru");if(ru&&ru._paint)ru._paint()}
/* the ruler: ticks slide under a fixed centre mark (horizontal on phones, vertical in the wide side panel) */
function peRuler(el){el.innerHTML='<div class="pe-rut"><i class="pe-ru0"></i></div><i class="pe-ruc"></i>';var tr=el.firstChild,z=tr.firstChild,g=null;
 var it=function(){var k=PE.sel[PE.mode];return peItems().filter(function(x){return x[0]===k})[0]},ax=function(){return PE.wide?"y":"x"},PPU=function(){return PE.wide?2.2:2.6};
 function paint(){var x=it();if(!x)return;var v=PE.r[x[0]],p=PPU(),y=ax()==="y",c=(y?el.clientHeight:el.clientWidth)/2,len=(x[3]-x[2])*p,pos=y?(x[3]-v)*p:(v-x[2])*p,z0=y?x[3]*p:-x[2]*p,st=5*p,mj=25*p,dir=y?"180deg":"90deg";
  /* 刻度画在铺满刻度尺的层的背景上，用背景尺寸／位置滑动，不再让一条比刻度尺长的条子被外框裁切（显示预检 clipped-by-ancestor） */
  var o=c-pos;tr.style.backgroundSize=y?"22px "+len+"px,12px "+len+"px":len+"px 22px,"+len+"px 12px";tr.style.backgroundPosition=y?"0 "+o+"px,5px "+o+"px":o+"px 0,"+o+"px 5px";
  tr.style.backgroundImage="repeating-linear-gradient("+dir+",rgba(255,255,255,.75) 0 2px,transparent 2px "+mj+"px),repeating-linear-gradient("+dir+",rgba(255,255,255,.35) 0 1.5px,transparent 1.5px "+st+"px)";
  z.style[y?"top":"left"]=(o+z0)+"px";z.style[y?"left":"top"]="";z.style.visibility=(o+z0<0||o+z0>c*2-4)?"hidden":"";
  el.setAttribute("aria-label",t((PE.mode==="beauty"?"pe.b.":"pe.a.")+x[0]));el.setAttribute("aria-valuemin",x[2]);el.setAttribute("aria-valuemax",x[3]);el.setAttribute("aria-valuenow",Math.round(v));el.setAttribute("aria-valuetext",PE.r.off[x[0]]?t("pe.off"):peFmt(v));el.setAttribute("aria-orientation",y?"vertical":"horizontal")}
 function set(v,fin){var x=it();if(!x||el.getAttribute("aria-disabled")==="true")return;v=Math.round(peClamp(v,x[2],x[3]));if(PE.r.off[x[0]]&&v!==PE.r[x[0]])delete PE.r.off[x[0]];PE.r[x[0]]=v;peToolsPaint();peDraw();if(fin)peHist()}
 el._paint=paint;el._set=set;
 el.addEventListener("pointerdown",function(e){if(e.button>0)return;var x=it();if(!x)return;g={x:e.clientX,y:e.clientY,v:PE.r[x[0]],id:e.pointerId,m:false};try{el.setPointerCapture(e.pointerId)}catch(_){}el.classList.add("drag")});
 el.addEventListener("pointermove",function(e){if(!g||e.pointerId!==g.id)return;var d=ax()==="y"?(e.clientY-g.y):-(e.clientX-g.x),v=g.v+d/PPU();if(Math.abs(d)>2)g.m=true;if(g.m){if(Math.abs(v)<1.6&&Math.abs(g.v)>2)v=0;set(v,false)}});
 var end=function(e){if(!g||e.pointerId!==g.id)return;var m=g.m;g=null;el.classList.remove("drag");if(m)peHist()};el.addEventListener("pointerup",end);el.addEventListener("pointercancel",end);
 el.addEventListener("dblclick",function(){set(0,true)});
 el.addEventListener("keydown",function(e){var x=it();if(!x)return;var v=PE.r[x[0]],s=e.shiftKey?10:1,k=e.key,nv=null;
  if(k==="ArrowRight"||k==="ArrowUp")nv=v+s;else if(k==="ArrowLeft"||k==="ArrowDown")nv=v-s;else if(k==="PageUp")nv=v+10;else if(k==="PageDown")nv=v-10;else if(k==="Home")nv=x[2];else if(k==="End")nv=x[3];else if(k==="Delete"||k==="Backspace"||k==="0")nv=0;
  if(nv==null)return;e.preventDefault();set(nv,true)});
 requestAnimationFrame(paint)}
function peTool(k){var m=PE.mode,r=PE.r;if(PE.sel[m]!==k){PE.sel[m]=k;if(k==="auto"&&!r.auto){r.auto=50;delete r.off.auto;peHist();peDraw()}peToolsPaint();return}
 if(k==="auto"&&!r.auto){r.auto=50;delete r.off.auto}else if(r[k]){if(r.off[k])delete r.off[k];else r.off[k]=1}else return;peHist();peToolsPaint();peDraw()}
/* ---- crop, the Photos way: the box stays centred and fills the space; the picture moves and zooms under it.
   Drag a corner / edge: the box follows your finger over the still picture, then on release it glides back to the centre and
   grows to fill (the picture zooms with it). Drag anywhere else (or one finger): move the picture. Two fingers / wheel / trackpad
   pinch: zoom around the fingers. The picture always covers the box (no empty space); zoom is limited to 8×.
   Model: r.crop is still the kept part in the rotated / flipped picture, 0..1 — only the view is new. ---- */
function peArVal(r,sw,sh){var x=PEAR.filter(function(a){return a[0]===r.ar})[0],v=x?x[1]:0;if(!v)return 0;var D=peOdims(r,sw,sh,true);if(v<0)v=D[0]/D[1];if(r.ar==="orig")return v;if(r.port)v=1/v;return v}
function peSrcDims(){var e=PE.e,s=e.video?PE.fc:PE.src[e.key];return s?[s.width,s.height]:[16,9]}
function peFit(r){var d=peSrcDims(),D=peOdims(r,d[0],d[1],true),R=peArVal(r,d[0],d[1]);if(!R){return}var c=r.crop,cx=c[0]+c[2]/2,cy=c[1]+c[3]/2,w=1,h=D[0]/R/D[1];if(h>1){h=1;w=D[1]*R/D[0]}
 var x=peClamp(cx-w/2,0,1-w),y=peClamp(cy-h/2,0,1-h);r.crop=[x,y,w,h]}
/* view: k = screen px per picture px, (ix, iy) = where the whole picture's top-left sits on the stage */
function peCropLay(){var st=$("pestage"),W=st.clientWidth,H=st.clientHeight,d=peSrcDims(),O=peOdims(PE.r,d[0],d[1],true),c=PE.r.crop,pad=34,aw=Math.max(40,W-pad*2),ah=Math.max(40,H-pad*2-16),
 cw=c[2]*O[0],ch=c[3]*O[1],k=Math.min(aw/cw,ah/ch),bw=cw*k,bh=ch*k,bx=(W-bw)/2,by=pad+(ah-bh)/2;return{W:W,H:H,O:O,k:k,ix:bx-c[0]*O[0]*k,iy:by-c[1]*O[1]*k}}
function peBoxOf(L){var c=PE.r.crop,iw=L.O[0]*L.k,ih=L.O[1]*L.k;return{x:L.ix+c[0]*iw,y:L.iy+c[1]*ih,w:c[2]*iw,h:c[3]*ih,iw:iw,ih:ih}}
function peCropView(){return PE.cf||peCropLay()}
function peCropSettle(){var from=PE.cf;PE.cf=null;if(!from||!PE.el)return peDraw();var to=peCropLay();
 if(matchMedia("(prefers-reduced-motion: reduce)").matches){pePaint();return}var t0=performance.now();
 (function st(){if(!PE.el)return;var t=Math.min(1,(performance.now()-t0)/280),q=1-Math.pow(1-t,3);PE.cf=t<1?{W:to.W,H:to.H,O:to.O,k:from.k+(to.k-from.k)*q,ix:from.ix+(to.ix-from.ix)*q,iy:from.iy+(to.iy-from.iy)*q,tw:1}:null;pePaint();if(t<1)requestAnimationFrame(st)})()}
function peCropPaint(L){var st=$("pestage"),b=$("pecrop");
 if(!b){b=document.createElement("div");b.id="pecrop";b.className="pe-crop";b.tabIndex=0;b.setAttribute("role","group");b.setAttribute("aria-label",t("pe.c.box"));
  b.innerHTML='<i class="pe-sh"></i><i class="pe-sh"></i><i class="pe-sh"></i><i class="pe-sh"></i><div class="pe-box"><i class="pe-grid"></i>'+["nw","ne","sw","se","n","s","w","e"].map(function(k){return'<b class="pe-k pe-k'+k+'" data-pek="'+k+'"></b>'}).join("")+"</div>";st.appendChild(b);peCropBind(b)}
 var B=peBoxOf(L),x=B.x,y=B.y,w=B.w,h=B.h,W=L.W,H=L.H,bx=b.querySelector(".pe-box"),S=b.querySelectorAll(".pe-sh");
 bx.style.cssText="left:"+x+"px;top:"+y+"px;width:"+w+"px;height:"+h+"px";
 S[0].style.cssText="left:0;top:0;width:"+W+"px;height:"+Math.max(0,y)+"px";S[1].style.cssText="left:0;top:"+(y+h)+"px;width:"+W+"px;height:"+Math.max(0,H-y-h)+"px";
 S[2].style.cssText="left:0;top:"+y+"px;width:"+Math.max(0,x)+"px;height:"+h+"px";S[3].style.cssText="left:"+(x+w)+"px;top:"+y+"px;width:"+Math.max(0,W-x-w)+"px;height:"+h+"px"}
/* zoom the kept part by s around a point at (rx, ry) of the box (0..1); dmx / dmy: extra move in box fractions */
function peZoom(c0,s,rx,ry,dmx,dmy){var q=c0[3]/c0[2],wmax=Math.min(1,1/q),wmin=wmax/8,w=peClamp(c0[2]/s,wmin,wmax),h=w*q,px=c0[0]+rx*c0[2],py=c0[1]+ry*c0[3];
 PE.r.crop=[peClamp(px-rx*w-(dmx||0)*w,0,1-w),peClamp(py-ry*h-(dmy||0)*h,0,1-h),w,h]}
function pePan(c0,fx,fy){PE.r.crop=[peClamp(c0[0]-fx*c0[2],0,1-c0[2]),peClamp(c0[1]-fy*c0[3],0,1-c0[3]),c0[2],c0[3]]}
function peCropBind(b){var g=null,P={},ht=0,hist=function(){clearTimeout(ht);ht=setTimeout(peHist,350)},
 pts=function(){return Object.keys(P).map(function(k){return P[k]})},
 start=function(){var A=pts(),B=peBoxOf(peCropView());if(A.length>=2){var m={x:(A[0].x+A[1].x)/2,y:(A[0].y+A[1].y)/2};g={k:"pinch",d0:Math.hypot(A[0].x-A[1].x,A[0].y-A[1].y)||1,m0:m,c:PE.r.crop.slice(),B:B,rx:peClamp((m.x-B.x)/B.w,0,1),ry:peClamp((m.y-B.y)/B.h,0,1)}}
  else if(A.length===1)g={k:"pan",x:A[0].x,y:A[0].y,c:PE.r.crop.slice(),B:B};else g=null};
 b.addEventListener("pointerdown",function(e){if(e.button>0)return;var k=e.target.dataset&&e.target.dataset.pek;try{b.setPointerCapture(e.pointerId)}catch(_){}e.preventDefault();
  if(k&&!pts().length){var L=peCropView(),B=peBoxOf(L),r0=b.getBoundingClientRect();PE.cf={W:L.W,H:L.H,O:L.O,k:L.k,ix:L.ix,iy:L.iy};
   g={k:k,id:e.pointerId,x:e.clientX,y:e.clientY,c:PE.r.crop.slice(),W:B.iw,H:B.ih,lim:[(-L.ix)/B.iw,(-L.iy)/B.ih,(L.W-L.ix)/B.iw,(L.H-L.iy)/B.ih]};b.classList.add("drag");return}
  if(g&&g.id!=null)return;var r0=b.getBoundingClientRect();P[e.pointerId]={x:e.clientX-r0.left,y:e.clientY-r0.top};start();b.classList.add("drag")});
 b.addEventListener("pointermove",function(e){if(!g)return;
  if(g.id!=null){if(e.pointerId!==g.id)return;peCropMove(g,(e.clientX-g.x)/g.W,(e.clientY-g.y)/g.H);peDraw();return}
  var p=P[e.pointerId];if(!p)return;var r0=b.getBoundingClientRect();p.x=e.clientX-r0.left;p.y=e.clientY-r0.top;var A=pts();
  if(g.k==="pan")pePan(g.c,(p.x-g.x)/g.B.w,(p.y-g.y)/g.B.h);
  else if(g.k==="pinch"&&A.length>=2){var m={x:(A[0].x+A[1].x)/2,y:(A[0].y+A[1].y)/2};peZoom(g.c,Math.hypot(A[0].x-A[1].x,A[0].y-A[1].y)/g.d0,g.rx,g.ry,(m.x-g.m0.x)/g.B.w,(m.y-g.m0.y)/g.B.h)}
  peDraw()});
 var end=function(e){if(!g)return;if(g.id!=null){if(e.pointerId!==g.id)return;g=null;b.classList.remove("drag");peHist();peCropSettle();return}
  if(!P[e.pointerId])return;delete P[e.pointerId];start();if(!g){b.classList.remove("drag");peHist()}};
 b.addEventListener("pointerup",end);b.addEventListener("pointercancel",end);
 b.addEventListener("wheel",function(e){e.preventDefault();var B=peBoxOf(peCropView()),r0=b.getBoundingClientRect(),c=PE.r.crop.slice();
  if(!e.ctrlKey&&!e.metaKey&&Math.abs(e.deltaX)>Math.abs(e.deltaY)*1.5){pePan(c,-e.deltaX/B.w,0);peDraw();hist();return}   /* two-finger sideways swipe on a trackpad: move */
  peZoom(c,Math.exp(-e.deltaY*(e.ctrlKey?.01:.0025)),peClamp((e.clientX-r0.left-B.x)/B.w,0,1),peClamp((e.clientY-r0.top-B.y)/B.h,0,1));peDraw();hist()},{passive:false});
 var gs=null;b.addEventListener("gesturestart",function(e){e.preventDefault();gs=PE.r.crop.slice()});   /* Safari trackpad pinch */
 b.addEventListener("gesturechange",function(e){e.preventDefault();if(gs){peZoom(gs,e.scale,.5,.5);peDraw()}});b.addEventListener("gestureend",function(e){e.preventDefault();gs=null;peHist()});
 b.addEventListener("keydown",function(e){var k=e.key,d={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[k],c=PE.r.crop.slice();
  if(d&&e.shiftKey){e.preventDefault();var L=peCropView(),B=peBoxOf(L);PE.cf={W:L.W,H:L.H,O:L.O,k:L.k,ix:L.ix,iy:L.iy};peCropMove({k:"se",c:c,lim:[(-L.ix)/B.iw,(-L.iy)/B.ih,(L.W-L.ix)/B.iw,(L.H-L.iy)/B.ih]},d[0]*.02,d[1]*.02);peHist();peCropSettle();return}
  if(d){e.preventDefault();pePan(c,d[0]*.06,d[1]*.06);peDraw();hist();return}   /* arrows move the picture in the arrow's direction */
  if(k==="+"||k==="="){e.preventDefault();peZoom(c,1.15,.5,.5);peDraw();hist();return}
  if(k==="-"||k==="_"){e.preventDefault();peZoom(c,1/1.15,.5,.5);peDraw();hist()}})}
function peCropMove(g,dx,dy){var r=PE.r,c=g.c,x=c[0],y=c[1],w=c[2],h=c[3],k=g.k,mn=.05,d=peSrcDims(),D=peOdims(r,d[0],d[1],true),R=peArVal(r,d[0],d[1]),Rn=R?R*D[1]/D[0]:0,
  m=g.lim||[0,0,1,1],X0=Math.max(0,m[0]),Y0=Math.max(0,m[1]),X1=Math.min(1,m[2]),Y1=Math.min(1,m[3]);
 var L=x,T=y,Rr=x+w,B=y+h;if(/w/.test(k))L=peClamp(x+dx,X0,Rr-mn);if(/e/.test(k))Rr=peClamp(Rr+dx,L+mn,X1);if(/n/.test(k))T=peClamp(y+dy,Y0,B-mn);if(/s/.test(k))B=peClamp(B+dy,T+mn,Y1);
 var nw=Rr-L,nh=B-T;
 if(Rn){if(k.length===2){if(Math.abs(nw-w)>=Math.abs(nh-h)*Rn)nh=nw/Rn;else nw=nh*Rn}else if(/[ew]/.test(k))nh=nw/Rn;else nw=nh*Rn;
  var ax=/w/.test(k)?Rr:/e/.test(k)?L:x+w/2,ay=/n/.test(k)?B:/s/.test(k)?T:y+h/2;
  var mw=/w/.test(k)?ax-X0:/e/.test(k)?X1-ax:2*Math.min(ax-X0,X1-ax),mh=/n/.test(k)?ay-Y0:/s/.test(k)?Y1-ay:2*Math.min(ay-Y0,Y1-ay);if(nw>mw){nw=mw;nh=nw/Rn}if(nh>mh){nh=mh;nw=nh*Rn}
  L=/w/.test(k)?ax-nw:/e/.test(k)?ax:ax-nw/2;T=/n/.test(k)?ay-nh:/s/.test(k)?ay:ay-nh/2}
 r.crop=[L,T,nw,nh]}
function peAr(a){var r=PE.r;if(r.ar===a)return;r.ar=a;if(a==="free"||a==="1:1")r.port=false;else if(a!=="orig"&&r.port===false){var d=peSrcDims(),D=peOdims(r,d[0],d[1],true);r.port=D[1]>D[0]}peFit(r);peHist();pePanel();peDraw()}
function peOrient(){var r=PE.r;if(r.ar==="free"||r.ar==="1:1")return;if(r.ar==="orig")r.ar="free";r.port=!r.port;if(r.ar!=="free")peFit(r);peHist();pePanel();peDraw()}
function peRot(){var r=PE.r,c=r.crop;r.rot=(r.rot+1)%4;r.crop=[c[1],1-c[0]-c[2],c[3],c[2]];if(r.ar!=="free"&&r.ar!=="1:1"&&r.ar!=="orig")r.port=!r.port;peHist();pePanel();peDraw()}
function peFlip(){var r=PE.r,c=r.crop;r.flip=!r.flip;r.rot=(4-r.rot)%4;r.crop=[1-c[0]-c[2],c[1],c[2],c[3]];peHist();peDraw()}
function peReset(){var r=PE.r;r.rot=0;r.flip=false;r.crop=[0,0,1,1];r.ar="free";r.port=false;r.straighten=0;peHist();pePanel();peDraw()}
/* ---- video trim ---- */
function peStrip(){var fr=$("peframes"),e=PE.e;if(!fr||!PE.vid||!(PE.vid.readyState>=1))return;var N=PE.wide?10:8;if(fr.childElementCount===N)return;fr.innerHTML="";
 var tv=document.createElement("video");tv.muted=true;tv.preload="auto";tv.src=PE.e&&PE.e.remote&&PE.e.mediaUrl?PE.e.mediaUrl:asset("sample.mp4");var i=0,D=PE.dur;
 var cs=[];for(var j=0;j<N;j++){var c=peFC(e.a,120);fr.appendChild(c);cs.push(c)}
 var next=function(){if(i>=N||!$("peframes")){tv.removeAttribute("src");return}tv.currentTime=Math.min(D-.05,(i+.5)*D/N)};
 tv.addEventListener("seeked",function(){if(cs[i])peFrame(tv,cs[i]);i++;next()});tv.addEventListener("loadedmetadata",next)}
function peTrimPaint(){var st=$("pestrip");if(!st||!PE.e||!PE.e.video)return;var W=st.clientWidth,D=PE.dur||30,r=PE.r,a=r.tin/D,b=(r.tout==null?D:r.tout)/D,ct=PE.vid?PE.vid.currentTime:0,sel=$("pesel");
 sel.style.left=a*W+"px";sel.style.width=(b-a)*W+"px";st.querySelector(".pe-hl").style.left=a*W+"px";st.querySelector(".pe-hr").style.left=b*W+"px";$("peph").style.left=peClamp(ct/D,0,1)*W+"px";
 var hl=st.querySelector(".pe-hl"),hr=st.querySelector(".pe-hr"),ph=$("peph"),te=r.tout==null?D:r.tout;
 [[hl,r.tin,0,te-1],[hr,te,r.tin+1,D],[ph,ct,r.tin,te]].forEach(function(x){x[0].setAttribute("aria-valuenow",x[1].toFixed(1));x[0].setAttribute("aria-valuemin",x[2].toFixed(1));x[0].setAttribute("aria-valuemax",x[3].toFixed(1));x[0].setAttribute("aria-valuetext",peTime(x[1]))});
 $("pett").textContent=peTime(r.tin)+" – "+peTime(te)+" · "+t("pe.t.dur",{d:peTime(te-r.tin)})}
function peTrimSet(k,v,fin){var r=PE.r,D=PE.dur,te=r.tout==null?D:r.tout,vd=PE.vid;
 if(k==="in"){r.tin=Math.round(peClamp(v,0,te-1)*10)/10;if(vd)vd.currentTime=r.tin}
 else if(k==="out"){var o=Math.round(peClamp(v,r.tin+1,D)*10)/10;r.tout=o>=D-.05?null:o;if(vd)vd.currentTime=Math.max(r.tin,(r.tout==null?D:r.tout)-.05)}
 else if(vd)vd.currentTime=peClamp(v,r.tin,te);
 peTrimPaint();if(fin&&k!=="head")peHist()}
function pePlay(on){var v=PE.vid;if(!v)return;PE.play=on;if(on){var r=PE.r,te=r.tout==null?PE.dur:r.tout;if(PE.e.video&&(v.currentTime<r.tin||v.currentTime>=te-.05))v.currentTime=r.tin;var p=v.play();p&&p.catch(noop);peLoop()}else{try{v.pause()}catch(_){}}
 var b=PE.el&&PE.el.querySelector('[data-pe="vplay"]');if(b){b.innerHTML=on?IC.pePause:IC.pePlay;b.setAttribute("aria-label",t(on?"pe.t.pause":"pe.t.play"))}
 if(PE.mode==="live"){pePanel();if(!on&&PE.R){PE.R.src(PE.src[PE.e.key]);peDraw()}}}
function peLoop(){if(!PE.play||!PE.vid||!PE.e)return;var v=PE.vid,r=PE.r,te=PE.e.video?(r.tout==null?PE.dur:r.tout):v.duration||PE.dur;
 if(v.currentTime>=te-.03){if(PE.e.video)v.currentTime=r.tin;else v.currentTime=0}
 if(v.readyState>=2){PE.R.src(peFrame(v,PE.fc));pePaint()}if(PE.e.video)peTrimPaint();requestAnimationFrame(peLoop)}
/* ---- compare: show the version you started from while held ---- */
function peCmp(on){if(PE.cmp===on||!PE.el)return;PE.cmp=on;var b=PE.el.querySelector('[data-pe="cmp"]');if(b)b.setAttribute("aria-pressed",on);pePaint()}
/* ---- save (replace) / revert ---- */
function peBake(e,r){return new Promise(function(ok,fail){var go=function(src){var X=PE.X||(PE.X=peGL(document.createElement("canvas")));X.src(src);var D=peOdims(r,src.width,src.height,false),W=Math.max(1,Math.round(D[0])),H=Math.max(1,Math.round(D[1]));
   if(X.draw(peU(r,e.key,false),W,H)===false){fail(aerr(422,"invalid_output"));return}var url=X.cv.toDataURL("image/jpeg",.9),k=Math.min(1,480/Math.max(W,H)),tc=document.createElement("canvas");tc.width=Math.max(1,Math.round(W*k));tc.height=Math.max(1,Math.round(H*k));tc.getContext("2d").drawImage(X.cv,0,0,tc.width,tc.height);
   ok({url:url,thumb:tc.toDataURL("image/jpeg",.82),a:W/H,dur:e.video?((r.tout==null?PE.dur:r.tout)-r.tin):null})};
  if(!e.video){if(!PE.src[e.key])PE.src[e.key]=peScene(e);go(PE.src[e.key]);return}
  var v=document.createElement("video");v.muted=true;v.preload="auto";v.src=asset("sample.mp4");var fc=peFC(e.a,960);
  v.addEventListener("loadeddata",function(){v.currentTime=Math.max(.05,r.tin)});v.addEventListener("error",function(){fail(aerr(422,"invalid_output"))},{once:true});v.addEventListener("seeked",function(){try{go(peFrame(v,fc))}catch(err){fail(err)}v.removeAttribute("src")},{once:true})})}
async function peDone(){
 var e=PE.e;
 if(!e||PE.busy||e.note&&!e.pending||e.mediaError||(e.remote&&e.video&&!PE.dur))return;
 if(!peDirty()&&!e.pending){peClose();return}
 if(e.remote)return peLiveSave("replace");
 if(PE.play)pePlay(false);
 var r=peCopy(PE.r);
 peSaving(true);
 try{
  if(peIdent(r))delete PE.ed[e.key];
  else{var o=await peBake(e,r);PE.ed[e.key]={r:r,url:o.url,thumb:o.thumb,a:o.a,dur:o.dur,video:e.video,dur0:PE.dur}}
  peClose();peRefresh();toast(t("pe.store.demoSaved"));
 }catch(error){peSaving(false);peStoreNotice(peEditError(error))}
}
function peRevert(){
 var e=PE.e;if(!e||PE.busy||e.pending)return;
 if(e.remote?!e.context?.canRevertOriginal:!PE.ed[e.key])return;
 ask2(t("pe.revT"),t("pe.revX"),t("pe.revert"),function(){
  if(PE.e!==e)return;
  if(e.remote){peLiveSave("revert-original");return}
  delete PE.ed[e.key];peClose();peRefresh();toast(t("pe.reverted"))
 })
}
/* ---- showing the replaced version everywhere the photo appears ---- */
function peRefresh(){peCssSync();if($("pv")&&!PV.src){PV.tlo=null;pvdraw()}}
function peCssSync(){var st=$("pecss");if(!st){st=document.createElement("style");st.id="pecss";document.head.appendChild(st)}var o=[];
 for(var k in PE.ed){var s=PE.ed[k],q='"'+String(k).replace(/["\\]/g,"")+'"',u='url("'+s.thumb+'")';
  o.push('.tlc[data-tl='+q+'],.grid [data-it='+q+'],.pxag [data-it='+q+'],[data-pxi='+q+']{background:center/cover no-repeat '+u+' !important}','.tlc[data-tl='+q+']>img,.pxag [data-it='+q+'] img{opacity:0 !important}',
   '.tlc[data-tl='+q+']:before,.grid [data-it='+q+']:before,.pxag [data-it='+q+']:before{content:var(--pe-edl);position:absolute;z-index:2;left:4px;bottom:4px;padding:1px 6px;border-radius:999px;background:rgba(0,0,0,.5);color:#fff;font:600 10px/16px -apple-system,system-ui,sans-serif;pointer-events:none}')}
 o.unshift(":root{--pe-edl:"+JSON.stringify(t("pe.edited"))+"}");st.textContent=o.join("\n")}
function peImg(key,n,v){var s=PE.ed[key];return'<i class="pimg lvi pe-edi" style="--a:'+s.a+'" data-lvi="'+n+'" data-pe-key="'+imesc(key)+'"'+(v?' data-v="1"':"")+'><img class="lvt" alt="" src="'+s.thumb+'">'+(v?"":'<img class="lvp ok" alt="" src="'+s.url+'">')+"</i>"}
/* viewer: Edit button, "Edited" and HDR chips (called after every pvdraw) */
function peViewer(){var p=$("pv");if(!p||PV.src)return;var e=peCur(),bar=p.querySelector(".pbar"),b=bar&&bar.querySelector('[data-pe="edit"]');
 if(bar&&!b){b=document.createElement("button");b.dataset.pe="edit";b.dataset.keep="";b.setAttribute("aria-label",t("pe.edit"));b.innerHTML=IC.peEdit;var fv=$("pvfav");if(fv&&fv.parentNode===bar)bar.insertBefore(b,fv.nextSibling);else bar.appendChild(b)}
 if(b)b.style.display=e&&e.mine&&!(PV.lv&&mrog())?"":"none";
 var tp=p.querySelector(".ptop"),mk=function(id,cl){var x=$(id);if(!x&&tp){x=document.createElement("span");x.id=id;x.className="glass cap txt "+cl;x.setAttribute("data-placement","trailing");tp.insertBefore(x,$("pvn"))}return x};
 var s=e&&PE.ed[e.key],f=e&&!e.video?peFlags(e):null,ce=mk("peedc","pe-edc"),ch=mk("pehdc","pe-hdc");
 if(ce){ce.textContent=t("pe.edited");ce.style.display=s||e?.it?._peEdited?"":"none"}if(ch){ch.textContent="HDR";ch.setAttribute("aria-label",t("pe.hdr"));ch.style.display=f&&f.hdr?"":"none"}
 if(s&&s.video&&s.dur!=null&&$("pvt2"))$("pvt2").textContent=fmt(Math.round(s.dur));glassUp()}
/* viewer playback of an edited video / Live Photo: frames go through the same shader into a canvas over the <video> */
function peHook(v){var e=peCur();if(!e||v._pe)return;var s=PE.ed[e.key];if(!s)return;var host=v.parentNode;if(!host)return;
 var V=PE.V||(PE.V=peGL(document.createElement("canvas"))),cv=V.cv,fc=peFC(e.a,720);cv.className="pe-vc";host.appendChild(cv);v._pe=1;v.style.opacity="0";
 if(s.video){v.addEventListener("timeupdate",function(){var te=s.r.tout==null?1e9:s.r.tout;if(v.currentTime<s.r.tin-.2)v.currentTime=s.r.tin;else if(v.currentTime>=te){v.pause();v.currentTime=s.r.tin}});if(v.currentTime<s.r.tin)v.currentTime=s.r.tin}
 var step=function(){if(!v.isConnected||!cv.isConnected){if(cv.parentNode===host&&!v.isConnected)cv.remove();return}if(v.readyState>=2){V.src(peFrame(v,fc));var D=peOdims(s.r,fc.width,fc.height,false);V.draw(peU(s.r,e.key,false),Math.round(D[0]),Math.round(D[1]))}requestAnimationFrame(step)};step()}
/* ---- on / off (product decision: photo editing may ship after 1.0.0 and must not hold anything up). Default: only the Proto build
   (BUILDCH.ch === "proto") has it. Everywhere else nothing below is attached: no Edit button, no listeners, no wrappers, so the
   viewer behaves exactly as without b92. To turn it on in another build: NWEB_PHOTOEDIT=1 bash work/rebuild.sh (the patch file
   sets PE_FORCE below to true at splice time). ---- */
var PE_FORCE=true;
PE.on=PE_FORCE&&brandFeature("photoEdit");PE.hooks=0;
if(PE.on){PE.hooks=1;
if(typeof PHX!=="undefined"&&PHX.on)PHX.on("binding",function(binding){if(binding.bound&&PE.el&&PE.e&&PE.e.reconnect)peReconnectRefresh()});
document.addEventListener("play",function(ev){var v=ev.target;if(v&&v.tagName==="VIDEO"&&v.closest&&v.closest("#pvs")&&!$("pe"))peHook(v)},true);
/* ---- events ---- */
document.addEventListener("click",function(ev){var b=ev.target.closest&&ev.target.closest("[data-pe],[data-pem],[data-pet],[data-pear]");if(!b)return;
 if(b.dataset.pe==="edit"){ev.stopPropagation();ev.preventDefault();peOpen();return}
 if(!PE.el||!PE.el.contains(b))return;ev.stopPropagation();if(b.disabled)return;
 if(b.dataset.pem){peMode(b.dataset.pem);var f=PE.el.querySelector('[data-pem="'+b.dataset.pem+'"]');f&&f.focus();return}
 if(b.dataset.pet){peTool(b.dataset.pet);return}
 if(b.dataset.pear){peAr(b.dataset.pear);var g=PE.el.querySelector('[data-pear="'+b.dataset.pear+'"]');g&&g.focus();return}
 var k=b.dataset.pe;
 if(k==="cancel")peCancel();else if(k==="done")peDone();else if(k==="undo")peUndo();else if(k==="redo")peRedo();else if(k==="revert")peRevert();
 else if(k==="reconnect"){if(typeof PHX!=="undefined"&&PHX.bindOpen)PHX.bindOpen(null,true);}
 else if(k==="rot")peRot();else if(k==="flip")peFlip();else if(k==="reset")peReset();else if(k==="orient"){peOrient();var o=PE.el.querySelector('[data-pe="orient"]');o&&o.focus()}
 else if(k==="vplay")pePlay(!PE.play);else if(k==="lvplay"){pePlay(!PE.play);var lp=PE.el.querySelector('[data-pe="lvplay"]');lp&&lp.focus()}
 else if(k==="lvtg"){PE.r.live=PE.r.live===false;peHist();pePanel();var lt=PE.el.querySelector('[data-pe="lvtg"]');lt&&lt.focus()}
},true);
/* hold to compare: the button or the picture itself (not while cropping) */
document.addEventListener("pointerdown",function(ev){if(!PE.el||ev.button>0)return;var c=ev.target.closest&&(ev.target.closest('[data-pe="cmp"]')||PE.mode!=="crop"&&ev.target.closest("#peview"));if(!c||!PE.el.contains(c))return;peCmp(true);
 var up=function(){removeEventListener("pointerup",up,true);removeEventListener("pointercancel",up,true);peCmp(false)};addEventListener("pointerup",up,true);addEventListener("pointercancel",up,true)},true);
document.addEventListener("contextmenu",function(ev){if(PE.el&&PE.el.contains(ev.target))ev.preventDefault()},true);
/* trim handles / playhead: drag and keys */
document.addEventListener("pointerdown",function(ev){var h=ev.target.closest&&ev.target.closest("[data-peh]"),st=$("pestrip");if(!st||!PE.el||!(h&&st.contains(h)||ev.target.closest&&ev.target.closest(".pe-frames")))return;
 ev.preventDefault();if(PE.play)pePlay(false);var k=h?h.dataset.peh:"head",R0=st.getBoundingClientRect(),D=PE.dur,mv=function(e){peTrimSet(k,(e.clientX-R0.left)/R0.width*D,false)};if(!h)mv(ev);st.classList.add("drag");
 var up=function(e){removeEventListener("pointermove",mv,true);removeEventListener("pointerup",up,true);removeEventListener("pointercancel",up,true);st.classList.remove("drag");peTrimSet(k,(e.clientX-R0.left)/R0.width*D,true)};
 addEventListener("pointermove",mv,true);addEventListener("pointerup",up,true);addEventListener("pointercancel",up,true)},true);
/* keys: Esc = Cancel, Cmd/Ctrl+Z = undo, Shift+Cmd/Ctrl+Z or Ctrl+Y = redo, trim handles with arrows; nothing leaks to the viewer under the editor */
addEventListener("keydown",function(ev){if(!PE.el||$("ov").querySelector("#pe~.sheetwrap"))return;var mod=PE.mac?ev.metaKey:ev.ctrlKey,k=ev.key;
 if(mod&&(k==="z"||k==="Z")){ev.preventDefault();ev.stopPropagation();if(ev.shiftKey)peRedo();else peUndo();return}
 if(mod&&!PE.mac&&(k==="y"||k==="Y")){ev.preventDefault();ev.stopPropagation();peRedo();return}},true);
function peKeys(ev){if(!PE.el||!PE.el.contains(ev.target))return;var h=ev.target.dataset&&ev.target.dataset.peh,k=ev.key;
 if(h&&(k==="ArrowLeft"||k==="ArrowRight"||k==="ArrowUp"||k==="ArrowDown")){ev.preventDefault();var r=PE.r,s=(ev.shiftKey?1:.1)*(k==="ArrowLeft"||k==="ArrowDown"?-1:1),cur=h==="in"?r.tin:h==="out"?(r.tout==null?PE.dur:r.tout):PE.vid?PE.vid.currentTime:0;peTrimSet(h,cur+s,true)}
 if(ev.target.closest('[role="tablist"]')&&(k==="ArrowLeft"||k==="ArrowRight")){ev.preventDefault();var L=peModesList(),i=L.indexOf(PE.mode)+(k==="ArrowRight"?1:-1);peMode(L[(i+L.length)%L.length]);var f=PE.el.querySelector('[data-pem="'+PE.mode+'"]');f&&f.focus()}
 if(ev.target.dataset&&ev.target.dataset.pe==="cmp"&&(k===" "||k==="Enter")&&!ev.repeat){ev.preventDefault();peCmp(true)}
 if(k==="Tab"){var F=[].filter.call(PE.el.querySelectorAll('button:not([disabled]),[tabindex="0"]'),function(x){return x.offsetParent!==null});if(F.length){var a=F[0],z=F[F.length-1];if(ev.shiftKey&&document.activeElement===a){ev.preventDefault();z.focus()}else if(!ev.shiftKey&&document.activeElement===z){ev.preventDefault();a.focus()}}}
 ev.stopPropagation()}
document.addEventListener("keyup",function(ev){if(PE.el&&ev.target.dataset&&ev.target.dataset.pe==="cmp"&&(ev.key===" "||ev.key==="Enter")){ev.preventDefault();peCmp(false)}});
document.addEventListener("dqresize",function(){if(!PE.el)return;var w=peWideNow();if(w!==PE.wide){PE.wide=w;pePanel()}else{var ru=document.querySelector("#pe .pe-ru");ru&&ru._paint&&ru._paint()}if(PE.mode==="trim")peTrimPaint();peDraw()});
/* wrappers: viewer redraw adds the Edit button / chips; closing the viewer closes the editor; a Live Photo saved with Live off stays still */
var peLvi0=lvimg;lvimg=function(n){var it=PV.lv&&PV.lv.items[n];if(it&&PE.ed[it.id])return peImg(it.id,n,it.kind==="video");return peLvi0.apply(this,arguments)};   /* outside the demo wrapper that paints colour tiles */
var pePvd0=pvdraw;pvdraw=function(){var r=pePvd0.apply(this,arguments);peViewer();return r};
var peShut0=shut;shut=function(){if(PE.el)peClose();return peShut0.apply(this,arguments)};
if(typeof pxIsLive==="function"){PE.lv0=pxIsLive;pxIsLive=function(it){var s=it&&PE.ed[it.id];if(s&&s.r.live===false)return false;return PE.lv0(it)||peDemoLive(it)}}
if(typeof pxLiveSrc==="function"){PE.ls0=pxLiveSrc;pxLiveSrc=function(it){return PE.ls0(it)||(peDemoLive(it)?asset("sample.mp4"):null)}}
}

/* Edited photo previews.
   A logical photo id survives an Immich edit, while its current asset and
   generated derivatives do not. Keep one state per (user, id, revision), use
   a revisioned URL for every normal photo entry point, and keep a local JPEG
   (or the versioned original) visible until both derivatives decode. */
var PE7 = {
  owner: null,
  states: new Map(),
  revisions: {},
  pending: {},
  waitMs: 8000,
  lateMs: 10000,
  retryMs: [0, 250, 500, 1000, 2000, 3000]
};

function pe7Owner() {
  var owner = String(typeof lmuid === "function" ? lmuid() : "-");
  if (owner === PE7.owner) return owner;
  PE7.states.forEach(pe7Release);
  PE7.states.clear();
  PE7.owner = owner;
  PE7.revisions = {};
  PE7.pending = {};
  try {
    var saved = JSON.parse(sessionStorage.getItem("nweb-photo-previews:" + owner) || "{}");
    Object.keys(saved || {}).forEach(function (id) {
      var value = saved[id];
      if (value && typeof value === "object") {
        if (+value.revision > 0) PE7.revisions[id] = +value.revision;
        if (+value.revision > 0 && value.pending !== false) PE7.pending[id] = +value.revision;
      } else if (+value > 0) {
        PE7.revisions[id] = +value;
        PE7.pending[id] = +value;
      }
    });
  } catch (_) {}
  return owner;
}

function pe7Persist() {
  var out = {};
  Object.keys(PE7.revisions).forEach(function (id) {
    if (+PE7.revisions[id] > 0) out[id] = {revision: +PE7.revisions[id], pending: PE7.pending[id] === +PE7.revisions[id]};
  });
  try { sessionStorage.setItem("nweb-photo-previews:" + PE7.owner, JSON.stringify(out)); } catch (_) {}
}

function pe7Revision(value) {
  if (!value) return 0;
  if (typeof value === "object") {
    if (+value.revision > 0) return +value.revision;
    return pe7Revision(value.thumb || value.preview || value.original || value.images && value.images.primary);
  }
  var m = /(?:[?&])v=edit-r(\d+)(?:&|$)/.exec(String(value));
  return m ? +m[1] : 0;
}

function pe7Url(id, size, revision) {
  return "/api/photos/" + encodeURIComponent(id) + "/image?size=" + size + "&v=edit-r" + revision;
}

function pe7PostMedia(item) {
  var url = String(item && (item.thumb || item.preview || item.original) || "");
  return /\/api\/posts\/[^/]+\/media\//.test(url);
}

function pe7Urls(id, revision) {
  return {thumb: pe7Url(id, "thumb", revision), preview: pe7Url(id, "preview", revision), original: pe7Url(id, "original", revision)};
}

function pe7PhotoLike(item, allowKnown) {
  if (!item || !item.id || item.kind === "video") return false;
  var source = String(item.thumb || item.preview || item.original || "");
  if (pe7PostMedia(item)) return false;
  if (/\/api\/(?:posts|public\/posts|moments)\//.test(source)) return false;
  return item.kind === "photo" || !!(allowKnown && (PE7.states.has(String(item.id)) || PE7.revisions[String(item.id)] || pe7Revision(item)));
}

function pe7VersionItem(item, revision) {
  if (!item || !revision || !pe7PhotoLike(item, true) || pe7PostMedia(item)) return item;
  item.revision = +revision;
  item.thumb = pe7Url(item.id, "thumb", revision);
  if (Object.prototype.hasOwnProperty.call(item, "preview") || item.kind === "photo") item.preview = pe7Url(item.id, "preview", revision);
  if (Object.prototype.hasOwnProperty.call(item, "original")) item.original = pe7Url(item.id, "original", revision);
  if (Object.prototype.hasOwnProperty.call(item, "full")) item.full = pe7Url(item.id, "full", revision);
  return item;
}

/* A memory shared through a post is authorized only for that post's preview.
   Retry its versioned URL while the image remains mounted. */
function pe7PostBind(node, item) {
  if (!node || !pe7PostMedia(item) || !pe7Revision(item)) return;
  var image = node.querySelector("img");
  if (!image || image.dataset.pePostRetry) return;
  image.dataset.pePostRetry = "1";
  var url = image.getAttribute("src"), timer, delay = 1000;
  function retry() {
    if (!image.isConnected || image.getAttribute("src") !== url) return;
    if (!document.hidden) image.src = url;
    else schedule();
  }
  function schedule() {
    node.dataset.photoProcessing = pe7Label();
    clearTimeout(timer);
    timer = setTimeout(retry, delay);
    delay = Math.min(delay * 2, 10000);
  }
  image.addEventListener("load", function () {
    clearTimeout(timer);
    delete node.dataset.photoProcessing;
  });
  image.addEventListener("error", schedule);
  if (image.complete && !image.naturalWidth) schedule();
}

function pe7ReleaseUrl(url) {
  if (url && /^blob:/.test(url)) { try { URL.revokeObjectURL(url); } catch (_) {} }
}

function pe7Release(state) {
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  if (state.fetches) state.fetches.forEach(function (controller) { controller.abort(); });
  if (state.fetches) state.fetches.clear();
  pe7ReleaseUrl(state.local);
  state.local = null;
}

function pe7Attr(value) {
  return typeof mdesc === "function" ? mdesc(String(value)) : String(value).replace(/[&<>"']/g, function (x) {
    return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[x];
  });
}

function pe7Label() { return t("pe.store.processingBadge"); }

function pe7State(id, revision, pending) {
  pe7Owner();
  id = String(id); revision = +revision;
  var state = PE7.states.get(id);
  if (state && state.revision === revision) return state;
  if (state) pe7Release(state);
  var remote = pe7Urls(id, revision);
  state = {
    id: id,
    revision: revision,
    remote: remote,
    status: pending ? "processing" : "ready",
    local: null,
    fallback: remote.original,
    thumb: pending ? null : remote.thumb,
    preview: pending ? null : remote.preview,
    started: false,
    paused: false,
    attempt: 0,
    token: 0,
    timer: 0,
    fetches: new Set(),
    deadline: 0
  };
  PE7.states.set(id, state);
  return state;
}

function pe7StateFor(item) {
  if (!PE.on || !API.live) return null;
  pe7Owner();
  if (!pe7PhotoLike(item, true)) return null;
  var id = String(item.id), itemRevision = pe7Revision(item), state = PE7.states.get(id);
  var known = Math.max(itemRevision, +(PE7.revisions[id] || 0), state ? state.revision : 0);
  if (!known) return null;
  if (state && state.revision !== known) state = null;
  var pending = PE7.pending[id] === known;
  /* A fresh tab may receive edit-rN from the API before it has our session
     record. Probe once, then remember whether that revision was ready. */
  if (itemRevision === known && (!Object.prototype.hasOwnProperty.call(PE7.revisions, id) || +(PE7.revisions[id] || 0) < itemRevision)) {
    PE7.revisions[id] = known;
    PE7.pending[id] = known;
    pe7Persist();
    pending = true;
  }
  if (!state) state = pe7State(id, known, pending);
  if (pending && state.status !== "ready" && !state.started) pe7Start(state);
  return state;
}

function pe7Image(state, size) {
  if (!state) return null;
  if (state.local) return state.local;
  if (state.status === "ready") return size === "preview" ? state.preview : state.thumb;
  return state.fallback || state.remote.original;
}

function pe7PendingThumb(item) {
  var state = pe7StateFor(item);
  return state ? pe7Image(state, "thumb") : null;
}

/* Names used by the existing b92 splice and by the save path. */
function pePendingThumb(item) { return pe7PendingThumb(item); }
function pePreviewEntry(item) { return pe7StateFor(item); }

function pe7Mark(node, id, state, size) {
  if (!node) return;
  node.setAttribute("data-pe7-id", String(id));
  if (size) node.setAttribute("data-pe7-size", size);
  if (state && state.status === "processing") node.setAttribute("data-photo-processing", pe7Label());
  else node.removeAttribute("data-photo-processing");
}

function pe7Decor(html, item, state, size) {
  if (!state || !item || !item.id) return html;
  var attrs = ' data-pe7-id="' + pe7Attr(item.id) + '" data-pe7-size="' + (size || "thumb") + '"';
  if (state.status === "processing") attrs += ' data-photo-processing="' + pe7Attr(pe7Label()) + '"';
  return String(html).replace(/<i\b/, "<i" + attrs);
}

function pe7Apply(image, url) {
  if (!image || !url || image.dataset.pe7Url === url) return;
  image.dataset.pe7Url = url;
  image.removeAttribute("data-src");
  image.src = url;
  image.classList.add("ok");
}

function pe7FilmstripVisible() {
  if (!PV.lv) return;
  var items = PV.lv.items || [], offset = Number(PV.tlo) || 0;
  document.querySelectorAll("#pvtb [data-tb]").forEach(function (node) {
    var item = items[offset + Number(node.dataset.tb)];
    if (!item) return;
    var state = PE7.states.get(String(item.id));
    if (state) {
      pe7Mark(node, item.id, state, "thumb");
      node.style.backgroundImage = 'url("' + String(pe7Image(state, "thumb")).replace(/"/g, "\\\"") + '")';
    } else if (node.hasAttribute("data-pe7-id")) {
      node.removeAttribute("data-pe7-id");
      node.removeAttribute("data-photo-processing");
    }
  });
}

function pe7RefreshVisible(id, state) {
  state = state || PE7.states.get(String(id));
  if (!state) return;
  var sid = String(id), thumb = pe7Image(state, "thumb");
  document.querySelectorAll("[data-tl],[data-it]").forEach(function (node) {
    if (String(node.dataset.tl || node.dataset.it) !== sid) return;
    pe7Mark(node, sid, state, "thumb");
    pe7Apply(node.querySelector("img"), thumb);
  });
  document.querySelectorAll("#phsg [data-phsi]").forEach(function (node) {
    var item = PHS.items[Number(node.dataset.phsi)];
    if (item && String(item.id) === sid) {
      pe7Mark(node, sid, state, "thumb");
      pe7Apply(node.querySelector("img"), thumb);
    }
  });
  (MEM.list || []).forEach(function (memory) {
    var cover = (memory.covers || [])[0];
    if (!cover || String(cover.id) !== sid) return;
    var node = Array.prototype.find.call(document.querySelectorAll("#memlane [data-memory]"), function (x) { return x.dataset.memory === String(memory.id); });
    if (node) {
      var coverState = pe7StateFor(cover);
      if (coverState) { pe7Mark(node, sid, coverState, "thumb"); pe7Apply(node.querySelector("img"), pe7Image(coverState, "thumb")); }
      else pe7PostBind(node, cover);
    }
  });
  var current = PV.lv && PV.lv.items && PV.lv.items[PV.n];
  if (current && String(current.id) === sid) {
    var pimg = document.querySelector("#pvs .pimg");
    if (pimg) pe7Mark(pimg, sid, state, "preview");
  }
  var stage = $("memstage");
  if (stage && MEM.viewer && MEM.viewer.items[MEM.viewer.index] && String(MEM.viewer.items[MEM.viewer.index].id) === sid) {
    var stageItem = MEM.viewer.items[MEM.viewer.index], stageState = pe7StateFor(stageItem);
    if (stageState) pe7Mark(stage, sid, stageState, "preview");
    else pe7PostBind(stage, stageItem);
  }
  Object.keys(PXM.lists || {}).forEach(function (key) { (PXM.lists[key] || []).forEach(function (album) {
    if (!album.cover || String(album.cover.id) !== sid) return;
    var button = document.querySelector('[data-pxa="' + pe7Attr(album.id) + '"]');
    var cover = button && button.querySelector(".pxcv");
    if (cover) pe7Mark(cover, sid, state, "thumb");
  }); });
  pe7FilmstripVisible();
  pe7Paint(state);
}

function pe7Paint(state) {
  if (!state) return;
  var id = pe7Attr(state.id);
  document.querySelectorAll('[data-pe7-id="' + id + '"]').forEach(function (node) {
    pe7Mark(node, state.id, state, node.getAttribute("data-pe7-size") || "thumb");
    pe7Apply(node.matches && node.matches("img") ? node : node.querySelector("img"), pe7Image(state, node.getAttribute("data-pe7-size") === "preview" ? "preview" : "thumb"));
  });
  var current = typeof PV !== "undefined" && PV.lv && PV.lv.items && PV.lv.items[PV.n];
  if (current && String(current.id) === state.id) {
    var p = document.querySelector("#pvs");
    if (p) {
      pe7Apply(p.querySelector(".lvt"), pe7Image(state, "thumb"));
      pe7Apply(p.querySelector(".lvp"), pe7Image(state, "preview"));
    }
  }
  pe7FilmstripVisible();
}

function pe7Fetch(url, state) {
  var controller = new AbortController(), timer = setTimeout(function () { controller.abort(); }, 3500);
  if (state && state.fetches) state.fetches.add(controller);
  return fetch(url, {credentials: "same-origin", cache: "no-store", signal: controller.signal}).then(function (response) {
    var processing = response.headers.get("X-Nweb-Photo-Processing") === "1";
    if (processing) { response.body && response.body.cancel(); return {processing: true}; }
    if (!response.ok) { response.body && response.body.cancel(); var error = new Error("image_http_" + response.status); error.status = response.status; throw error; }
    return response.blob().then(function (blob) {
      var objectUrl = URL.createObjectURL(blob), image = new Image();
      image.src = objectUrl;
      return (image.decode ? image.decode() : Promise.resolve()).then(function () { return {url: objectUrl, processing: processing}; }, function (error) { pe7ReleaseUrl(objectUrl); throw error; });
    });
  }).finally(function () { clearTimeout(timer); if (state && state.fetches) state.fetches.delete(controller); });
}

function pe7Current(state, token) { return state && PE7.states.get(state.id) === state && state.token === token; }
function pe7Visible() { return typeof document === "undefined" || document.visibilityState !== "hidden"; }

function pe7Stop(state) {
  if (!state) return;
  clearTimeout(state.timer);
  state.timer = 0;
  if (state.fetches) state.fetches.forEach(function (controller) { controller.abort(); });
  if (state.fetches) state.fetches.clear();
  state.started = false;
  state.paused = false;
  state.status = "blocked";
  pe7Paint(state);
}

function pe7Schedule(state, token, delay) {
  if (!pe7Current(state, token)) return;
  if (!pe7Visible()) { state.paused = true; return; }
  clearTimeout(state.timer);
  state.timer = setTimeout(function () { pe7Probe(state, token); }, delay);
}

function pe7ProbePair(state) {
  return Promise.all([pe7Fetch(state.remote.thumb, state), pe7Fetch(state.remote.preview, state)].map(function (request) {
    return request.then(function (value) { return {ok: true, value: value}; }, function (error) { return {ok: false, error: error}; });
  }));
}

function pe7Probe(state, token) {
  if (!pe7Current(state, token) || !pe7Visible()) { if (state) state.paused = true; return; }
  pe7ProbePair(state).then(function (results) {
    var failed = results.filter(function (result) { return !result.ok; }), got = results.filter(function (result) { return result.ok; }).map(function (result) { return result.value; });
    try {
      if (!pe7Current(state, token)) return;
      if (failed.some(function (result) { return result.error && (result.error.status === 401 || result.error.status === 403); })) {
        pe7Stop(state);
        return;
      }
      if (failed.length || got.some(function (value) { return value.processing; })) {
        if (Date.now() >= state.deadline) {
          pe7Paint(state);
          pe7Schedule(state, token, PE7.lateMs);
        } else pe7Schedule(state, token, PE7.retryMs[Math.min(state.attempt++, PE7.retryMs.length - 1)]);
        return;
      }
      state.status = "ready";
      state.thumb = state.remote.thumb;
      state.preview = state.remote.preview;
      delete PE7.pending[state.id];
      pe7Persist();
      if (state.fetches) state.fetches.forEach(function (controller) { controller.abort(); });
      if (state.fetches) state.fetches.clear();
      pe7ReleaseUrl(state.local); state.local = null;
      state.fallback = state.remote.original;
      pe7Paint(state);
    } finally {
      got.forEach(function (value) { pe7ReleaseUrl(value.url); });
    }
  });
}

function pe7Start(state) {
  if (!state || state.started || state.status === "ready" || state.status === "blocked") return;
  if (!pe7Visible()) { state.paused = true; return; }
  state.paused = false;
  state.started = true;
  state.status = "processing";
  state.attempt = 0;
  state.deadline = Date.now() + PE7.waitMs;
  state.token += 1;
  var token = state.token;
  pe7Paint(state);
  pe7Probe(state, token);
}

function pe7Begin(id, revision, blob) {
  pe7Owner();
  if (typeof PV !== "undefined" && PV.oim) { PV.oim.onload = null; PV.oim.src = ""; PV.oim = null; }
  var old = PE7.states.get(String(id));
  if (old) { pe7Release(old); PE7.states.delete(String(id)); }
  PE7.revisions[id] = +revision;
  PE7.pending[id] = +revision;
  pe7Persist();
  var state = pe7State(id, revision, true);
  state.local = blob ? URL.createObjectURL(blob) : null;
  pe7Start(state);
  pe7Paint(state);
  return state;
}

function pe7Ready(id, revision) {
  pe7Owner();
  if (typeof PV !== "undefined" && PV.oim) { PV.oim.onload = null; PV.oim.src = ""; PV.oim = null; }
  var old = PE7.states.get(String(id));
  if (old) { pe7Release(old); PE7.states.delete(String(id)); }
  PE7.revisions[id] = +revision;
  delete PE7.pending[id];
  pe7Persist();
  var state = pe7State(id, revision, false);
  state.status = "ready";
  state.thumb = state.remote.thumb;
  state.preview = state.remote.preview;
  pe7Paint(state);
  return state;
}

function pe7AfterFresh(e, result, blob) {
  if (!e || !e.key || !result || !result.revision) return null;
  var state = result.action === "replace" ? pe7Begin(e.key, result.revision, blob) : pe7Ready(e.key, result.revision);
  pe7TouchCaches(e.key, result.revision);
  return state;
}

function peTrackSavedPhoto(e, result, blob) { return pe7AfterFresh(e, result, blob); }

function pe7TouchCaches(id, revision) {
  function touch(item) { if (item && String(item.id) === String(id) && pe7PhotoLike(item, true)) pe7VersionItem(item, revision); }
  touch(LMI[id]); touch(LPD[id]);
  Object.keys(LMS).forEach(function (key) { (LMS[key].items || []).forEach(touch); });
  Object.keys(PXM.items || {}).forEach(function (key) { (PXM.items[key] || []).forEach(touch); });
  Object.keys(PXM.lists || {}).forEach(function (key) { (PXM.lists[key] || []).forEach(function (album) { if (album && album.cover) touch(album.cover); }); });
  Object.keys(PXM.alb || {}).forEach(function (key) { var album = PXM.alb[key]; if (album && album.cover) touch(album.cover); });
  (PHS.items || []).forEach(touch);
  (MEM.list || []).forEach(function (memory) { (memory.covers || []).forEach(function (cover) { if (cover && cover.kind === "photo") touch(cover); }); });
  Object.keys(TL.S || {}).forEach(function (key) { var T = TL.S[key]; (T.B || []).forEach(function (bucket) { (bucket.items || []).forEach(touch); }); });
  Object.keys(TL.selIt || {}).forEach(function (key) { touch(TL.selIt[key]); });
  if (PV.lv && PV.lv.items) PV.lv.items.forEach(touch);
}

if (PE.on) {
  var pe7Tl0 = tlCell;
  tlCell = function (item, x, y) {
    var state = pe7StateFor(item), shown = state ? Object.assign({}, item, {thumb: pe7Image(state, "thumb")}) : item, node = pe7Tl0(shown, x, y);
    if (state) pe7Mark(node, item.id, state, "thumb");
    else { node.removeAttribute("data-pe7-id"); node.removeAttribute("data-photo-processing"); }
    return node;
  };
  function pe7Cell(renderer, item) {
    var state = pe7StateFor(item);
    if (!state) return renderer(item);
    return pe7Decor(renderer(Object.assign({}, item, {thumb: pe7Image(state, "thumb")}), item), item, state, "thumb");
  }
  var pe7Px0 = pxCell, pe7Lp0 = lpcell, pe7Cov0 = pxCov, pe7View0 = lvimg, pe7Prev0 = lpprev, pe7Orig0 = lvorig, pe7Porig0 = lporig, pe7Tb0 = lptb;
  pxCell = function (item) { return pe7Cell(pe7Px0, item); };
  lpcell = function (item) { return pe7Cell(pe7Lp0, item); };
  pxCov = function (album) {
    var cover = album && album.cover, state = pe7StateFor(cover);
    if (!state) return pe7Cov0(album);
    var copy = Object.assign({}, album, {cover: Object.assign({}, cover, {thumb: pe7Image(state, "thumb")})});
    return pe7Decor(pe7Cov0(copy), cover, state, "thumb");
  };
  lvimg = function (n) {
    var item = PV.lv && PV.lv.items[n], state = pe7StateFor(item), html = pe7View0(n);
    return state ? pe7Decor(html, item, state, "preview") : html;
  };
  lpprev = function (item) { var state = pe7StateFor(item); return state ? pe7Image(state, "preview") : pe7Prev0(item); };
  lvorig = function () {
    var item = PV.lv && PV.lv.items[PV.n], state = pe7StateFor(item);
    if (!item || item.kind !== "photo" || !lwantOrig()) return;
    if (state && state.status === "processing") { pe7Start(state); pe7Paint(state); return; }
    if (PE.ed[item.id]) return;
    if (item._c) { phxOrigDemo(item); return; }
    if (!state) return pe7Orig0.apply(this, arguments);
    var url = lporig(item), image = new Image();
    PV.oim = image;
    image.onload = function () {
      if (!PV.lv || PV.lv.items[PV.n] !== item || pe7StateFor(item) !== state) return;
      var preview = document.querySelector("#pvs .lvp");
      if (preview) { preview.src = url; preview.classList.add("ok"); preview.dataset.orig = "1"; }
    };
    image.src = url;
  };
  lporig = function (item) { var state = pe7StateFor(item); return state ? (state.status === "ready" ? state.remote.original : state.fallback || state.remote.original) : pe7Porig0(item); };
  lptb = function (n) { var result = pe7Tb0(n); pe7FilmstripVisible(); return result; };
  if (typeof phsCell === "function") {
    var pe7Search0 = phsCell;
    phsCell = function (item, i) { var state = pe7StateFor(item); return state ? pe7Decor(pe7Search0(Object.assign({}, item, {thumb: pe7Image(state, "thumb")}), i), item, state, "thumb") : pe7Search0(item, i); };
  }
  if (typeof memLanePaint === "function") {
    var pe7MemLane0 = memLanePaint;
    memLanePaint = function () {
      var original = MEM.list, shown = original.map(function (memory) {
        var copy = Object.assign({}, memory);
        copy.covers = (memory.covers || []).map(function (cover) { var state = pe7StateFor(cover); return state ? Object.assign({}, cover, {thumb: pe7Image(state, "thumb")}) : cover; });
        return copy;
      });
      MEM.list = shown;
      try { pe7MemLane0(); } finally { MEM.list = original; }
      original.forEach(function (memory) {
        var cover = (memory.covers || [])[0], node = Array.prototype.find.call(document.querySelectorAll("#memlane [data-memory]"), function (x) { return x.dataset.memory === String(memory.id); });
        if (!cover || !node) return;
        var state = pe7StateFor(cover);
        if (state) pe7Mark(node, cover.id, state, "thumb");
        else pe7PostBind(node, cover);
      });
      PE7.states.forEach(pe7Paint);
    };
  }
  if (typeof memDraw === "function") {
    var pe7MemDraw0 = memDraw;
    memDraw = function () {
      var viewer = MEM.viewer, old = viewer && viewer.items[viewer.index], state = pe7StateFor(old);
      var staleStage = $("memstage");
      if (staleStage) { staleStage.removeAttribute("data-pe7-id"); staleStage.removeAttribute("data-photo-processing"); }
      if (viewer && old && state) viewer.items[viewer.index] = Object.assign({}, old, {thumb: pe7Image(state, "thumb"), preview: pe7Image(state, "preview")});
      try { pe7MemDraw0(); } finally { if (viewer && old) viewer.items[viewer.index] = old; }
      if (state) { var stage = $("memstage"); if (stage) pe7Mark(stage, old.id, state, "preview"); pe7Paint(state); }
      else if (old) pe7PostBind($("memstage"), old);
    };
  }
  if (typeof PHX !== "undefined" && PHX.on) {
    PHX.on("change", function () { pe7Owner(); });
    PHX.on("binding", function () { pe7Owner(); });
  }
  document.addEventListener("visibilitychange", function () {
    var visible = pe7Visible();
    PE7.states.forEach(function (state) {
      if (!visible) {
        if (state.status === "processing") {
          state.paused = true;
          state.started = false;
          clearTimeout(state.timer);
          if (state.fetches) state.fetches.forEach(function (controller) { controller.abort(); });
          if (state.fetches) state.fetches.clear();
        }
      } else if (state.paused && state.status === "processing") {
        state.paused = false;
        pe7Start(state);
      }
    });
  });
}

/* b92 effects extension (PE1): adjustment controls, filters, straighten, and a
   pixel renderer shared by the editor preview, bake output, Live frames, and
   the viewer.  b92-photoedit-patch.py injects this file after b92-photoedit.js.

   Geometry contract:
     peFaceTransform(r,w,h) returns source -> target Canvas 2D matrix in
     source pixels, plus sourceWidth/sourceHeight and targetWidth/targetHeight.
   The renderer samples in the opposite direction; both paths use
   peFxTargetToSource so face overlays and pixels stay on the same geometry. */

var PE_FX_FILTERS = [
  ["none", "pe.fx.none"],
  ["vivid", "pe.fx.vivid"],
  ["warm", "pe.fx.warm"],
  ["cool", "pe.fx.cool"],
  ["mono", "pe.fx.mono"],
  ["silver", "pe.fx.silver"],
  ["dramatic", "pe.fx.dramatic"],
  ["fade", "pe.fx.fade"]
];
var PE_FX_FILTER_ID = {none:0, vivid:1, warm:2, cool:3, mono:4, silver:5, dramatic:6, fade:7};

function peFxFilterId(name) {
  return PE_FX_FILTER_ID[name] == null ? 0 : PE_FX_FILTER_ID[name];
}

function peFxFit(angle, W, H) {
  var a = Math.abs(angle || 0), c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  W = Math.max(1, Number(W) || 1); H = Math.max(1, Number(H) || 1);
  return Math.min(1, W / (W * c + H * s), H / (W * s + H * c));
}
function peFxSo(q, rot, flip) {
  var x = q[0], y = q[1], i;
  for (i = 0; i < (rot || 0) % 4; i++) { var t = x; x = 1 - y; y = t; }
  if (flip) x = 1 - x;
  return [x, y];
}
function peFxTargetToSource(r, w, h, x, y, W, H) {
  var c = r.crop || [0, 0, 1, 1];
  var q = [c[0] + (x / Math.max(1, W)) * c[2], c[1] + (y / Math.max(1, H)) * c[3]];
  var a = (Number(r.straighten) || 0) * Math.PI / 180;
  if (a) {
    var fullW = r.rot % 2 ? h : w, fullH = r.rot % 2 ? w : h;
    var fit = peFxFit(a, fullW, fullH), cs = Math.cos(a), sn = Math.sin(a);
    var dx = (q[0] - .5) * fullW, dy = (q[1] - .5) * fullH;
    q = [.5 + (cs * dx - sn * dy) * fit / fullW, .5 + (sn * dx + cs * dy) * fit / fullH];
  }
  var u = peFxSo(q, r.rot, r.flip);
  return [u[0] * w, u[1] * h];
}

/* source -> target affine map, derived by inverting the exact target -> source
   sampler above. Canvas 2D applies [a,b,c,d,e,f] as:
   x'=a*x+c*y+e; y'=b*x+d*y+f. */
function peFaceTransform(r, w, h) {
  w = Number(w) || 0; h = Number(h) || 0;
  var rr = r || {}, rot = (Number(rr.rot) || 0) % 4;
  var W0 = rot % 2 ? h : w, H0 = rot % 2 ? w : h;
  var c = rr.crop || [0, 0, 1, 1], W = Math.max(1, Math.round(W0 * (Number(c[2]) || 1))), H = Math.max(1, Math.round(H0 * (Number(c[3]) || 1)));
  var p0 = peFxTargetToSource(rr, w, h, 0, 0, W, H),
      p1 = peFxTargetToSource(rr, w, h, 1, 0, W, H),
      p2 = peFxTargetToSource(rr, w, h, 0, 1, W, H);
  var m00 = p1[0] - p0[0], m01 = p2[0] - p0[0],
      m10 = p1[1] - p0[1], m11 = p2[1] - p0[1], det = m00 * m11 - m01 * m10;
  if (!isFinite(det) || Math.abs(det) < 1e-8 || !W || !H || !w || !h) {
    return {ok:false, matrix:null, sourceWidth:w, sourceHeight:h, targetWidth:W, targetHeight:H,
      error:"non-invertible-geometry"};
  }
  var ia = m11 / det, ib = -m10 / det, ic = -m01 / det, id = m00 / det;
  return {ok:true, matrix:[ia, ib, ic, id, -ia * p0[0] - ic * p0[1], -ib * p0[0] - id * p0[1]],
    sourceWidth:w, sourceHeight:h, targetWidth:W, targetHeight:H};
}
window.peFaceTransform = peFaceTransform;

/* Shared shader. It deliberately keeps b92's original uniform names so the
   existing retouch and adjustment controls still enter at the same point. */
var PE_FX_SHADER = [
  "precision mediump float;",
  "varying vec2 v; uniform sampler2D T; uniform vec2 px; uniform vec4 cr;",
  "uniform int rot; uniform int filt; uniform float fl,ex,hi,sh,co,sa,wa,sm,br;",
  "uniform float vivid,lum,blk,vibr,tint,sharp,vign,st,asp;",
  "vec2 so(vec2 o){vec2 u=o;for(int i=0;i<3;i++){if(i<rot)u=vec2(1.0-u.y,u.x);}if(fl>0.5)u.x=1.0-u.x;return u;}",
  "float skin(vec3 c){",
  "float cb=-.1687*c.r-.3313*c.g+.5*c.b+.5,crr=.5*c.r-.4187*c.g-.0813*c.b+.5;",
  "float y=dot(c,vec3(.299,.587,.114));",
  "return smoothstep(.27,.31,cb)*(1.-smoothstep(.49,.53,cb))*",
  "smoothstep(.51,.545,crr)*(1.-smoothstep(.67,.71,crr))*smoothstep(.12,.2,y);}",
  "void main(){",
  "vec2 q=cr.xy+v*cr.zw;float cs=cos(st),sn=sin(st),aa=max(asp,.0001);",
  "float fit=min(1.,min(1./(abs(cs)+abs(sn)/aa),1./(abs(sn)*aa+abs(cs))));",
  "vec2 d=(q-.5)*vec2(asp,1.);",
  "q=.5+vec2(cs*d.x-sn*d.y,sn*d.x+cs*d.y)*fit/vec2(asp,1.);",
  "vec2 u=so(q);",
  "vec3 c=texture2D(T,u).rgb;",
  "if(sm>0.||br>0.){float m=skin(c);",
  "if(sm>0.&&m>0.){vec3 a=c;float ws=1.,rr=2.+9.*sm;",
  "for(int i=0;i<12;i++){float t=float(i)*.5236;vec2 dd=vec2(cos(t),sin(t))*px*rr;",
  "vec3 s1=texture2D(T,u+dd).rgb,s2=texture2D(T,u+dd*.45).rgb;",
  "float w1=exp(-dot(s1-c,s1-c)*22.),w2=exp(-dot(s2-c,s2-c)*22.);",
  "a+=s1*w1+s2*w2;ws+=w1+w2;}c=mix(c,a/ws,m*min(1.,sm*1.15));}",
  "if(br>0.)c=mix(c,c+(1.-c)*.32+vec3(.02,0.,-.01),m*br);}",
  "if(sharp>.001){vec3 b=(texture2D(T,u+vec2(px.x,0.)).rgb+",
  "texture2D(T,u-vec2(px.x,0.)).rgb+texture2D(T,u+vec2(0.,px.y)).rgb+",
  "texture2D(T,u-vec2(0.,px.y)).rgb)*.25;c+=(c-b)*sharp*.9;}",
  "vec3 li=pow(max(c,vec3(0.)),vec3(2.2))*pow(2.,ex*1.6);c=pow(li,vec3(1./2.2));",
  "float l=dot(c,vec3(.2126,.7152,.0722)),ws2=1.-smoothstep(0.,.6,l),wh=smoothstep(.4,1.,l);",
  "c+=vec3(sh*.28*ws2+hi*.3*wh);c=(c-.5)*(1.+co*.7)+.5;",
  "float l2=dot(c,vec3(.2126,.7152,.0722));c=mix(vec3(l2),c,1.+sa*(sa>0.?.9:1.));",
  "c+=vec3(wa*.07,wa*.012,-wa*.09);c+=vec3(lum*.32);",
  "float bp=blk*.16;c=(c-vec3(bp))/max(.01,1.-bp);",
  "float vsh=1.-smoothstep(0.,.55,l2),vhi=smoothstep(.45,1.,l2),vm=max(vsh,vhi);",
  "c=(c-.5)*(1.+vivid*.22*vm)+.5;c+=(c-vec3(l2))*vivid*.12;",
  "float mx=max(c.r,max(c.g,c.b)),mn=min(c.r,min(c.g,c.b)),sat0=(mx-mn)/(mx+.001);",
  "c=mix(vec3(dot(c,vec3(.2126,.7152,.0722))),c,1.+vibr*(1.-sat0)*.95);",
  "c+=vec3(tint*.06,-tint*.06,tint*.06);",
  "if(filt==1){float ll=dot(c,vec3(.2126,.7152,.0722));c=mix(vec3(ll),c,1.28);c=(c-.5)*1.08+.5;}",
  "else if(filt==2)c+=vec3(.055,.018,-.025);else if(filt==3)c+=vec3(-.02,.01,.055);",
  "else if(filt==4){float ll=dot(c,vec3(.2126,.7152,.0722));c=vec3(ll);}",
  "else if(filt==5){float ll=dot(c,vec3(.2126,.7152,.0722));c=mix(vec3(ll),c,.12);c=(c-.5)*1.16+.5;}",
  "else if(filt==6){c=(c-.5)*1.32+.5;c=mix(vec3(dot(c,vec3(.2126,.7152,.0722))),c,1.08);}",
  "else if(filt==7)c=mix(c,vec3(.5),.12)+vec3(.035);",
  "float vd=smoothstep(.42,1.,distance(v,vec2(.5))*1.414);",
  "c*=1.-vign*.6*vd;gl_FragColor=vec4(clamp(c,0.,1.),1.);}"
].join("\n");

function peFxGlError(gl) {
  var e = gl.getError();
  return e === gl.NO_ERROR ? 0 : e;
}
function peFxShader(gl, type, source) {
  var s = gl.createShader(type);
  gl.shaderSource(s, source); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    var msg = gl.getShaderInfoLog(s) || "shader-compile";
    gl.deleteShader(s); throw new Error(msg);
  }
  return s;
}
function peFxProgram(gl) {
  var p = gl.createProgram();
  gl.attachShader(p, peFxShader(gl, gl.VERTEX_SHADER,
    "attribute vec2 p;varying vec2 v;void main(){v=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0.,1.);}"));
  gl.attachShader(p, peFxShader(gl, gl.FRAGMENT_SHADER, PE_FX_SHADER));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "program-link");
  return p;
}

/* CPU path: no CSS filter approximation. It runs the same adjustment order,
   sharpness convolution, filter presets, vignette, and geometry so a device
   without WebGL still gets an honest, functional editor. */
function peFx2D(cv) {
  var out = cv, g = out.getContext("2d"), s = null, tmp = document.createElement("canvas");
  return {gl:false, cv:out, w:1, h:1, source:null, lastError:null,
    dispose:function(){s=null;this.source=null;tmp.width=1;tmp.height=1;},
    src:function(img){s=img;this.source=img;this.w=img&&img.width||1;this.h=img&&img.height||1;return !!img;},
    draw:function(u,W,H){
      if (!s) return false;
      try {
        W = Math.max(1, Math.round(W));
        H = Math.max(1, Math.round(H));
        tmp.width = W; tmp.height = H;
        var q = tmp.getContext("2d");
        q.clearRect(0, 0, W, H);
        q.imageSmoothingEnabled = true;
        q.imageSmoothingQuality = "high";
        var geometry = {
          rot:u.rot || 0,
          flip:!!u.fl,
          crop:u.cr || [0, 0, 1, 1],
          straighten:(Number(u.st) || 0) * 180 / Math.PI
        };
        var map = peFaceTransform(geometry, this.w, this.h);
        if (!map.ok) return false;
        var sx = W / Math.max(1, map.targetWidth);
        var sy = H / Math.max(1, map.targetHeight);
        q.save();
        q.setTransform(map.matrix[0] * sx, map.matrix[1] * sy,
          map.matrix[2] * sx, map.matrix[3] * sy,
          map.matrix[4] * sx, map.matrix[5] * sy);
        q.drawImage(s, 0, 0, this.w, this.h);
        q.restore();
        var im = q.getImageData(0, 0, W, H);
        var d = im.data;
        var before = new Uint8ClampedArray(d);
        var x, y, i, rr, gg, bb, l, m, mx, mn, sat0, fac, dx, dy, vd;
        for(y=0;y<H;y++) for(x=0;x<W;x++){
          i=(y*W+x)*4; rr=before[i]/255; gg=before[i+1]/255; bb=before[i+2]/255;
          var cb=-.1687*rr-.3313*gg+.5*bb+.5, cr=.5*rr-.4187*gg-.0813*bb+.5, sy=.299*rr+.587*gg+.114*bb;
          m=peFxSmooth(.27,.31,cb)*(1-peFxSmooth(.49,.53,cb))*peFxSmooth(.51,.545,cr)*(1-peFxSmooth(.67,.71,cr))*peFxSmooth(.12,.2,sy);
          if ((u.sm||0)>0 && m>0) {
            var rad=2+9*u.sm, ar=rr, ag=gg, ab=bb, wt=1, n, xx, yy, jj, w1;
            for(n=0;n<12;n++){
              var an=n*.5236;
              for(var pass=0;pass<2;pass++){
                var sampleRadius=pass?rad*.45:rad;
                xx=peFxClampInt(x+Math.round(Math.cos(an)*sampleRadius),0,W-1);
                yy=peFxClampInt(y+Math.round(Math.sin(an)*sampleRadius),0,H-1);
                jj=(yy*W+xx)*4;
                w1=Math.exp(-((before[jj]/255-rr)*(before[jj]/255-rr)+
                  (before[jj+1]/255-gg)*(before[jj+1]/255-gg)+
                  (before[jj+2]/255-bb)*(before[jj+2]/255-bb))*22);
                ar+=before[jj]/255*w1;
                ag+=before[jj+1]/255*w1;
                ab+=before[jj+2]/255*w1;
                wt+=w1;
              }
            }
            rr=rr+(ar/wt-rr)*m*Math.min(1,u.sm*1.15);gg=gg+(ag/wt-gg)*m*Math.min(1,u.sm*1.15);bb=bb+(ab/wt-bb)*m*Math.min(1,u.sm*1.15);
          }
          if ((u.sharp || 0) > 0) {
            var bx0 = peFxClampInt(x + 1, 0, W - 1);
            var ax0 = peFxClampInt(x - 1, 0, W - 1);
            var uy0 = peFxClampInt(y + 1, 0, H - 1);
            var dy0 = peFxClampInt(y - 1, 0, H - 1);
            var n0 = (uy0 * W + x) * 4, n1 = (dy0 * W + x) * 4;
            var n2 = (y * W + bx0) * 4, n3 = (y * W + ax0) * 4;
            rr += (rr - (before[n0] + before[n1] + before[n2] + before[n3]) / 1020) * u.sharp * .9;
            gg += (gg - (before[n0 + 1] + before[n1 + 1] + before[n2 + 1] + before[n3 + 1]) / 1020) * u.sharp * .9;
            bb += (bb - (before[n0 + 2] + before[n1 + 2] + before[n2 + 2] + before[n3 + 2]) / 1020) * u.sharp * .9;
          }
          if ((u.br || 0) > 0 && m > 0) {
            rr += (1 - rr) * .32 * m * u.br + .02 * m * u.br;
            gg += (1 - gg) * .32 * m * u.br;
            bb += (1 - bb) * .32 * m * u.br - .01 * m * u.br;
          }
          var gain=Math.pow(2,u.ex*1.6);
          rr=Math.pow(Math.max(0,rr),2.2)*gain;
          gg=Math.pow(Math.max(0,gg),2.2)*gain;
          bb=Math.pow(Math.max(0,bb),2.2)*gain;
          rr=Math.pow(rr,1/2.2); gg=Math.pow(gg,1/2.2); bb=Math.pow(bb,1/2.2);
          l=.2126*rr+.7152*gg+.0722*bb;
          var ws=1-peFxSmooth(0,.6,l), wh=peFxSmooth(.4,1,l);
          rr+=u.sh*.28*ws+u.hi*.3*wh;
          gg+=u.sh*.28*ws+u.hi*.3*wh;
          bb+=u.sh*.28*ws+u.hi*.3*wh;
          rr=(rr-.5)*(1+u.co*.7)+.5;
          gg=(gg-.5)*(1+u.co*.7)+.5;
          bb=(bb-.5)*(1+u.co*.7)+.5;
          l=.2126*rr+.7152*gg+.0722*bb;
          fac=1+u.sa*(u.sa>0?.9:1);
          rr=l+(rr-l)*fac; gg=l+(gg-l)*fac; bb=l+(bb-l)*fac;
          rr+=u.wa*.07; gg+=u.wa*.012; bb-=u.wa*.09;
          rr+=u.lum*.32; gg+=u.lum*.32; bb+=u.lum*.32;
          var bp=u.blk*.16, bpd=Math.max(.01,1-bp);
          rr=(rr-bp)/bpd; gg=(gg-bp)/bpd; bb=(bb-bp)/bpd;
          var vsh=1-peFxSmooth(0,.55,l), vhi=peFxSmooth(.45,1,l), vm=Math.max(vsh,vhi);
          rr=(rr-.5)*(1+u.vivid*.22*vm)+.5;
          gg=(gg-.5)*(1+u.vivid*.22*vm)+.5;
          bb=(bb-.5)*(1+u.vivid*.22*vm)+.5;
          rr+=(rr-l)*u.vivid*.12; gg+=(gg-l)*u.vivid*.12; bb+=(bb-l)*u.vivid*.12;
          mx=Math.max(rr,Math.max(gg,bb)); mn=Math.min(rr,Math.min(gg,bb));
          sat0=(mx-mn)/(mx+.001); l=.2126*rr+.7152*gg+.0722*bb;
          fac=1+u.vibr*(1-sat0)*.95;
          rr=l+(rr-l)*fac; gg=l+(gg-l)*fac; bb=l+(bb-l)*fac;
          rr+=u.tint*.06; gg-=u.tint*.06; bb+=u.tint*.06;
          if(u.filt===1){
            l=.2126*rr+.7152*gg+.0722*bb;
            rr=l+(rr-l)*1.28; gg=l+(gg-l)*1.28; bb=l+(bb-l)*1.28;
            rr=(rr-.5)*1.08+.5; gg=(gg-.5)*1.08+.5; bb=(bb-.5)*1.08+.5;
          } else if(u.filt===2){
            rr+=.055; gg+=.018; bb-=.025;
          } else if(u.filt===3){
            rr-=.02; gg+=.01; bb+=.055;
          } else if(u.filt===4){
            l=.2126*rr+.7152*gg+.0722*bb; rr=gg=bb=l;
          } else if(u.filt===5){
            l=.2126*rr+.7152*gg+.0722*bb;
            rr=l+(rr-l)*.12; gg=l+(gg-l)*.12; bb=l+(bb-l)*.12;
            rr=(rr-.5)*1.16+.5; gg=(gg-.5)*1.16+.5; bb=(bb-.5)*1.16+.5;
          } else if(u.filt===6){
            rr=(rr-.5)*1.32+.5; gg=(gg-.5)*1.32+.5; bb=(bb-.5)*1.32+.5;
            l=.2126*rr+.7152*gg+.0722*bb;
            rr=l+(rr-l)*1.08; gg=l+(gg-l)*1.08; bb=l+(bb-l)*1.08;
          } else if(u.filt===7){
            rr=(rr-.5)*.88+.5+.035; gg=(gg-.5)*.88+.5+.035; bb=(bb-.5)*.88+.5+.035;
          }
          dx=x/Math.max(1,W-1)-.5; dy=y/Math.max(1,H-1)-.5;
          vd=peFxSmooth(.42,1,Math.sqrt(dx*dx+dy*dy)*1.414);
          rr*=1-u.vign*.6*vd; gg*=1-u.vign*.6*vd; bb*=1-u.vign*.6*vd;
          d[i]=peFxByte(rr); d[i+1]=peFxByte(gg); d[i+2]=peFxByte(bb); d[i+3]=255;
        }
        out.width=W; out.height=H;
        g=out.getContext("2d"); g.putImageData(im,0,0);
        this.w=this.w||s.width; this.h=this.h||s.height;
        return true;
      } catch (err) { this.lastError=String(err&&err.message||err); return false; }
    }};
}
function peFxSmooth(a,b,v){return v<=a?0:v>=b?1:(v-a)/(b-a)*(v-a)/(b-a)*(3-2*(v-a)/(b-a));}
function peFxClampInt(v,a,b){return v<a?a:v>b?b:v;}
function peFxByte(v){return Math.round(Math.max(0,Math.min(1,v))*255);}

/* GPU rendering is done on a hidden WebGL canvas and copied to the visible
   2D canvas. This makes context loss and MAX_TEXTURE_SIZE failures recoverable
   without attempting to acquire two context types on one canvas. */
function peGL(cv) {
  var cpu = peFx2D(cv);
  var gpu = document.createElement("canvas"), gl = null;
  var opts = {preserveDrawingBuffer:true, premultipliedAlpha:false, antialias:false};
  try {
    gl = gpu.getContext("webgl", opts) || gpu.getContext("experimental-webgl", opts);
  } catch (err) { return cpu; }
  if (!gl) return cpu;
  var maxTex, maxOut, pg;
  try {
    maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0;
    maxOut = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 0;
    pg = peFxProgram(gl);
  } catch (err2) { return cpu; }
  gl.useProgram(pg);
  var vb = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
  var lp = gl.getAttribLocation(pg, "p");
  gl.enableVertexAttribArray(lp);
  gl.vertexAttribPointer(lp, 2, gl.FLOAT, false, 0, 0);
  var tx = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tx);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  var names = ["T","px","cr","rot","fl","filt","ex","hi","sh","co","sa","wa","sm","br",
    "vivid","lum","blk","vibr","tint","sharp","vign","st","asp"];
  var U = {};
  names.forEach(function (k) { U[k] = gl.getUniformLocation(pg, k); });
  var out2d = cv.getContext("2d");
  var obj = {gl:true, cv:cv, w:1, h:1, source:null, maxTextureSize:maxTex,
    maxRenderSize:maxOut, lastError:null, gpuCanvas:gpu};
  function fail(message) {
    obj.lastError = message || "webgl-render-failed";
    obj.gl = false;
    obj.gpuFailed = true;
    if (typeof toast === "function" && !obj.warned) {
      obj.warned = true;
      try { toast(t("pe.noGL")); } catch (_) {}
    }
  }
  obj.dispose = function () {
    try { if (tx) gl.deleteTexture(tx); } catch (_) {}
    try { if (vb) gl.deleteBuffer(vb); } catch (_) {}
    try { if (pg) gl.deleteProgram(pg); } catch (_) {}
    obj.source = null; obj.disposed = true;
    try { gpu.width = 1; gpu.height = 1; } catch (_) {}
  };
  obj.src = function (img) {
    if (obj.disposed) return false;
    obj.source = img;
    cpu.src(img);
    obj.w = img && img.width || 1;
    obj.h = img && img.height || 1;
    if (obj.gpuFailed) return false;
    if (!img || !img.width || !img.height) {
      fail("invalid-source"); return false;
    }
    if (maxTex && (img.width > maxTex || img.height > maxTex)) {
      fail("source-too-large:" + img.width + "x" + img.height + ">" + maxTex);
      return false;
    }
    try {
      while (peFxGlError(gl)) {}
      gl.bindTexture(gl.TEXTURE_2D, tx);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
      var e = peFxGlError(gl);
      if (e) throw new Error("texture-error:" + e);
      return true;
    } catch (err) {
      fail(String(err && err.message || err)); return false;
    }
  };
  obj.draw = function (u, W, H) {
    if (obj.disposed || !obj.source) return false;
    if (obj.gpuFailed || !gl || gl.isContextLost && gl.isContextLost()) {
      return cpu.draw(u, W, H);
    }
    if (maxOut && (W > maxOut || H > maxOut)) {
      fail("output-too-large:" + W + "x" + H + ">" + maxOut);
      return cpu.draw(u, W, H);
    }
    try {
      cv.width = W; cv.height = H; gpu.width = W; gpu.height = H;
      gl.viewport(0, 0, W, H);
      gl.useProgram(pg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tx);
      gl.uniform1i(U.T, 0);
      gl.uniform2f(U.px, 1 / obj.w, 1 / obj.h);
      gl.uniform4f(U.cr, u.cr[0], u.cr[1], u.cr[2], u.cr[3]);
      gl.uniform1i(U.rot, u.rot || 0);
      gl.uniform1f(U.fl, u.fl ? 1 : 0);
      gl.uniform1i(U.filt, u.filt || 0);
      var fullW = u.rot % 2 ? obj.h : obj.w;
      var fullH = u.rot % 2 ? obj.w : obj.h;
      gl.uniform1f(U.asp, fullW / Math.max(1, fullH));
      ["ex","hi","sh","co","sa","wa","sm","br","vivid","lum","blk","vibr",
        "tint","sharp","vign","st"].forEach(function (k) {
        gl.uniform1f(U[k], Number(u[k]) || 0);
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      var e = peFxGlError(gl);
      if (e) throw new Error("draw-error:" + e);
      out2d.clearRect(0, 0, W, H);
      out2d.drawImage(gpu, 0, 0, W, H);
      return true;
    } catch (err) {
      fail(String(err && err.message || err));
      return cpu.draw(u, W, H);
    }
  };
  return obj;
}
function peFxStyle(){
  if($("pefx-style"))return;
  var s=document.createElement("style");s.id="pefx-style";
  s.textContent=[
    '#pe .pe-fx-filters{display:flex;gap:8px;padding-block:7px 4px}',
    '#pe .pe-fx-filters[data-c=ScrollView]{scrollbar-width:thin}',
    '#pe .pe-fx-filter{flex:none;display:flex;flex-direction:column;align-items:center;gap:4px;min-width:70px;padding:4px;border-radius:12px;font-size:12px!important;color:rgba(255,255,255,.84)}',
    '#pe .pe-fx-filter[aria-pressed="true"]{background:rgba(255,255,255,.14);color:var(--pey)!important}',
    '#pe .pe-fx-swatch{display:block;width:56px;height:44px;border-radius:9px;background:linear-gradient(135deg,#f5d6a0,#6b88c4 52%,#203040);box-shadow:inset 0 0 0 1px rgba(255,255,255,.2)}',
    '#pe .pe-fx-swatch[data-fx="vivid"]{filter:saturate(1.65) contrast(1.12)}',
    '#pe .pe-fx-swatch[data-fx="warm"]{filter:sepia(.5) saturate(1.25)}',
    '#pe .pe-fx-swatch[data-fx="cool"]{filter:hue-rotate(18deg) saturate(.9)}',
    '#pe .pe-fx-swatch[data-fx="mono"]{filter:grayscale(1)}',
    '#pe .pe-fx-swatch[data-fx="silver"]{filter:grayscale(1) contrast(1.2)}',
    '#pe .pe-fx-swatch[data-fx="dramatic"]{filter:contrast(1.5) saturate(1.12)}',
    '#pe .pe-fx-swatch[data-fx="fade"]{filter:contrast(.78) brightness(1.12)}',
    '#pe .pe-fx-straight{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;align-items:center;padding:5px 2px 1px}',
    '#pe .pe-fx-straight>span{grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;font-size:13px;color:rgba(255,255,255,.86)}',
    '#pe .pe-fx-straight output{color:var(--pey);font-variant-numeric:tabular-nums}',
    '#pe .pe-fx-straight input{display:block;width:100%;accent-color:var(--pey);margin:0}',
    '#pe .pe-fx-straight button{min-height:32px;padding:3px 14px;border-radius:999px;font-size:12px!important;background:rgba(255,255,255,.1)}',
    '#pe[data-wide="1"] .pe-fx-filters{flex-wrap:wrap;overflow:visible}',
    '#pe[data-wide="1"] .pe-fx-filter{min-width:82px}'
  ].join("");
  document.head.appendChild(s);
}
function peFxFilterPanel(keep){
  var p=$("pepanel"),r=PE.r;
  if(!p)return;
  peFxStyle();
  if(keep&&p.querySelector(".pe-fx-filters")){peFxFilterPaint();return;}
  p.innerHTML='<p class="pe-hint">'+t("pe.fx.filter")+'</p><div class="pe-fx-filters"'+peSV()+' role="group" aria-label="'+t("pe.fx.filter")+'">'+PE_FX_FILTERS.map(function(x){
    return'<button type="button" class="pe-fx-filter" data-pe-filter="'+x[0]+'" aria-pressed="'+(r.filter===x[0])+'"><i class="pe-fx-swatch" data-fx="'+x[0]+'"></i><span>'+t(x[1])+'</span></button>';
  }).join("")+'</div>';
  peFxFilterPaint();peFxFilterThumbs();
}
function peFxFilterThumbs(){
  var p=$("pepanel"),e=PE.e,src=e&&e.video?PE.fc:(e&&PE.src[e.key]);
  if(!p||!src)return;
  try{
    var c=document.createElement("canvas"),g=c.getContext("2d"),w=src.width||16,h=src.height||9;
    var scale=Math.max(72/w,48/h),dw=Math.max(1,Math.round(w*scale)),dh=Math.max(1,Math.round(h*scale));
    c.width=dw;c.height=dh;g.drawImage(src,0,0,dw,dh);
    var u=c.toDataURL("image/jpeg",.78);
    p.querySelectorAll(".pe-fx-swatch").forEach(function(x){
      x.style.backgroundImage='url("'+u+'")';
      x.style.backgroundSize="cover";x.style.backgroundPosition="center";
    });
  }catch(_){}
}
function peFxFilterPaint(){
  var p=$("pepanel"),r=PE.r;
  if(!p)return;
  PE_FX_FILTERS.forEach(function(x){
    var b=p.querySelector('[data-pe-filter="'+x[0]+'"]');
    if(b)b.setAttribute("aria-pressed",r.filter===x[0]);
  });
  peFxFilterThumbs();
}
function peFxStraightenPanel(){
  var p=$("pepanel"),r=PE.r,x;
  if(!p)return;
  peFxStyle();x=p.querySelector(".pe-fx-straight");
  if(!x){
    x=document.createElement("div");x.className="pe-fx-straight";
    x.innerHTML='<span><span>'+t("pe.fx.straighten")+'</span><output></output></span>'+
      '<input data-pe-fx="straighten" type="range" min="-45" max="45" step="0.1" aria-label="'+
      t("pe.fx.straightenHint")+'"><button type="button" data-pe="straighten-reset">'+
      t("pe.fx.reset")+'</button>';
    p.appendChild(x);
  }
  var inx=x.querySelector("input"),o=x.querySelector("output");
  var supported=!(PE.e&&PE.e.remote&&typeof peServerSupported==="function")||peServerSupported(PE.e,"straighten");
  x.hidden=!supported;inx.disabled=!supported;
  inx.value=Number(r.straighten)||0;o.textContent=peFxAngle(r.straighten);
}
function peFxAngle(v){v=Math.round((Number(v)||0)*10)/10;return(v>0?"+":"")+v.toFixed(1)+"°";}
function peFxSetStraight(v,fin){var r=PE.r;v=Math.max(-45,Math.min(45,Number(v)||0));if(Math.abs(v)<.05)v=0;r.straighten=v;peFxStraightenPanel();peDraw();if(fin)peHist();}
if(PE.on){
  document.addEventListener("click",function(ev){
    var b=ev.target.closest&&ev.target.closest("[data-pe-filter],[data-pe=straighten-reset]");
    if(!b||!PE.el||!PE.el.contains(b))return;
    ev.preventDefault();ev.stopPropagation();
    if(b.dataset.peFilter){
      var r=PE.r;r.filter=b.dataset.peFilter;delete r.off.filter;
      peHist();peFxFilterPaint();peDraw();
    }else{peFxSetStraight(0,true);b.focus();}
  },true);
  document.addEventListener("input",function(ev){
    var x=ev.target.closest&&ev.target.closest('[data-pe-fx="straighten"]');
    if(!x||!PE.el||!PE.el.contains(x))return;peFxSetStraight(x.value,false);
  },true);
  document.addEventListener("change",function(ev){
    var x=ev.target.closest&&ev.target.closest('[data-pe-fx="straighten"]');
    if(!x||!PE.el||!PE.el.contains(x))return;peFxSetStraight(x.value,true);
  },true);
}

/* Media bridge for the live editor.
   The existing b92 renderer remains the preview.  This block only adds source
   negotiation and a typed recipe for media that must be rendered from the
   original by the photo service. */
function peMediaMime(e) {
  var ctx = e && e.context || {};
  return String(e && (e.sourceMime || e.mime) || ctx.sourceMime || ctx.mime || e && e.it && e.it.mime || "").toLowerCase();
}

function peMediaDims(e) {
  var ctx = e && e.context || {}, src = ctx.source || e && e.source || {}, it = e && e.it || {};
  var known = Number(src.width || e && e.sourceWidth || 0) > 0 && Number(src.height || e && e.sourceHeight || 0) > 0;
  var w = Number(src.width || e && e.sourceWidth || it.w || 0), h = Number(src.height || e && e.sourceHeight || it.h || 0);
  if ((!w || !h) && e && e.video && PE.vid) {
    w = Number(PE.vid.videoWidth || 0); h = Number(PE.vid.videoHeight || 0); known = w > 0 && h > 0;
  }
  if ((!w || !h) && e && PE.fc) { w = PE.fc.width; h = PE.fc.height; }
  return {width: Math.max(1, w || 1), height: Math.max(1, h || 1), known: known};
}

function peMediaURL(value) {
  if (typeof value === "string" && value) return value;
  if (!value || typeof value !== "object") return null;
  var keys = ["url", "href", "src", "direct", "auto", "original", "remux", "transcode"];
  for (var i = 0; i < keys.length; i++) {
    var picked = peMediaURL(value[keys[i]]);
    if (picked) return picked;
  }
  return null;
}

function peMediaDetailURL(detail) {
  var picked = peMediaURL(detail && detail.live && detail.live.video);
  if (picked) return picked;
  picked = peMediaURL(detail && detail.video && detail.video.playback);
  return picked || peMediaURL(detail && detail.video);
}

function peStrictHdr(value) {
  return value === true;
}

function peMediaEndpoint(e, query, part) {
  var q = new URLSearchParams(query || {});
  if (part) q.set("role", part === "video" ? "motion" : part);
  return pePhotoPath(e) + "/baseline?" + q.toString();
}

function peMediaKind(e, ctx, detail) {
  if (e && e.video || ctx && ctx.kind === "video" || ctx && ctx.mediaKind === "video") return "video";
  if (e && e.live || ctx && (ctx.kind === "live" || ctx.mediaKind === "live-photo") || ctx && ctx.live && ctx.live.available || detail && detail.live) return "live-photo";
  return "image";
}

function pePortraitAvailable(e) {
  var ctx = e && e.context || {}, caps = ctx.capabilities || ctx.features || {};
  return ctx.portraitRetouch !== false && caps.portraitRetouch !== false;
}

function peStillRendererAvailable(e) {
  var ctx = e && e.context || {}, caps = ctx.capabilities || ctx.features || {};
  return ctx.renderer === "still" || ctx.hdrRenderer === true || caps.hdrRenderer === true || caps.jpegHdr === true || ctx.sourceProfile === "ultra-hdr";
}

function peHdrRendererAvailable(e) {
  var ctx = e && e.context || {}, caps = ctx.capabilities || ctx.features || {};
  return ctx.hdrRenderer === true || caps.hdrRenderer === true || caps.jpegHdr === true || ctx.sourceProfile === "ultra-hdr";
}

function peServerRender(e, r) {
  var mime = peMediaMime(e), ctx = e && e.context || {};
  var sourceNeedsServer = !!(e && (e.serverRender === true || e.video || e.live || ctx.kind === "portrait" || e.hdr === true || peStrictHdr(ctx.hdr) || peStrictHdr(ctx.hasGainMap) || ctx.sourceProfile === "ultra-hdr" || ctx.hdrRenderer === true) || /\bhei[cf]\b|heic|heif|avif/i.test(mime));
  var beautyRequested = !!(r && e && e.face === true && pePortraitAvailable(e) && (Number(r.smooth) > 0 || Number(r.bright) > 0));
  return sourceNeedsServer || beautyRequested;
}

var PE_SERVER_SECONDARY = {vivid:1, brightness:1, black:1, vibrance:1, tint:1, sharp:1, vignette:1, straighten:1, filter:1};
function peServerSupported(e, key) {
  if (!e || !e.remote || !peServerRender(e, PE.r)) return true;
  var ctx = e.context || {}, caps = ctx.capabilities || ctx.features || {}, list = caps.adjustments;
  if (Array.isArray(list)) return list.includes(key);
  if (list && typeof list === "object" && Object.prototype.hasOwnProperty.call(list, key)) return list[key] !== false;
  if (e.video || e.mediaKind === "video") return !["smooth", "bright"].includes(key) && !PE_SERVER_SECONDARY[key];
  if (e.live || e.mediaKind === "live-photo") return peServerBeautySupported(e) || !["smooth", "bright"].includes(key) ? !PE_SERVER_SECONDARY[key] : false;
  if ((e.hdr === true || peHdrRendererAvailable(e)) && ctx.portraitRetouch !== true) return !["hi", "sh", "smooth", "bright"].includes(key) && !PE_SERVER_SECONDARY[key];
  return !PE_SERVER_SECONDARY[key];
}
function peServerBeautySupported(e) {
  if (!e || !e.remote || e.face !== true || e.portraitAvailable === false) return false;
  if (e.video || e.mediaKind === "video") return false;
  if (e.live || e.mediaKind === "live-photo") {
    var ctx = e.context || {}, caps = ctx.capabilities || ctx.features || {};
    return ctx.livePortrait === true || caps.livePortrait === true;
  }
  return peServerSupported(e, "smooth") || peServerSupported(e, "bright");
}

function peServerRecipeIssue(e, r) {
  if (!e || !e.remote || !peServerRender(e, r)) return null;
  var secondary = Object.keys(PE_SERVER_SECONDARY);
  for (var i = 0; i < secondary.length; i++) {
    var key = secondary[i];
    if (!peServerSupported(e, key) && !r.off[key] && (key === "filter" ? r.filter !== "none" : Number(r[key]) !== 0)) return key;
  }
  if (!peServerBeautySupported(e) && ((!r.off.smooth && Number(r.smooth) !== 0) || (!r.off.bright && Number(r.bright) !== 0))) return "portrait_retouch";
  return null;
}
function peServerParameters(e, r) {
  var out = peCopy(r);
  if (!peServerRender(e, r)) return out;
  var u = typeof peU === "function" ? peU(r, e.key, false) : null;
  if (u) {
    out.auto = 0;
    [["exp", "ex"], ["hi", "hi"], ["sh", "sh"], ["con", "co"], ["sat", "sa"], ["warm", "wa"]].forEach(function (pair) {
      if (peServerSupported(e, pair[0])) out[pair[0]] = Math.round(u[pair[1]] * 1000) / 10;
    });
  }
  Object.keys(PE_SERVER_SECONDARY).forEach(function (key) {
    if (!peServerSupported(e, key)) { out[key] = key === "filter" ? "none" : 0; out.off[key] = true; }
  });
  ["smooth", "bright"].forEach(function (key) {
    if (!peServerBeautySupported(e) || !peServerSupported(e, key)) { out[key] = 0; out.off[key] = true; }
  });
  return out;
}

function peMediaRecipe(e, r) {
  var d = peMediaDims(e), server = peServerRender(e, r);
  var face = d.known && typeof peFaceTransform === "function" ? peFaceTransform({
    crop: r.crop, rot: r.rot, flip: r.flip, straighten: r.straighten
  }, d.width, d.height) : null;
  /* The service validates a bounded plain object, using the same field names as
     peR0. It derives mediaKind/source details from the pinned context. */
  return {renderVersion: server ? "nweb-media-v2" : "web-sdr-1", parameters: peServerParameters(e, r),
    ...(face && face.ok ? {faceTransform: face} : {})};
}

function peMediaPreviewURL(e) {
  var ctx = e && e.context || {};
  var detail = e && e.detail || {}, item = e && e.it || {};
  return ctx.previewUrl || ctx.preview || detail.preview || detail.thumb || item.preview || item.thumb || null;
}

/* The baseline endpoint is pinned by revision/tag, so video and Live motion
   never follow a stale playback URL.  Keep the URL in the media element so
   the browser can use Range requests instead of buffering the whole movie. */
var pePrepareLiveBase = pePrepareLive;
pePrepareLive = async function (e) {
  if (!e || !phxImm()) return pePrepareLiveBase(e);
  var detail = await lpdet(e.key);
  e.detail = detail || {};
  e.face = !!(detail && detail.people && detail.people.length);
  e.hdr = !!(detail && (peStrictHdr(detail.hdr) || peStrictHdr(detail.isHdr) || peStrictHdr(detail.hasGainMap)));
  e.sourceMime = detail && (detail.mime || detail.originalMimeType || detail.sourceMime) || e.sourceMime;
  e.mediaKind = peMediaKind(e, {}, detail);
  e.reconnect = false;
  e.previewNotice = null;
  try {
    var ctx = e.context = await areq("GET", pePhotoPath(e));
    e.hdr = !!(e.hdr || peStrictHdr(ctx.hdr) || peStrictHdr(ctx.hasGainMap));
    e.portraitAvailable = pePortraitAvailable(e);
    e.portraitPreview = !!(ctx.portraitPreview === true || ctx.capabilities && ctx.capabilities.portraitPreview === true);
    e.sourceMime = ctx.sourceMime || ctx.mime || e.sourceMime;
    e.mediaKind = peMediaKind(e, ctx, detail);
    if (ctx.kind === "portrait") e.face = true;
    e.serverRender = peServerRender(e);
    e.sourceWidth = Number(ctx.source && ctx.source.width || ctx.video && ctx.video.width || 0);
    e.sourceHeight = Number(ctx.source && ctx.source.height || ctx.video && ctx.video.height || 0);
    e.it._peEdited = !!(ctx.revision > 0 || ctx.canRevertOriginal);
    e.revertReason = ctx.revertOriginalReason ? peRevertReason(ctx.revertOriginalReason) : null;
    if (!ctx.canReplace) {
      e.note = peEditError({code: ctx.replaceReason});
      e.reconnect = peNeedsReconnect(ctx.replaceReason);
      if (e.video) {
        e.mediaUrl = peMediaDetailURL(detail);
        return null;
      }
      return peReadPhoto(peMediaPreviewURL(e) || lpprev(e.it));
    }
    e.note = null;
    var query = {revision: String(ctx.revision), baselineTag: ctx.baselineTag};
    if (e.video || e.mediaKind === "video" || ctx.kind === "video") {
      e.video = true;
      e.mediaKind = "video";
      e.mediaUrl = peMediaEndpoint(e, query, "video");
      return null;
    }
    var photo;
    try { photo = await peReadPhoto(peMediaEndpoint(e, query, "still")); }
    catch (error) {
      if (error && error.code === "hdr_requires_verified_renderer") { e.serverRender = true; e.hdr = true; }
      else if (peStillRendererAvailable(e) && error && ["baseline_unavailable", "source_decode_failed"].includes(error.code)) e.serverRender = true;
      if (error && (error.name === "EncodingError" || error.code === "invalid_source")) {
        var fallback = peMediaPreviewURL(e) || (e.hdr === true || peStillRendererAvailable(e) ? null : lpprev(e.it));
        if (fallback) photo = await peReadPhoto(fallback);
        else throw error;
      } else throw error;
    }
    if (e.mediaKind === "live-photo" || e.live) {
      e.live = true;
      e.mediaKind = "live-photo";
      e.liveUrl = peMediaEndpoint(e, query, "motion");
      if (detail && detail.live && detail.live.video) e.liveUrl = peMediaURL(detail.live.video) || e.liveUrl;
    }
    return photo;
  } catch (error) {
    if (e.serverRender && (error.name === "EncodingError" || /heic|heif/i.test(peMediaMime(e)))) {
      var servicePreview = peMediaPreviewURL(e);
      if (servicePreview) {
        e.note = null;
        e.previewNotice = t("pe.store.serverRender");
        try { return await peReadPhoto(servicePreview); } catch (_) {}
      }
    }
    if (error && (error.code === "hdr_requires_verified_renderer" || (peStillRendererAvailable(e) && ["baseline_unavailable", "source_decode_failed"].includes(error.code)))) {
      e.serverRender = true;
      e.hdr = true;
      e.note = null;
      e.previewNotice = t("pe.store.hdrPreview");
      try { return await peReadPhoto(peMediaPreviewURL(e) || lpprev(e.it)); } catch (_) {}
    }
    if (error.status === 404) e.note = t("pe.store.unavailable");
    else if (error.name === "EncodingError") e.note = t("pe.store.format");
    else e.note = peEditError(error);
    e.reconnect = peNeedsReconnect(error);
    if (e.video) { e.mediaUrl = peMediaDetailURL(detail); return null; }
    var fallback = peMediaPreviewURL(e);
    return peReadPhoto(fallback || lpprev(e.it));
  }
};

/* Build the extended request while preserving the existing operation status
   lifecycle.  Server-rendered media does not send a browser JPEG substitute. */
var peCommitLiveBase = peCommitLive;
async function peServerRenderStep(path, role, expected) {
  try {
    var result = await areq("POST", path + "/render", {role: role});
    if (result && ["uploaded", "motion_uploaded", "committed"].includes(result.state)) return result;
    throw aerr(409, "result_unknown");
  } catch (error) {
    var state = await areq("GET", path).catch(function () { return null; });
    if (state && (state.state === expected || state.state === "committed")) return state;
    if (error.code === "mac_renderer_unavailable" && state && ["draft", "motion_uploaded"].includes(state.state)) throw error;
    /* A draft has no staged candidate. It is the only state in which retrying
       render is safe; uploaded/unknown states must never render twice. */
    if (state && state.state === "draft" && error.status >= 400 && error.status < 500 && error.code !== "result_unknown") {
      throw aerr(error.status, error.code);
    }
    if (state && state.state === "draft") {
      var retry = await areq("POST", path + "/render", {role: role}).catch(function () { return null; });
      if (retry && (retry.state === expected || retry.state === "committed")) return retry;
      state = retry || state;
    }
    if (state && state.state === "failed") throw aerr(422, state.code || error.code || "render_failed");
    throw aerr(409, "result_unknown");
  }
}

async function peServerRenderAndCommit(e, path, previousState) {
  var roles = e.mediaKind === "live-photo" || e.live ? ["motion", "still"] : [e.video || e.mediaKind === "video" ? "motion" : "still"];
  if (previousState === "motion_uploaded") roles = ["still"];
  if (previousState === "uploaded") roles = [];
  var state = null;
  for (var i = 0; i < roles.length; i++) {
    var role = roles[i], expected = role === "motion" && (e.mediaKind === "live-photo" || e.live) ? "motion_uploaded" : "uploaded";
    state = await peServerRenderStep(path, role, expected);
  }
  if (state && state.state === "committed") return state;
  try {
    state = await areq("POST", path + "/commit", {});
    if (state && state.state === "committed") return state;
    if (state && state.state === "failed") {
      pePending(e, null);
      throw aerr(422, state.code || "render_failed");
    }
  } catch (error) {
    var settled = await areq("GET", path).catch(function () { return null; });
    if (settled && settled.state === "committed") return settled;
    if (settled && settled.state === "failed") {
      pePending(e, null);
      throw aerr(422, settled.code || "render_failed");
    }
    if (settled && ["uploaded", "motion_uploaded"].includes(settled.state)) {
      var retryCommit = await areq("POST", path + "/commit", {}).catch(function () { return null; });
      if (retryCommit && retryCommit.state === "committed") return retryCommit;
    }
    throw aerr(409, "result_unknown");
  }
  throw aerr(409, "result_unknown");
}

peCommitLive = async function (e, action) {
  var serverRender = !!(e && action === "replace" && peServerRender(e, PE.r));
  if (!e || action !== "replace" || !serverRender) return peCommitLiveBase(e, action);
  e.serverRender = true;
  var recipeIssue = peServerRecipeIssue(e, PE.r);
  if (recipeIssue) throw aerr(422, "unsupported_adjustment");
  var ctx = e.context, recipe = peMediaRecipe(e, peCopy(PE.r)), operation = peOperationId();
  var path = "/api/photo-edit/operations/" + operation;
  var request = {operationId: operation, action: action, expectedRevision: ctx.revision, baselineTag: ctx.baselineTag, recipe: recipe};
  pePending(e, path);
  try {
    await areq("POST", pePhotoPath(e) + "/operations", request);
    return await peServerRenderAndCommit(e, path);
  } catch (error) {
    var state = await areq("GET", path).catch(function () { return null; });
    if (state && state.state === "committed") return state;
    if (error.code === "mac_renderer_unavailable" && state && ["draft", "motion_uploaded"].includes(state.state)) throw error;
    if (state && state.state === "draft" && error.status >= 400 && error.status < 500 && error.code !== "result_unknown") {
      pePending(e, null);
      throw error;
    }
    if (state && state.state === "draft") {
      try {
        return await peServerRenderAndCommit(e, path);
      } catch (_) {}
    }
    if (state && ["uploaded", "motion_uploaded"].includes(state.state)) {
      var retried = await areq("POST", path + "/commit", {}).catch(function () { return null; });
      if (retried && retried.state === "committed") return retried;
      state = retried || state;
    }
    if (state && state.state === "failed") {
      pePending(e, null);
      throw aerr(422, state.code || error.code || "render_failed");
    }
    if (state && ["unknown", "preparing", "publishing", "cleaning", "cleanup_needed"].includes(state.state)) {
      throw aerr(409, "result_unknown");
    }
    if (!state && (!error.status || error.status >= 500)) throw aerr(409, "result_unknown");
    pePending(e, null);
    throw error;
  }
};

/* Live/remote media needs no local image upload.  The normal SDR still path
   remains in photoedit-storage.js so its existing byte validation is unchanged. */
var peMediaClose0 = peTeardown;
peTeardown = function () {
  var e = PE.e;
  var urls = e && [e.mediaUrl, e.liveUrl];
  var result = peMediaClose0.apply(this, arguments);
  (urls || []).forEach(function (url) { if (url && /^blob:/.test(url)) try { URL.revokeObjectURL(url); } catch (_) {} });
  return result;
};

