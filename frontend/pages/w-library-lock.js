/* w-library-lock — Immich locked folder (8.1–8.3, 7.6, 3.18).
   Appended after the photo modules. The parent photo-more sheet consumes only
   window.wlPhotoActions; people/organisation menus can register separately. */
(function () {
  var TXT = {
    title: ['Locked Folder', '上锁文件夹', 'ロックされたフォルダ'],
    empty: ['No locked photos yet', '还没有上锁的照片', 'ロック中の写真はありません'],
    emptyHint: ['Move a photo here from its More menu.', '可从照片的「更多」菜单移入。', '写真の「その他」から移動できます。'],
    setup: ['Set PIN', '设置 PIN', 'PIN を設定'],
    unlock: ['Unlock', '解锁', 'ロックを解除'],
    lock: ['Lock now', '立即上锁', '今すぐロック'],
    moveIn: ['Move to Locked Folder', '移入上锁文件夹', '上锁フォルダへ移動'],
    moveOut: ['Move out', '移出', 'フォルダから出す'],
    pin: ['6-digit PIN', '6 位数字 PIN', '6 桁 PIN'],
    password: ['Immich password (first unlock on this session)', 'Immich 密码（本次会话首次解锁时填写）', 'Immich パスワード（このセッションの初回のみ）'],
    save: ['Save', '保存', '保存'],
    change: ['Change PIN', '修改 PIN', 'PIN を変更'],
    reset: ['Forgot PIN', '忘记 PIN', 'PIN を忘れた'],
    newPin: ['New 6-digit PIN', '新的 6 位数字 PIN', '新しい 6 桁 PIN'],
    currentPin: ['Current PIN', '当前 PIN', '現在の PIN'],
    resetPassword: ['Immich password', 'Immich 密码', 'Immich パスワード'],
    pinRequired: ['Set a PIN before moving photos into the Locked Folder.', '移入前请先设置 PIN。', '移動する前に PIN を設定してください。'],
    unlocked: ['Unlocked for this session', '本次会话已解锁', 'このセッションで解除済み'],
    moved: ['Moved', '已移动', '移動しました'],
    unlockedOut: ['Moved out', '已移出', '移動しました'],
    retry: ['Retry', '重试', '再試行'],
    reauth: ['Immich password is required once for this NWEB session.', '本次 NWEB 会话首次解锁需要 Immich 密码。', 'この NWEB セッションの初回解除には Immich パスワードが必要です。'],
    wrongPin: ['PIN or password is incorrect.', 'PIN 或密码不正确。', 'PIN またはパスワードが違います。'],
  };
  function text(key) { var a = TXT[key] || [key, key, key]; return a[LANG === 'zh' ? 1 : LANG === 'ja' ? 2 : 0]; }
  function esc(value) { return typeof imesc === 'function' ? imesc(String(value == null ? '' : value)) : String(value == null ? '' : value).replace(/[&<>"']/g, function (x) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x]; }); }
  function enc(value) { return encodeURIComponent(String(value)); }
  function errMessage(err) {
    if (err && err.code === 'locked_pin_required') return text('pinRequired');
    if (err && (err.code === 'locked_pin_invalid' || err.code === 'locked_reauth_failed')) return text('wrongPin');
    if (err && err.code === 'locked_reauth_required') return text('reauth');
    return typeof errText === 'function' ? errText(err) : text('retry');
  }
  function featureOn() { return typeof phxImm === 'function' && phxImm() && typeof phxOk === 'function' && phxOk() && typeof phxHas === 'function' && phxHas('locked'); }
  const state = {status: null, items: [], months: [], page: 0, formMode: null, selected: null};
  let screen = null, deadline = null, generation = 0, working = false;
  const api = (method, path, data) => areq(method, '/api/photos/locked' + path, data);
  function body() { return $('wlbody'); }
  function clearPrivate() {
    clearTimeout(deadline);
    generation++;
    working = false;
    state.status = null; state.items = []; state.months = []; state.page = 0;
    state.selected = null; state.formMode = null; screen = null;
  }
  function current(ticket) { return ticket === generation && screen && screen === body() && featureOn(); }
  function statusView(value) {
    state.status = value;
    clearTimeout(deadline);
    if (!value.unlocked) { state.items = []; state.selected = null; }
    const expires = Date.parse(value.expiresAt);
    if (value.unlocked && Number.isFinite(expires)) {
      deadline = setTimeout(function () { if (body()) open(); else clearPrivate(); }, Math.max(0, expires - Date.now()));
    }
  }
  async function work(operation) {
    if (working || !screen) return;
    const ticket = generation;
    working = true;
    screen.setAttribute('aria-busy', 'true');
    try { await operation(ticket); }
    catch (error) {
      if (current(ticket)) {
        if (error.code === 'locked_session_required') { open(); return; }
        if (error.code === 'locked_pin_required') {
          // A scoped member key cannot answer Immich /auth/status. After the
          // first password-backed check the backend tells us there is no PIN;
          // keep the short-lived session and switch to the setup form. Do not
          // treat an unknown pinConfigured value as "not configured".
          state.status = Object.assign({}, state.status || {}, {pinConfigured:false, needsPassword:false, unlocked:false, expiresAt:null});
          state.formMode = null; state.selected = null;
          wlRender();
          return;
        }
        wlRender();
        const note = document.createElement('p');
        note.className = 'wl-error'; note.setAttribute('role','alert'); note.textContent = errMessage(error);
        screen.append(note);
      }
    } finally {
      if (current(ticket)) { working = false; screen.removeAttribute('aria-busy'); }
    }
  }
  function formHtml(mode) {
    var verifyOnly = mode === 'verify';
    var unlockMode = mode === 'unlock' || verifyOnly;
    var pin = verifyOnly ? '' : '<label class="wl-field"><span>' + text('pin') + '</span><input id="wlpin" type="password" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" minlength="6" required></label>';
    var pass = state.status?.needsPassword === true || verifyOnly ? '<label class="wl-field"><span>' + text('password') + '</span><input id="wlpass" type="password" autocomplete="current-password" maxlength="1024" required></label><p class="wl-note">' + text('reauth') + '</p>' : '';
    return '<form class="wl-form" id="wlform" novalidate>' + pin + pass + '<button class="glass cap txt press" type="submit">' + text(unlockMode ? 'unlock' : 'save') + '</button></form>' + (unlockMode && !verifyOnly ? '<button class="glass cap txt press" type="button" data-wl="reset">' + text('reset') + '</button>' : '');
  }
  function changeFormHtml() {
    return '<form class="wl-form" id="wlform" data-wlform="change" novalidate><label class="wl-field"><span>' + text('newPin') + '</span><input id="wlnewpin" type="password" inputmode="numeric" maxlength="6" minlength="6" required></label><label class="wl-field"><span>' + text('currentPin') + '</span><input id="wlcurrentpin" type="password" inputmode="numeric" maxlength="6"></label><label class="wl-field"><span>' + text('resetPassword') + '</span><input id="wlpass" type="password" autocomplete="current-password" maxlength="1024"></label><button class="glass cap txt press" type="submit">' + text('change') + '</button></form>';
  }
  function resetFormHtml() {
    return '<form class="wl-form" id="wlform" data-wlform="reset" novalidate><label class="wl-field"><span>' + text('resetPassword') + '</span><input id="wlpass" type="password" autocomplete="current-password" maxlength="1024" required></label><p class="wl-note">' + text('reset') + '</p><button class="glass cap txt press" type="submit">' + text('reset') + '</button></form>';
  }
  function shellHtml() {
    return '<section class="pg phxpg wl-page" id="phxpg" data-phxpg="locked" role="dialog" aria-modal="true" aria-label="' + esc(text('title')) + '">' + '<div class="wl-ns" data-c="NavigationStack" data-covers="tabbar">' + ptop(text('title')) + '<div class="wl-body" id="wlbody" data-c="ScrollView" aria-live="polite"></div></div></section>';
  }
  function open() {
    if (!featureOn() || !API.live) return;
    clearPrivate();
    OV.f = open; ov(shellHtml()); screen = body(); screen.innerHTML = lmwait();
    work(async function(ticket) {
      const status = await api('GET','/status');
      if (!current(ticket)) return;
      statusView(status);
      if (status.unlocked) await loadItems(ticket);
      if (current(ticket)) wlRender();
    });
  }
  function tile(it, index) {
    return '<button type="button" class="wl-tile" data-wl-item="' + index + '" aria-label="' + esc(it.fileName || it.name || it.id) + '"><img loading="lazy" alt="" src="' + esc(it.thumb || '') + '">' + (it.kind === 'video' ? '<s class="wl-mk" data-c="Overlay" data-align="fill"><span class="wl-mark" data-slot="br">' + IC.video + '</span></s>' : '') + '</button>';
  }
  function grid() {
    if (!state.items.length) return '<div class="empty wl-empty">' + (IC.lock || '') + '<b>' + text('empty') + '</b><span>' + text('emptyHint') + '</span></div>';
    return '<div class="wl-grid">' + state.items.map(tile).join('') + '</div>';
  }
  async function loadItems(ticket) {
    const result = await api('GET','');
    if (!current(ticket)) return;
    state.months = result.buckets; state.items = []; state.page = 0; state.selected = null;
    await nextMonth(ticket);
  }
  async function nextMonth(ticket) {
    const month = state.months[state.page];
    if (!month) return;
    const result = await api('GET','/' + enc(month.key));
    if (!current(ticket)) return;
    state.items.push(...result.items); state.page++;
  }
  function control(action, label) {
    return '<button class="glass cap txt press" type="button" data-wl="' + action + '">' + esc(label) + '</button>';
  }
  function wlRender() {
    if (!screen || !screen.isConnected) return;
    const status = state.status;
    screen.classList.toggle('wl-viewing', !!state.selected && !!status?.unlocked);
    if (!status) { screen.innerHTML = control('retry',text('retry')); return; }
    if (state.formMode) {
      screen.innerHTML = '<div class="wl-card"><h2>' + text(state.formMode) + '</h2>' +
        (state.formMode === 'change' ? changeFormHtml() : resetFormHtml()) + control('grid',t('common.cancel')) + '</div>';
    } else if (!status.unlocked) {
      // null means the scoped API key has not been allowed to query
      // /auth/status yet. It is not evidence that a PIN is absent; ask for
      // password-backed unlock so the backend can learn the real state.
      const mode = status.pinConfigured === null ? 'verify' : status.pinConfigured === false ? 'setup' : 'unlock';
      screen.innerHTML = '<div class="wl-card"><h2>' + text(mode === 'verify' ? 'unlock' : mode) + '</h2>' + formHtml(mode) + '</div>';
    } else if (state.selected) {
      const it = state.selected;
      const media = it.kind === 'video' ? '<video controls playsinline preload="metadata" class="wl-single" src="/api/photos/locked/item/' + enc(it.id) + '/stream"></video>'
        : '<img class="wl-single" alt="" src="' + mdesc(it.preview) + '">';
      screen.innerHTML = '<div class="wl-stage">' + media + '</div><div class="wl-head wl-actions">' +
        control('grid',t('common.back')) + control('out',text('moveOut')) + control('lock',text('lock')) + '</div>';
    } else {
      screen.innerHTML = '<div class="wl-head"><span class="wl-state">' + text('unlocked') + '</span><div class="wl-actions">' +
        control('change',text('change')) + control('lock',text('lock')) + '</div></div>' + grid() +
        (state.page < state.months.length ? control('more',t('common.more')) : '');
    }
  }
  async function move(it, locked) {
    const result = await api('PUT','/assets',{ids:[it.id],locked});
    if (!result.updated.includes(it.id)) throw aerr(409,'media_not_found');
    if (locked && $('pv') && pxPvCur()?.id === it.id) shut();
    lmreset();
    for (const timeline of Object.values(TL.S)) timeline.B.forEach(bucket => tlDropBucket(timeline,bucket,true));
    TL.S = {}; TL.s = null;
    if (S.g === 0) draw(true);
    if ($('phsx') && !phsIdle()) phsGo(true);
    toast(text(locked ? 'moved' : 'unlockedOut'));
  }
  wlPhotoActions.push({key:'lock',icon:IC.lock,label:() => text('moveIn'),
    available: it => featureOn() && it?.mine === true && !it.locked,
    run: it => move(it,true).catch(error => toast(errMessage(error)))});
  PHX.libRow({key:'locked',feat:'locked',icon:IC.lock,label:()=>text('title'),act:open});
  document.addEventListener('click', function(event) {
    if (!screen?.contains(event.target)) return;
    const node = event.target.closest('[data-wl],[data-wl-item]');
    if (!node || working) return;
    event.preventDefault();
    if (node.hasAttribute('data-wl-item')) {
      state.selected = state.items[Number(node.dataset.wlItem)];
      wlRender(); return;
    }
    const action = node.dataset.wl;
    if (action === 'retry') { open(); return; }
    if (action === 'change' || action === 'reset' || action === 'grid') {
      state.formMode = action === 'grid' ? null : action; state.selected = null;
      wlRender(); screen.querySelector('input')?.focus(); return;
    }
    work(async ticket => {
      if (action === 'lock') {
        state.selected = null; state.items = []; screen.innerHTML = lmwait();
        await api('POST','/lock');
        if (current(ticket)) open();
        return;
      }
      if (action === 'more') await nextMonth(ticket);
      if (action === 'out') { await move(state.selected,false); if (current(ticket)) await loadItems(ticket); }
      if (current(ticket)) wlRender();
    });
  }, true);
  document.addEventListener('submit', function(event) {
    if (event.target.id !== 'wlform' || !screen?.contains(event.target)) return;
    event.preventDefault();
    const mode = state.formMode || (state.status.pinConfigured === null ? 'verify' : state.status.pinConfigured === true ? 'unlock' : 'setup');
    const pin = $('wlpin')?.value, password = $('wlpass')?.value;
    const oldPin = $('wlcurrentpin')?.value, newPin = $('wlnewpin')?.value;
    if ((mode === 'reset' && !password) || (mode === 'change' && (!/^\d{6}$/.test(newPin) || (!oldPin && !password))) ||
        (mode === 'verify' && !password) ||
        ((mode === 'setup' || mode === 'unlock') && !/^\d{6}$/.test(pin))) { toast(text('wrongPin')); return; }
    work(async ticket => {
      if (mode === 'setup') await api('POST','/pin',{pinCode:pin, ...(password ? {password} : {})});
      if (mode === 'change') await api('PUT','/pin',{newPinCode:newPin, ...(oldPin ? {pinCode:oldPin} : {password})});
      if (mode === 'reset') await api('DELETE','/pin',{password});
      if (mode === 'verify') await api('POST','/unlock',{password});
      if (mode === 'unlock') await api('POST','/unlock',{pinCode:pin, ...(password ? {password} : {})});
      if (current(ticket)) open();
    });
  }, true);
  new MutationObserver(() => { if (screen && !screen.isConnected) clearPrivate(); })
    .observe($('ov'), {childList:true});
  PHX.on('change', () => { if (screen) { clearPrivate(); shut(); } });
  document.addEventListener('visibilitychange', () => {
    if (!screen) return;
    if (document.hidden) { screen.innerHTML = ''; state.selected = null; }
    else open();
  });
})();
