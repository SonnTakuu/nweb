// Public links use the current member's Immich library. Secrets live only in the open sheet.
(function () {
  const base = '/api/photos/shared-links';
  const adminPath = '/api/admin/media/share-links';
  const words = {
    links: ['Sharing links', '分享链接', '共有リンク'],
    create: ['Create link', '创建链接', 'リンクを作成'],
    options: ['Link settings', '链接设置', 'リンク設定'],
    password: ['Password', '密码', 'パスワード'],
    optional: ['Optional', '可选', '任意'],
    keepPassword: ['Leave blank to keep the password', '留空保留当前密码', '空欄で現在のパスワードを保持'],
    clearPassword: ['Remove password', '移除密码', 'パスワードを解除'],
    expiry: ['Expires', '有效期至', '有効期限'],
    forever: ['No expiration', '长期有效', '期限なし'],
    download: ['Allow downloads', '允许下载', 'ダウンロードを許可'],
    upload: ['Allow uploads', '允许上传', 'アップロードを許可'],
    metadata: ['Show metadata', '显示元数据', 'メタデータを表示'],
    slug: ['Custom link name', '自定义短名', 'カスタムリンク名'],
    name: ['Description', '说明', '説明'],
    empty: ['No sharing links', '还没有分享链接', '共有リンクはありません'],
    stop: ['Stop sharing', '停止分享', '共有を停止'],
    stopText: ['People with this link will lose access.', '持有此链接的人将无法继续访问。', 'このリンクからアクセスできなくなります。'],
    copy: ['Copy link', '复制链接', 'リンクをコピー'],
    origin: ['Public HTTPS origin', '公开 HTTPS 域名', '公開 HTTPS オリジン'],
    enabled: ['Enable public links', '启用公开分享链接', '公開リンクを有効にする'],
    gateway: ['Public sharing', '公开分享入口', '公開共有の設定'],
    proxy: ['Use a dedicated HTTPS domain whose proxy checks the NWEB sharing switch.', '请使用专用 HTTPS 域名，并让该域名的反向代理检查此开关。', 'このスイッチと連動するリバースプロキシを設定した専用 HTTPS ドメインを指定してください。'],
    expired: ['Expired', '已过期', '期限切れ'],
    album: ['Album', '相册', 'アルバム'],
    items: ['Selected items ({n})', '所选项目（{n}）', '選択した項目（{n}）'],
    ready: ['Link created', '链接已创建', 'リンクを作成しました'],
    off: ['Public sharing is turned off.', '公开分享入口已关闭。', '公開共有はオフです。'],
    badOrigin: ['Enter the public HTTPS origin.', '请输入公开 HTTPS 域名。', '公開 HTTPS オリジンを入力してください。'],
    future: ['Choose a future expiration time.', '请选择未来的到期时间。', '将来の有効期限を選んでください。']
  };
  function tr(key) { return words[key][LANG === 'ja' ? 2 : LANG === 'zh' ? 1 : 0]; }
  function canCreate() { return phxImm() && phxOk() && phxHas('sharedLinks') && !mrog(); }
  function member() { return lmuid() + '|' + (PHX.me() || '') + '|' + phxSrc(); }
  function button(label, icon, action, subtitle) {
    return '<button type="button" class="pxpr" data-wshare="' + action + '"><i class="pxcv" aria-hidden="true">' + icon +
      '</i><span>' + imesc(label) + (subtitle ? '<small>' + imesc(subtitle) + '</small>' : '') + '</span></button>';
  }
  function input(name, label, type, value, placeholder) {
    return '<label class="pxfl"><span>' + imesc(label) + '</span><input name="' + name + '" type="' + type +
      '" value="' + mdesc(value || '') + '" placeholder="' + mdesc(placeholder || '') +
      '" autocomplete="' + (type === 'password' ? 'new-password' : 'off') + '"></label>';
  }
  function toggle(name, label, value) {
    return '<div class="li"><span>' + imesc(label) + '</span><button type="button" class="sw" role="switch" name="' +
      name + '" aria-label="' + mdesc(label) + '" aria-checked="' + !!value + '"></button></div>';
  }
  function sheet(title, content) {
    const element = pxSheet(imesc(title), content);
    const account = member();
    element.dataset.wshareSheet = '1';
    return {element, active: () => element.isConnected && account === member()};
  }
  function form(content, label) {
    return '<form class="pxf">' + content + '<div class="lge lgfail" role="alert"></div><button type="submit" class="lgb">' + imesc(label) + '</button></form>';
  }
  function submit(panel, work) {
    const el = panel.element.querySelector('form');
    el.addEventListener('click', event => {
      const toggle = event.target.closest('button[role=switch]');
      if (toggle) toggle.ariaChecked = toggle.ariaChecked === 'true' ? 'false' : 'true';
    });
    el.addEventListener('submit', async event => {
      event.preventDefault();
      const save = el.querySelector('[type=submit]');
      if (!panel.active() || save.disabled) return;
      save.disabled = true;
      const error = el.querySelector('[role=alert]');
      error.textContent = '';
      try { await work(el.elements); }
      catch (e) { if (panel.active()) error.textContent = e.localMessage || errText(e); }
      finally { if (panel.active()) save.disabled = false; }
    });
  }
  function localDate(value) {
    if (!value) return '';
    const d = new Date(value);
    if (!Number.isFinite(d.getTime())) return '';
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  function edit(target, existing) {
    const model = existing || {allowDownload: true, allowUpload: false, showMetadata: false};
    const controls = input('description', tr('name'), 'text', model.description, tr('optional')) +
      input('password', tr('password'), 'password', '', tr(model.hasPassword ? 'keepPassword' : 'optional')) +
      (model.hasPassword ? toggle('clear', tr('clearPassword'), false) : '') +
      input('expiresAt', tr('expiry'), 'datetime-local', localDate(model.expiresAt), '') +
      input('slug', tr('slug'), 'text', model.slug, tr('optional')) +
      toggle('allowDownload', tr('download'), model.allowDownload) +
      toggle('allowUpload', tr('upload'), model.allowUpload) +
      toggle('showMetadata', tr('metadata'), model.showMetadata);
    const panel = sheet(tr(existing ? 'options' : 'create'), form(controls, existing ? t('common.save') : tr('create')));
    submit(panel, async fields => {
      const payload = Object.assign({}, target);
      payload.description = fields.description.value.trim() || null;
      payload.allowDownload = (fields.allowDownload.ariaChecked === 'true');
      payload.allowUpload = (fields.allowUpload.ariaChecked === 'true');
      payload.showMetadata = (fields.showMetadata.ariaChecked === 'true');
      if (!existing || (model.slug || '') !== fields.slug.value.trim()) payload.slug = fields.slug.value.trim() || null;
      if (fields.clear && (fields.clear.ariaChecked === 'true')) payload.password = null;
      else if (fields.password.value) payload.password = fields.password.value;
      if (!existing || fields.expiresAt.value !== localDate(model.expiresAt)) {
        payload.expiresAt = fields.expiresAt.value ? new Date(fields.expiresAt.value).toISOString() : null;
        if (payload.expiresAt && Date.parse(payload.expiresAt) <= Date.now()) throw {localMessage: tr('future')};
      }
      const result = await areq(existing ? 'PATCH' : 'POST', existing ? base + '/' + encodeURIComponent(existing.id) : base, payload);
      if (!panel.active()) return;
      if (!existing && target.assetIds && pxSelCur()) pxDone();
      detail(result, !existing);
    });
  }
  function linkTitle(link) {
    return link.description || link.albumName || link.slug || (link.type === 'ALBUM' ? tr('album') : tr('items').replace('{n}', String(link.assetCount || 0)));
  }
  function timeLabel(link) {
    if (!link.expiresAt) return tr('forever');
    const d = new Date(link.expiresAt);
    return (d <= new Date() ? tr('expired') : tr('expiry')) + ' · ' + d.toLocaleString(LANG);
  }
  function detail(link, created) {
    const expired = link.expiresAt && Date.parse(link.expiresAt) <= Date.now();
    const panel = sheet(created ? tr('ready') : linkTitle(link),
      (link.url && !expired ? button(tr('copy'), IC.copy, 'copy', link.url) : '') +
      (canCreate() ? button(tr('options'), IC.pencil, 'edit', timeLabel(link)) : '') +
      button(tr('stop'), IC.trash, 'stop') + button(tr('links'), IC.link, 'list'));
    panel.element.addEventListener('click', event => {
      const action = event.target.closest('[data-wshare]')?.dataset.wshare;
      if (!panel.active()) return;
      if (action === 'copy' && link.url) copyText(link.url);
      if (action === 'edit') edit({}, link);
      if (action === 'list') list();
      if (action === 'stop') ask2(tr('stop'), tr('stopText'), tr('stop'), async function () {
        if (!panel.active()) return;
        try {
          await areq('DELETE', base + '/' + encodeURIComponent(link.id));
          if (panel.active()) list();
        } catch (e) { if (panel.active()) pxFail(e); }
      });
    });
  }
  async function list() {
    if (!phxImm() || !phxOk()) return;
    const panel = sheet(tr('links'), lmwait());
    const body = panel.element.querySelector('.pxpl');
    try {
      const response = await areq('GET', base);
      if (!panel.active()) return;
      const items = response.items;
      body.innerHTML = items.length ? items.map((link, i) => button(linkTitle(link), IC.link, String(i), timeLabel(link))).join('') :
        '<div class="empty">' + IC.link + '<b>' + tr('empty') + '</b></div>';
      if (!phxHas('sharedLinks')) body.insertAdjacentHTML('afterbegin', '<p class="gn">' + tr('off') + '</p>');
      body.addEventListener('click', event => {
        const row = event.target.closest('[data-wshare]');
        if (row && panel.active()) detail(items[Number(row.dataset.wshare)], false);
      });
    } catch (e) { if (panel.active()) body.textContent = errText(e); }
  }
  async function admin() {
    if (!isAdmin()) return;
    const panel = sheet(tr('gateway'), lmwait());
    const body = panel.element.querySelector('.pxpl');
    try {
      const config = await areq('GET', adminPath);
      if (!panel.active()) return;
      body.innerHTML = form(input('publicOrigin', tr('origin'), 'url', config.publicOrigin, '') +
        toggle('enabled', tr('enabled'), config.enabled) + '<p class="pplfh">' + tr('proxy') + '</p>', t('common.save'));
      submit(panel, async fields => {
        const enabled = (fields.enabled.ariaChecked === 'true');
        const publicOrigin = fields.publicOrigin.value.trim();
        if (enabled && !publicOrigin) throw {localMessage: tr('badOrigin')};
        await areq('PUT', adminPath, {enabled, publicOrigin: publicOrigin || null});
        if (!panel.active()) return;
        pxShClose();
        await API.media.load();
        draw();
      });
    } catch (e) { if (panel.active()) body.textContent = errText(e); }
  }
  const adminPage = phxAdmPage;
  phxAdmPage = function () {
    const groups = adminPage.apply(this, arguments);
    if (phxAdm().configured) groups.push({r: [{k: 'btn', t: tr('gateway'), act: function () { admin(); return 0; }}]});
    return groups;
  };
  if ((PXQ.get('photosfeat') || '').split(',').includes('sharedLinks')) {
    PXFI.sharedLinks = true;
    PXS.featI = null;
  }
  PHX.libRow({key: 'sharedLinks', icon: IC.link, label: () => tr('links'), act: list});
  const libraryRows = phxLibRows;
  phxLibRows = function () { return libraryRows().filter(row => row.key !== 'sharedLinks' || (phxImm() && phxOk() && (API.live || phxHas('sharedLinks')))); };

  const actions = pxActs, run = pxRun;
  pxActs = function (items, ctx) {
    const rows = actions.apply(this, arguments);
    if (canCreate() && items.length && items.every(item => pxCan(item, 'share'))) rows.push({key: 'shareLink', label: tr('create'), icon: IC.link});
    return rows;
  };
  pxRun = function (key, items) {
    if (key !== 'shareLink') return run.apply(this, arguments);
    if (canCreate() && items.length) edit({type: 'INDIVIDUAL', assetIds: items.map(it => it.id)});
  };
  PHX.bulk.actions = pxActs;
  PHX.bulk.run = pxRun;
  const viewerSync = pxPvSync;
  pxPvSync = function (it) {
    viewerSync.apply(this, arguments);
    const action = document.querySelector('#pv .pbar [data-act1="share"]');
    if (!action || !phxPvOn()) return;
    const allowed = canCreate() && pxPvCan(it, 'share');
    action.style.display = allowed ? '' : 'none';
    action.dataset.wshare = 'photo';
    action.setAttribute('aria-label', tr('create'));
    action.onclick = event => {
      event.stopPropagation();
      const cur = pxPvCur();
      if (cur && canCreate() && pxPvCan(cur, 'share')) edit({type: 'INDIVIDUAL', assetIds: [cur.id]});
    };
  };
  const albumAction = pxaAct;
  pxaAct = function (key) {
    const result = albumAction.apply(this, arguments);
    const album = PHX.albums.current();
    if (key === 'more' && album && canCreate() && $('pxpl')) {
      $('pxpl').insertAdjacentHTML('beforeend', button(tr('create'), IC.link, 'album'));
      $('pxpl').querySelector('[data-wshare="album"]').onclick = () => edit({type: 'ALBUM', albumId: album.id});
    }
    return result;
  };
  let scope;
  PHX.on('change', function () {
    const next = member() + '|' + phxOk();
    if (scope !== next && document.querySelector('#pxpw[data-wshare-sheet]')) pxShClose();
    scope = next;
  });
})();
