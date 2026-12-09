/* w-library people / faces (6.5 + 6.6)
 *
 * This is an additive layer over the existing b74/b75 PHX People page.  It
 * keeps the existing timeline, birthday headings, face overlay and three
 * language dictionary intact, then adds cover/favorite/merge and a small
 * pointer-driven face editor.  The build owner splices this file after the
 * existing People block and the b110 photo-more hook calls openFaceEditor().
 */
(function () {
  'use strict';

  var X = API.photosx;
  var WLP = window.NWEBPeopleFaces = window.NWEBPeopleFaces || {};
  var faceSheets = {};
  var demoFaces = {};
  var headerInstalled = false;

  function live() { return API.live === true; }
  function enc(value) { return encodeURIComponent(String(value)); }
  function delay(value) { return phxLater(100, function () { return value; }); }
  function request(method, path, body) {
    return live() ? areq(method, '/api/photos' + path, body) : delay({});
  }
  function cleanFaces(result) {
    return Array.isArray(result) ? result : result && Array.isArray(result.faces) ? result.faces : [];
  }
  function ownPhoto(item) {
    if (!item || item.kind === 'video') return false;
    if (typeof pxMine === 'function') return pxMine(item);
    return item.mine === true || item.ownerId == null;
  }
  function peopleEdit() { return phxImm() && phxHas('peopleEdit') && !mrog(); }
  function facesRead() { return phxImm() && phxHas('faces'); }
  function personName(person) { return person && person.name ? person.name : t('ppl.unnamed'); }
  function facePerson(id) {
    var p = PPL && PPL.P ? PPL.P[id] : null;
    return p || { id: id, name: '', thumb: null };
  }
  function toastText(key) { toast(t(key)); }
  function closeSheet() { if (typeof pxShClose === 'function') pxShClose(); }

  function api(path, method, body) {
    return request(method, path, body);
  }

  /* ---- API doubles: the live side mirrors the parent route contract; the
     demo side mutates only this tab's synthetic state. ---- */
  X.peopleMerge = function (ids) {
    if (live()) return api('/people/merge', 'POST', { ids: ids });
    var target = PPL && PPL.P ? PPL.P[ids[0]] : null;
    if (target) {
      ids.slice(1).forEach(function (id) {
        var other = PPL.P[id];
        if (!other) return;
        target.count = (target.count || 0) + (other.count || 0);
        delete PPL.P[id];
        if (PPL.list) PPL.list = PPL.list.filter(function (item) { return item !== id; });
      });
    }
    return delay({ ids: ids, result: [{ id: ids[0] }] });
  };
  X.personCover = function (personId, assetId) {
    return X.personEdit(personId, { featureFaceAssetId: assetId });
  };
  X.faceCreate = function (payload) {
    if (live()) return api('/' + enc(payload.assetId) + '/faces', 'POST', payload);
    var rows = demoFaceRows(payload.assetId);
    var p = facePerson(payload.personId);
    rows.push({ id: 'wlp-' + Date.now().toString(36), box: {
      x1: payload.x / payload.imageWidth, y1: payload.y / payload.imageHeight,
      x2: (payload.x + payload.width) / payload.imageWidth,
      y2: (payload.y + payload.height) / payload.imageHeight,
    }, person: { id: p.id, name: p.name || '', thumb: p.thumb || null } });
    return delay({ id: payload.assetId, faces: rows });
  };
  X.faceReassign = function (assetId, faceId, personId) {
    if (live()) return api('/' + enc(assetId) + '/faces/' + enc(faceId), 'PUT', { personId: personId });
    var rows = demoFaceRows(assetId), p = facePerson(personId);
    rows.forEach(function (face) { if (face.id === faceId) face.person = { id: p.id, name: p.name || '', thumb: p.thumb || null }; });
    return delay({ id: assetId, faces: rows });
  };
  X.faceDelete = function (assetId, faceId) {
    if (live()) return api('/' + enc(assetId) + '/faces/' + enc(faceId), 'DELETE', { force: false });
    var rows = demoFaceRows(assetId);
    demoFaces[assetId] = rows.filter(function (face) { return face.id !== faceId; });
    return delay({ id: assetId, faces: demoFaces[assetId] });
  };

  function demoFaceRows(assetId) {
    if (!demoFaces[assetId]) {
      var initial = typeof PPLD !== 'undefined' && PPLD.faces ? PPLD.faces(assetId) : [];
      demoFaces[assetId] = (initial || []).map(function (face) {
        return { id: face.id, box: Object.assign({}, face.box), person: face.person ? Object.assign({}, face.person) : null };
      });
    }
    return demoFaces[assetId];
  }

  function faceData(item) {
    if (!item) return Promise.reject(new Error('No photo selected'));
    if (!live()) return delay({ id: item.id, faces: demoFaceRows(item.id) });
    return X.faces(item.id);
  }

  /* ---- Person header actions ---- */
  function installHeader() {
    if (headerInstalled || window.__wlpHeaderBase || typeof pplHeader !== 'function') return;
    var original = pplHeader;
    window.__wlpHeaderBase = original;
    window.pplHeader = function (person) {
      var html = original(person);
      if (!person || !peopleEdit()) return html;
      var buttons = '<div class="pplab wlpab" data-icon>' +
        '<button class="glass cap txt press" type="button" data-wlpp="cover">' + IC.img + '<span>' + t('wlp.cover') + '</span></button>' +
        '<button class="glass cap txt press" type="button" data-wlpp="fav" aria-pressed="' + (person.fav === true) + '">' + (person.fav === true ? IC.heart : IC.star) + '<span>' + t(person.fav === true ? 'wlp.unfavorite' : 'wlp.favorite') + '</span></button>' +
        '<button class="glass cap txt press" type="button" data-wlpp="merge">' + IC.copy + '<span>' + t('wlp.merge') + '</span></button>' +
        '</div>';
      return html.replace('</header>', buttons + '</header>');
    };
    headerInstalled = true;
  }

  function personPhotos() {
    var out = [], seen = {}, T = typeof TL !== 'undefined' ? TL.s : null;
    if (T && T.pid === PPL.cur) T.B.forEach(function (bucket) {
      (bucket.items || []).forEach(function (item) {
        if (item && item.kind === 'photo' && !seen[item.id]) { seen[item.id] = true; out.push(item); }
      });
    });
    return out;
  }

  function openCover() {
    var person = PPL.P[PPL.cur], photos = personPhotos();
    if (!person) return;
    var el = pxSheet(t('wlp.coverTitle'), '<div id="wlpcoverbody">' + lmwait() + '</div>');
    var context = el._wlp = { kind: 'cover', person: person, photos: photos };
    function paint(list) {
      context.photos = list;
      var host = el.querySelector('#wlpcoverbody');
      if (!host) return;
      var body = '<p class="wlpnote">' + t('wlp.coverHint') + '</p>';
      body += list.length ? '<div class="wlpcovergrid">' + list.map(function (item, index) {
        return '<button type="button" class="wlpcovercell" data-wlpc="' + index + '" aria-label="' + mdesc(t('wlp.coverPhoto', { n: index + 1 })) + '"><img alt="" loading="lazy" src="' + mdesc(item.thumb || '') + '"></button>';
      }).join('') + '</div>' : '<div class="empty wlpempty">' + IC.img + '<b>' + t('wlp.coverEmpty') + '</b><span>' + t('wlp.coverScroll') + '</span></div>';
      host.innerHTML = body;
    }
    if (!live()) { paint(photos); return; }
    context.photos = [];
    async function loadPage(cursor) {
      const host = el.querySelector('#wlpcoverbody');
      try {
        const page = await X.search({filters:{personIds:[person.id], kind:'photo', partners:false}, limit:48, ...(cursor ? {cursor} : {})});
        if (!el.isConnected) return;
        paint(context.photos.concat(page.items));
        if (page.nextCursor) {
          const more = document.createElement('button');
          more.type = 'button'; more.className = 'glass cap txt press'; more.textContent = t('common.more');
          more.onclick = () => { more.disabled = true; loadPage(page.nextCursor); };
          host.append(more);
        }
      } catch (error) {
        if (!el.isConnected) return;
        const retry = document.createElement('button');
        retry.type = 'button'; retry.className = 'glass cap txt press'; retry.textContent = t('common.retry');
        retry.onclick = () => { retry.remove(); loadPage(cursor); };
        paint(context.photos); host.append(retry); toast(errText(error));
      }
    }
    loadPage(null);
  }

  async function allPeople(sheet) {
    const people = new Map(), seenCursors = new Set();
    let cursor;
    do {
      const response = await X.people({hidden:'exclude', limit:100, ...(cursor ? {cursor} : {})});
      if (!sheet.isConnected) return [];
      for (const person of response.items) people.set(person.id, pplPut(person));
      cursor = response.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw aerr(502, 'immich_error');
      seenCursors.add(cursor);
    } while (cursor);
    return [...people.values()];
  }

  function openMerge() {
    var person = PPL.P[PPL.cur];
    if (!person) return;
    var el = pxSheet(t('wlp.mergeTitle'), '<div class="wlpmerge" id="wlpmerge"><p class="wlpnote">' + t('wlp.mergeHint') + '</p>' + lmwait() + '</div>');
    el._wlp = { kind: 'merge', person: person };
    allPeople(el).then(function (people) {
      var host = el.querySelector('#wlpmerge');
      if (!host || !el.isConnected) return;
      var choices = people.filter(function (item) { return item.id !== person.id; });
      host.innerHTML = '<p class="wlpnote">' + t('wlp.mergeHint') + '</p>' + (choices.length ? '<div class="wlpmerge-list">' + choices.map(function (item) {
        return '<label class="wlpmerge-row"><input type="checkbox" value="' + mdesc(item.id) + '"><span>' + pplAv(item) + '</span><b>' + imesc(personName(item)) + '</b></label>';
      }).join('') + '</div><div class="lge lgfail" id="wlpmergeerr" role="alert"></div><button type="button" class="lgb" data-wlpc="merge-go">' + t('common.save') + '</button>' : '<div class="empty wlpempty"><b>' + t('wlp.mergeEmpty') + '</b></div>');
    }, function (error) { var host = el.querySelector('#wlpmerge'); if (host) host.innerHTML = '<div class="empty"><b>' + t('err.loadFail') + '</b><span>' + imesc(errText(error)) + '</span></div>'; });
  }

  function updatePerson(person, patch, done) {
    X.personEdit(person.id, patch).then(function (next) {
      pplPut(next);
      if (done) done(next);
      if (typeof pplHeadOnly === 'function') pplHeadOnly();
      if (typeof pplHead === 'function') pplHead();
      toastText('wlp.saved');
    }, function (error) { toast(errText(error)); });
  }

  /* ---- Interactive face editor ---- */
  function imageSize(ctx) {
    var img = ctx.sheet && ctx.sheet.querySelector('.wlpfe-stage img');
    return { width: ctx.item.w || img?.naturalWidth || 1, height: ctx.item.h || img?.naturalHeight || 1 };
  }
  function imageRect(ctx) {
    var stage = ctx.sheet && ctx.sheet.querySelector('.wlpfe-stage');
    var img = stage && stage.querySelector('img');
    if (!stage || !img) return null;
    var sr = stage.getBoundingClientRect(), size = img.naturalWidth ? {width:img.naturalWidth,height:img.naturalHeight} : imageSize(ctx);
    var scale = Math.min(sr.width / size.width, sr.height / size.height);
    var width = size.width * scale, height = size.height * scale;
    return { stage: sr, left: sr.left + (sr.width - width) / 2, top: sr.top + (sr.height - height) / 2, width: width, height: height };
  }
  function personOptions(selected) {
    var people = [], seen = {};
    Object.keys(PPL.P || {}).forEach(function (key) { var person = PPL.P[key]; if (person && !seen[person.id]) { seen[person.id] = true; people.push(person); } });
    people.sort(function (a, b) { return personName(a).localeCompare(personName(b)); });
    return people.map(function (person) { return '<option value="' + mdesc(person.id) + '"' + (person.id === selected ? ' selected' : '') + '>' + imesc(personName(person)) + '</option>'; }).join('');
  }
  function selectedPerson(ctx) {
    var select = ctx.sheet && ctx.sheet.querySelector('[data-wlpf="person"]');
    return select && select.value || '';
  }
  function faceBox(face) {
    var box = face && face.box || {};
    var clamp = function (value) { return Math.max(0, Math.min(1, Number(value) || 0)); };
    var x1 = clamp(box.x1), y1 = clamp(box.y1), x2 = clamp(box.x2), y2 = clamp(box.y2);
    return { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) };
  }
  function drawFaceEditor(ctx) {
    var stage = ctx.sheet && ctx.sheet.querySelector('.wlpfe-stage');
    var list = ctx.sheet && ctx.sheet.querySelector('[data-wlpf="list"]');
    if (!stage || !list) return;
    var image = stage.querySelector('img'), overlay = stage.querySelector('.wlpfe-overlay');
    if (!image) {
      stage.innerHTML = '<img alt="' + mdesc(t('wlp.faces.photo')) + '" draggable="false" src="' + mdesc(ctx.item.preview || ctx.item.thumb || '') + '"><div class="wlpfe-overlay" data-c="Overlay" data-align="fill"></div><div class="wlpfe-dr" data-c="Overlay" data-align="fill"><div class="wlpfe-draft" data-slot="box" data-raised="top" hidden></div></div>';
      image = stage.querySelector('img');
      image.addEventListener('load', function () { drawFaceEditor(ctx); });
      overlay = stage.querySelector('.wlpfe-overlay');
    }
    var shown = imageRect(ctx);
    overlay.innerHTML = (ctx.faces || []).map(function (face) {
      var b = faceBox(face), named = face.person && face.person.id;
      var sr = shown ? shown.stage : { left: 0, top: 0, width: 1, height: 1 }, ir = shown || { left: 0, top: 0, width: 1, height: 1 };
      var left = (ir.left - sr.left + b.x1 * ir.width) / sr.width * 100;
      var top = (ir.top - sr.top + b.y1 * ir.height) / sr.height * 100;
      var width = (b.x2 - b.x1) * ir.width / sr.width * 100;
      var height = (b.y2 - b.y1) * ir.height / sr.height * 100;
      return '<button type="button" class="wlpfe-box' + (ctx.selected === face.id ? ' selected" data-raised="1' : '') + '" data-slot="box" data-wlpf="face" data-face-id="' + mdesc(face.id) + '" style="--bx:' + left.toFixed(3) + ';--by:' + top.toFixed(3) + ';--bw:' + width.toFixed(3) + ';--bh:' + height.toFixed(3) + '"><s class="wlpfe-lb" data-c="Overlay" data-align="fill"><span data-slot="below">' + imesc(named ? personName(face.person) : t('wlp.faces.unknown')) + '</span></s></button>';
    }).join('');
    list.innerHTML = (ctx.faces || []).map(function (face, index) {
      var label = face.person ? personName(face.person) : t('wlp.faces.unknown');
      return '<button type="button" class="wlpface-row' + (ctx.selected === face.id ? ' selected' : '') + '" data-wlpf="face" data-face-id="' + mdesc(face.id) + '"><span>' + (index + 1) + '</span><b>' + imesc(label) + '</b></button>';
    }).join('') || '<p class="wlpnote">' + t('wlp.faces.none') + '</p>';
    var select = ctx.sheet.querySelector('[data-wlpf="person"]');
    if (select) select.innerHTML = '<option value="">' + t('wlp.faces.choose') + '</option>' + personOptions(ctx.selectedPerson || '');
    var selected = (ctx.faces || []).find(function (face) { return face.id === ctx.selected; });
    if (select) {
      if (!ctx.selectedPerson && selected && selected.person) ctx.selectedPerson = selected.person.id;
      select.value = ctx.selectedPerson || '';
    }
    var remove = ctx.sheet.querySelector('[data-wlpf="delete"]');
    if (remove) remove.disabled = !selected;
    var assign = ctx.sheet.querySelector('[data-wlpf="assign"]');
    if (assign) assign.disabled = !selected || !selectedPerson(ctx);
  }
  function openFaceEditor(item) {
    if (!item || !ownPhoto(item) || !facesRead()) return;
    var el = pxSheet(t('wlp.faces.title'), '<div class="wlpfe" data-wlpfe="1">' +
      '<p class="wlpnote">' + t('wlp.faces.hint') + '</p>' +
      '<div class="wlpfe-stage"></div>' +
      '<div class="wlpfe-tools" data-icon><label><span>' + t('wlp.faces.person') + '</span><select data-wlpf="person"><option value="">' + t('wlp.faces.choose') + '</option>' + personOptions('') + '</select></label><button type="button" class="glass cap txt press" data-wlpf="assign" disabled>' + IC.chk + '<span>' + t('wlp.faces.assign') + '</span></button><button type="button" class="glass cap txt press" data-wlpf="delete" disabled>' + IC.trash + '<span>' + t('wlp.faces.delete') + '</span></button></div>' +
      '<div class="wlpfe-list" data-wlpf="list"></div>' +
      '</div>');
    var ctx = { sheet: el, item: item, faces: [], selected: null, drawing: null };
    faceSheets[item.id] = ctx;
    el._wlp = ctx;
    var detail = API.photos && typeof API.photos.get === 'function' ? API.photos.get(item.id).catch(function () { return item; }) : Promise.resolve(item);
    Promise.all([faceData(item), allPeople(el).catch(function () { return []; }), detail]).then(function (values) {
      if (!el.isConnected) return;
      ctx.item = Object.assign({}, item, values[2] || {});
      ctx.faces = cleanFaces(values[0]);
      ctx.faces.forEach(function (face) { if (face.person) pplPut(face.person); });
      drawFaceEditor(ctx);
    }, function (error) { var host = el.querySelector('[data-wlpf="list"]'); if (host) host.innerHTML = '<div class="empty"><b>' + t('err.loadFail') + '</b><span>' + imesc(errText(error)) + '</span></div>'; });
    return el;
  }
  function updateFaceEditor(ctx) {
    faceData(ctx.item).then(function (result) { ctx.faces = cleanFaces(result); ctx.selected = null; drawFaceEditor(ctx); if (typeof FZ !== 'undefined') { FZ.c[ctx.item.id] = ctx.faces; if (typeof fzDraw === 'function') fzDraw(ctx.item); } }, function (error) { toast(errText(error)); });
  }
  function completeBox(ctx, start, end) {
    var stage = ctx.sheet.querySelector('.wlpfe-stage'), size = imageSize(ctx), shown = imageRect(ctx);
    if (!shown) return;
    var x1 = Math.max(shown.left, Math.min(start.x, end.x));
    var y1 = Math.max(shown.top, Math.min(start.y, end.y));
    var x2 = Math.min(shown.left + shown.width, Math.max(start.x, end.x));
    var y2 = Math.min(shown.top + shown.height, Math.max(start.y, end.y));
    x1 = (x1 - shown.left) / shown.width; y1 = (y1 - shown.top) / shown.height;
    x2 = (x2 - shown.left) / shown.width; y2 = (y2 - shown.top) / shown.height;
    if (x2 - x1 < .02 || y2 - y1 < .02) return;
    var personId = selectedPerson(ctx);
    if (!personId) { toastText('wlp.faces.choose'); return; }
    var payload = { assetId: ctx.item.id, personId: personId, imageWidth: size.width, imageHeight: size.height,
      x: Math.round(x1 * size.width), y: Math.round(y1 * size.height), width: Math.max(1, Math.round((x2 - x1) * size.width)), height: Math.max(1, Math.round((y2 - y1) * size.height)) };
    X.faceCreate(payload).then(function () { toastText('wlp.faces.created'); updateFaceEditor(ctx); }, function (error) { toast(errText(error)); });
  }

  /* Capture pointer events on the editor only. Existing viewer gestures never
     see them because the editor is in the sheet overlay. */
  document.addEventListener('pointerdown', function (event) {
    var stage = event.target.closest && event.target.closest('.wlpfe-stage');
    if (!stage || event.target.closest('[data-wlpf="face"]')) return;
    var ctx = stage.closest('.pxpw') && stage.closest('.pxpw')._wlp;
    if (!ctx) return;
    ctx.drawing = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    stage.setPointerCapture && stage.setPointerCapture(event.pointerId);
    event.preventDefault(); event.stopPropagation();
  }, true);
  function wlpDrawMove(event) {   // 手势：手画人脸框，把指针坐标换成框在图里的比例（登记的手势例外，见 tools/measure-exceptions.json）
    var stage = event.target.closest && event.target.closest('.wlpfe-stage'), ctx = stage && stage.closest('.pxpw') && stage.closest('.pxpw')._wlp;
    if (!ctx || !ctx.drawing || ctx.drawing.pointerId !== event.pointerId) return;
    var rect = stage.getBoundingClientRect(), shown = imageRect(ctx), draft = stage.querySelector('.wlpfe-draft');
    if (draft && shown) {
      var sx = Math.max(shown.left, Math.min(ctx.drawing.x, event.clientX)), sy = Math.max(shown.top, Math.min(ctx.drawing.y, event.clientY));
      var ex = Math.min(shown.left + shown.width, Math.max(ctx.drawing.x, event.clientX)), ey = Math.min(shown.top + shown.height, Math.max(ctx.drawing.y, event.clientY));
      draft.hidden = false; draft.style.left = (Math.min(sx, ex) - rect.left) / rect.width * 100 + '%'; draft.style.top = (Math.min(sy, ey) - rect.top) / rect.height * 100 + '%'; draft.style.width = Math.abs(ex - sx) / rect.width * 100 + '%'; draft.style.height = Math.abs(ey - sy) / rect.height * 100 + '%';
    }
    event.preventDefault(); event.stopPropagation();
  }
  document.addEventListener('pointermove', wlpDrawMove, true);
  document.addEventListener('pointerup', function (event) {
    var stage = event.target.closest && event.target.closest('.wlpfe-stage'), ctx = stage && stage.closest('.pxpw') && stage.closest('.pxpw')._wlp;
    if (!ctx || !ctx.drawing || ctx.drawing.pointerId !== event.pointerId) return;
    var start = ctx.drawing; ctx.drawing = null; var draft = stage.querySelector('.wlpfe-draft'); if (draft) draft.hidden = true;
    completeBox(ctx, start, { x: event.clientX, y: event.clientY }); event.preventDefault(); event.stopPropagation();
  }, true);

  document.addEventListener('click', function (event) {
    var button = event.target.closest && event.target.closest('[data-wlpp],[data-wlpc],[data-wlpf]');
    if (!button) return;
    var ctx = button.closest('.pxpw') && button.closest('.pxpw')._wlp;
    if (button.dataset.wlpp) {
      event.preventDefault(); event.stopPropagation();
      var person = PPL.P[PPL.cur]; if (!person) return;
      if (button.dataset.wlpp === 'cover') openCover();
      if (button.dataset.wlpp === 'merge') openMerge();
      if (button.dataset.wlpp === 'fav') updatePerson(person, { fav: person.fav !== true }, function (next) { button.setAttribute('aria-pressed', next.fav === true); });
      return;
    }
    if (button.dataset.wlpc === 'merge-go' && ctx && ctx.kind === 'merge') {
      var ids = [ctx.person.id]; [].forEach.call(ctx.sheet.querySelectorAll('.wlpmerge-list input:checked'), function (input) { ids.push(input.value); });
      if (ids.length < 2) { var error = ctx.sheet.querySelector('#wlpmergeerr'); if (error) error.textContent = t('wlp.mergeNeed'); return; }
      X.peopleMerge(ids).then(function () { closeSheet(); PPL.cur = null; if (typeof pplRefresh === 'function') pplRefresh(); if (typeof draw === 'function') draw(); toastText('wlp.merged'); }, function (err) { var target = ctx.sheet.querySelector('#wlpmergeerr'); if (target) target.textContent = errText(err); });
      return;
    }
    if (button.dataset.wlpc != null && ctx && ctx.kind === 'cover') {
      var photo = ctx.photos[Number(button.dataset.wlpc)]; if (!photo) return;
      X.personCover(ctx.person.id, photo.id).then(function (next) { pplPut(next); closeSheet(); if (typeof pplHeadOnly === 'function') pplHeadOnly(); toastText('wlp.coverDone'); }, function (err) { toast(errText(err)); });
      return;
    }
    if (button.dataset.wlpf === 'face' && ctx) {
      ctx.selected = button.dataset.faceId;
      var picked = (ctx.faces || []).find(function (face) { return face.id === ctx.selected; });
      ctx.selectedPerson = picked && picked.person ? picked.person.id : '';
      drawFaceEditor(ctx); event.preventDefault(); event.stopPropagation(); return;
    }
    if (button.dataset.wlpf === 'assign' && ctx && ctx.selected) {
      var selectedPersonId = selectedPerson(ctx); if (!selectedPersonId) return;
      X.faceReassign(ctx.item.id, ctx.selected, selectedPersonId).then(function () { toastText('wlp.faces.updated'); updateFaceEditor(ctx); }, function (err) { toast(errText(err)); });
      return;
    }
    if (button.dataset.wlpf === 'delete' && ctx && ctx.selected) {
      X.faceDelete(ctx.item.id, ctx.selected).then(function () { toastText('wlp.faces.deleted'); updateFaceEditor(ctx); }, function (err) { toast(errText(err)); });
    }
  }, true);
  document.addEventListener('change', function (event) {
    if (!event.target.matches || !event.target.matches('[data-wlpf="person"]')) return;
    var sheet = event.target.closest('.pxpw'), ctx = sheet && sheet._wlp;
    if (ctx) { ctx.selectedPerson = event.target.value || ''; drawFaceEditor(ctx); }
  }, true);

  /* Parent b110 exposes one common action list for the photo-more sheet.  Keep
     a late registration fallback so this file can be spliced before b110 in a
     prototype build without losing the action. */
  function registerPhotoAction() {
    var actions = window.wlPhotoActions;
    if (!Array.isArray(actions) || actions.some(function (action) { return action.key === 'faces'; })) return Array.isArray(actions);
    actions.push({
      key: 'faces', icon: IC.pplone, label: function () { return t('wlp.faces.manage'); },
      available: function (item) { return !!item && ownPhoto(item) && facesRead(); },
      run: function (item) { return openFaceEditor(item); },
    });
    return true;
  }
  WLP.openFaceEditor = openFaceEditor;
  WLP.registerPhotoAction = registerPhotoAction;
  registerPhotoAction();
  installHeader();
  if (typeof PHX !== 'undefined' && PHX.on) {
    PHX.on('draw', function () { registerPhotoAction(); installHeader(); });
    PHX.on('change', function () { demoFaces = {}; faceSheets = {}; registerPhotoAction(); installHeader(); });
  }
}());

