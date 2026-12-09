/* w-immich-tail — Immich long tail (line 2): live timeline refresh, shared-album notices in the inbox, Immich sessions,
   admin page (queues / users / libraries), sync status & log, viewer settings (prefer original, loop videos).
   Appended after the photo modules. Hooks into: chev() (SSE event photos.changed), ibsys()/ibsysgo() (inbox rows),
   phxSx() (settings pages), lwantOrig() / the viewer video 'play' listener (prefer original, loop). Strings: TXT = [en, zh, ja]. */
(function () {
  var TXT = {
    notifGroup: ['Shared albums', '共享相册', '共有アルバム'],
    notifInvite: ['Invitations to a shared album', '被邀请进共享相册', '共有アルバムへの招待'],
    notifNew: ['New photos in a shared album', '共享相册有新照片', '共有アルバムの新しい写真'],
    inboxInvite: ['You were invited to the shared album “{title}”', '你被邀请加入共享相册「{title}」', '共有アルバム「{title}」に招待されました'],
    inboxNew1: ['A new photo was added to “{title}”', '共享相册「{title}」有 1 张新照片', '共有アルバム「{title}」に新しい写真が 1 枚追加されました'],
    inboxNewN: ['{n} new photos were added to “{title}”', '共享相册「{title}」有 {n} 张新照片', '共有アルバム「{title}」に新しい写真が {n} 枚追加されました'],
    viewTitle: ['Viewing', '看图', '表示'],
    preferOrig: ['Prefer original photos', '优先看原图', 'オリジナル画像を優先'],
    preferOrigNote: ['Open the full-size original in the viewer on any network, including cellular.', '在看图页任何网络下（含蜂窝）都加载原图。', 'ビューアではモバイル回線でも常にオリジナルを読み込みます。'],
    loopVideo: ['Loop videos', '视频循环播放', '動画をループ再生'],
    loopVideoNote: ['A video in the viewer starts over when it ends. Autoplay is under Videos below.', '看图页里的视频播完后从头再播。自动播放的开关在下面的「视频」里。', '動画は再生が終わると最初から繰り返します。自動再生は下の「動画」にあります。'],
    sourceTitle: ['Photo source', '照片来源', '写真ソース'],
    syncRow: ['Sync status and log', '同步状态与日志', '同期の状態とログ'],
    sessRow: ['Immich sessions', 'Immich 登录设备', 'Immich のログイン端末'],
    admRow: ['Immich administration', 'Immich 管理', 'Immich 管理'],
    refresh: ['Refresh', '刷新', '更新'],
    loading: ['Loading…', '加载中…', '読み込み中…'],
    // sync page
    syncTitle: ['Sync status and log', '同步状态与日志', '同期の状態とログ'],
    srv: ['Photo server', '照片服务器', '写真サーバー'],
    srvOk: ['Connected', '已连接', '接続中'],
    srvDown: ['Unreachable', '连不上', '接続できません'],
    srvNone: ['Not set up', '管理员还没设置', '未設定'],
    version: ['Version', '版本', 'バージョン'],
    acct: ['Your Immich account', '你的 Immich 账号', 'Immich アカウント'],
    acctOk: ['Linked', '已绑定', '連携済み'],
    acctBad: ['Key no longer works — link again', '密钥失效，需要重新绑定', 'キーが無効です。再連携してください'],
    acctNone: ['Not linked', '未绑定', '未連携'],
    liveT: ['Live refresh', '实时刷新', 'リアルタイム更新'],
    liveOn: ['On · every {s} s', '开着 · 每 {s} 秒检查', 'オン ・ {s} 秒ごと'],
    liveOff: ['Idle (no page open)', '空闲（没有打开的页面）', '待機中（ページなし）'],
    lastCheck: ['Last check', '最近检查', '最後の確認'],
    lastChange: ['Last change picked up', '最近一次发现变化', '最後に変化を検知'],
    albumsCheck: ['Shared albums last checked', '共享相册最近检查', '共有アルバムの最終確認'],
    never: ['Never', '还没有', 'まだありません'],
    err: ['Error', '错误', 'エラー'],
    backupT: ['Phone album sync', '手机相册同步', 'スマホのアルバム同期'],
    backupNone: ['No phone has reported an album sync yet.', '还没有手机上报过相册同步。', 'アルバム同期を報告した端末はまだありません。'],
    backupDevs: ['Devices with an album sync token', '已发同步令牌的设备数', 'アルバム同期用トークンの端末数'],
    lastRun: ['Last run {t}', '最近一次 {t}', '最終実行 {t}'],
    eventsT: ['Recent activity', '最近记录', '最近のできごと'],
    eventsNone: ['Nothing yet. Changes picked up while a page is open show up here.', '还没有记录。页面打开时发现的变化会出现在这里。', 'まだありません。ページを開いている間に検知した変化がここに表示されます。'],
    evTimeline: ['Photos changed elsewhere — the timeline was refreshed', '别处的照片有增减，时间线已刷新', '他の端末で写真が増減したためタイムラインを更新しました'],
    evInvite: ['Invited to the shared album “{a}”', '被邀请进共享相册「{a}」', '共有アルバム「{a}」に招待されました'],
    evNew: ['{n} new photo(s) in “{a}”', '共享相册「{a}」有 {n} 张新照片', '「{a}」に新しい写真 {n} 枚'],
    evError: ['Could not reach Immich ({c})', '连不上 Immich（{c}）', 'Immich に接続できません（{c}）'],
    // sessions
    sessTitle: ['Immich sessions', 'Immich 登录设备', 'Immich のログイン端末'],
    sessNote: ['Devices signed in to your Immich account (Immich apps and its own website). NWEB itself is not listed here — see Account › Signed-in devices.', '登录了你 Immich 账号的设备（Immich App、Immich 自带网页）。NWEB 自己的登录设备在「账号 › 已登录设备」。', 'Immich アカウントにログインしている端末（Immich アプリや Immich の Web）です。NWEB 自体は「アカウント › ログイン中の端末」にあります。'],
    sessNone: ['No other sessions', '没有其他登录设备', '他のセッションはありません'],
    sessOut: ['Sign out', '下线', 'ログアウト'],
    sessOutDone: ['Signed out', '已下线', 'ログアウトしました'],
    sessKey: ['This Immich key cannot read sessions (missing: {m}). Unlink and link your Immich account again to grant it.', '这把 Immich 密钥读不了登录设备（缺：{m}）。请解绑后重新绑定 Immich 账号。', 'この Immich キーではセッションを読めません（不足：{m}）。Immich アカウントを再連携してください。'],
    // admin
    admTitle: ['Immich administration', 'Immich 管理', 'Immich 管理'],
    admNeed: ['Immich administrator required', '需要 Immich 管理员', 'Immich 管理者が必要です'],
    admNeedNote: ['The Immich account linked to you is not an Immich administrator, so Immich does not show this.', '你绑定的 Immich 账号不是 Immich 管理员，Immich 不给看这一块。', '連携中の Immich アカウントは管理者ではないため、この情報は表示されません。'],
    admKey: ['Key lacks permission: {m}. Unlink and link your Immich account again.', '密钥缺权限：{m}。请解绑后重新绑定 Immich 账号。', 'キーの権限が不足：{m}。Immich アカウントを再連携してください。'],
    admErr: ['Could not load this from Immich.', '从 Immich 取不到这一块。', 'Immich から取得できませんでした。'],
    queues: ['Job queues', '任务队列', 'ジョブキュー'],
    queueRow: ['{w} · {a} · {f}', '{w} · {a} · {f}', '{w} ・ {a} ・ {f}'],
    queueLegend: ['Each queue shows waiting · running · failed.', '每个队列依次显示：等待 · 运行 · 失败。', '各キューは 待機 ・ 実行 ・ 失敗 の順に表示します。'],
    queueSub: ['{w} waiting · {a} running · {f} failed', '等待 {w} · 运行 {a} · 失败 {f}', '待機 {w} ・ 実行 {a} ・ 失敗 {f}'],
    paused: ['Paused', '已暂停', '一時停止中'],
    running: ['Running', '运行中', '実行中'],
    pause: ['Pause', '暂停', '一時停止'],
    resume: ['Resume', '继续', '再開'],
    startMissing: ['Run for items not yet processed', '只处理还没处理过的', '未処理のものだけ実行'],
    rerunAll: ['Re-run on everything', '全部重跑', 'すべて再実行'],
    rerunT: ['Re-run “{n}” on everything?', '把「{n}」全部重跑？', '「{n}」をすべて再実行しますか？'],
    rerunX: ['This queues every photo again and can keep the server busy for hours. It does not delete anything.', '会把所有照片重新排队，服务器可能忙上好几个小时。不会删除任何东西。', 'すべての写真を再度キューに入れます。数時間かかる場合がありますが、何も削除されません。'],
    done: ['Done', '已完成', '完了しました'],
    users: ['Users and quota', '用户与配额', 'ユーザーと容量'],
    userAdmin: ['Admin', '管理员', '管理者'],
    quotaOf: ['{u} of {q}', '{u} / {q}', '{u} / {q}'],
    quotaNo: ['{u} (no limit)', '{u}（不限）', '{u}（無制限）'],
    libs: ['External libraries', '外部库', '外部ライブラリ'],
    libsNone: ['No external libraries', '没有外部库', '外部ライブラリはありません'],
    libRow: ['{n} items · {p} folder(s)', '{n} 项 · {p} 个文件夹', '{n} 件 ・ {p} フォルダ'],
    scan: ['Scan', '扫描', 'スキャン'],
    scanStarted: ['Scan started', '已开始扫描', 'スキャンを開始しました']
  };
  function tx(k, v) {
    var a = TXT[k] || [k, k, k], s = a[LANG === 'zh' ? 1 : LANG === 'ja' ? 2 : 0];
    if (v) for (var x in v) s = s.split('{' + x + '}').join(v[x]);
    return s;
  }
  var QN = {
    thumbnailGeneration: ['Generate thumbnails', '生成缩略图', 'サムネイル生成'], metadataExtraction: ['Extract metadata', '提取元数据', 'メタデータ抽出'],
    videoConversion: ['Transcode videos', '视频转码', '動画変換'], faceDetection: ['Detect faces', '人脸检测', '顔検出'], facialRecognition: ['Recognize faces', '人脸识别', '顔認識'],
    smartSearch: ['Smart search index', '智能搜索索引', 'スマート検索'], duplicateDetection: ['Find duplicates', '查找重复项', '重複検出'], backgroundTask: ['Background tasks', '后台任务', 'バックグラウンド処理'],
    storageTemplateMigration: ['Storage template migration', '存储模板迁移', 'ストレージテンプレート移行'], migration: ['Migration', '迁移', '移行'], search: ['Search index', '搜索索引', '検索インデックス'],
    sidecar: ['Sidecar files', '附属文件', 'サイドカー'], library: ['External libraries', '外部库', '外部ライブラリ'], notifications: ['Notifications', '通知', '通知'],
    backupDatabase: ['Database backup', '数据库备份', 'データベースバックアップ'], ocr: ['Text recognition (OCR)', '文字识别（OCR）', '文字認識（OCR）'], workflow: ['Workflows', '工作流', 'ワークフロー'],
    integrityCheck: ['Integrity check', '完整性检查', '整合性チェック'], editor: ['Editor', '编辑器', 'エディター']
  };
  function qname(n) { var a = QN[n]; return imesc(a ? a[LANG === 'zh' ? 1 : LANG === 'ja' ? 2 : 0] : n); }
  var IT = { sync: null, sess: null, adm: null };
  var live = function () { return !!(window.API && API.live && meU()); };

  /* ---- 1. live refresh: the server saw the photo library change (photos.changed over the chat SSE) ---- */
  window.itLive = function (d) {
    var T = window.TL && TL.s;
    if (!T || !TL.el || !TL.el.isConnected) return;
    if (document.visibilityState === 'visible' && T.meta === 'ok') tlLoadMeta(T, true);   /* the quiet bucket-list refresh also used when coming back to the page */
    else T.at = 0;   /* hidden: refresh as soon as the page is shown again */
  };

  /* ---- 2. inbox rows for shared-album notices ---- */
  window.itInbox = function (s) {
    if (s.kind === 'album_invite') return tx('inboxInvite', { title: imesc(s.title || '') });
    var n = +(String(s.ref || '').split('#')[1]) || 1;
    return n === 1 ? tx('inboxNew1', { title: imesc(s.title || '') }) : tx('inboxNewN', { n: n, title: imesc(s.title || '') });
  };
  window.itInboxGo = function (s) {
    var id = String(s.ref || '').split('#')[0];
    shut();
    if (window.PHX && PHX.albums && PHX.albums.open && id) PHX.albums.open(id);
  };

  /* ---- 6. viewer settings: persisted with the other photo prefs ---- */
  if (typeof PREFK !== 'undefined') ['pvorig', 'pvvloop'].forEach(function (k) { if (PREFK.indexOf(k) < 0) PREFK.push(k); });
  function prefSw(k) { return function (v) { S.set[k] = !!v; if (API.live) API.prefs.save(); }; }

  /* ---- loaders ---- */
  function loadSync() { return areq('GET', '/api/immich/sync').then(function (r) { IT.sync = r; return true; }, function (e) { IT.sync = { _err: e }; return true; }); }
  function loadSess() { return areq('GET', '/api/immich/sessions').then(function (r) { IT.sess = r; return true; }, function (e) { IT.sess = { state: 'error', _err: e }; return true; }); }
  function loadAdm() { return areq('GET', '/api/immich/admin').then(function (r) { IT.adm = r; return true; }, function (e) { IT.adm = { _err: e }; return true; }); }
  function redraw() { if ($('sx')) { sxmk(); sxdraw(0); } }
  var ro = function (t, v) { return { k: 'ro', t: t, v: v }; };
  var badge = function (cls, txt) { return '<span class="sxbd ' + cls + '">' + txt + '</span>'; };
  var when = function (iso) { var ms = iso ? Date.parse(iso) : NaN; return isNaN(ms) ? tx('never') : fpast(ms); };

  /* ---- 5. sync status and log ---- */
  function syncGroups() {
    var s = IT.sync;
    if (!s) return [{ r: [ro(tx('loading'), '')] }];
    if (s._err) return [{ r: [ro(tx('err'), imesc(errText(s._err)))] }, { r: [{ k: 'btn', t: tx('refresh'), act: function () { loadSync().then(redraw); return 0; } }] }];
    var G = [], b = s.binding || {}, w = s.watch || {};
    G.push({ t: tx('srv'), r: [
      ro(tx('srv'), !s.configured ? badge('off', tx('srvNone')) : s.server && s.server.connected ? badge('ok', tx('srvOk')) : badge('off', tx('srvDown'))),
      ro(tx('version'), imesc((s.server && s.server.version) || '—'))
    ] });
    G.push({ t: tx('acct'), r: [ro(tx('acct'), !b.bound ? tx('acctNone') : b.status === 'invalid' ? badge('off', tx('acctBad')) : badge('ok', tx('acctOk')))] });
    G.push({ t: tx('liveT'), r: [
      ro(tx('liveT'), w.live ? tx('liveOn', { s: w.intervalSec || 5 }) : tx('liveOff')),
      ro(tx('lastCheck'), when(w.lastCheckAt)),
      ro(tx('lastChange'), when(w.lastChangeAt)),
      ro(tx('albumsCheck'), when(w.albumsCheckedAt))
    ].concat(w.lastError || w.albumsError ? [ro(tx('err'), imesc(w.lastError || w.albumsError))] : []) });
    var bk = (s.backup && s.backup.reports) || [], br = bk.map(function (x) {
      var c = x.counts || {}, cs = Object.keys(c).map(function (k) { return imesc(k) + ' ' + c[k]; }).join(' · ');
      return { k: 'ro', t: imesc(x.deviceName || x.model || '—'), v: imesc([x.lastRunAt ? tx('lastRun', { t: when(typeof x.lastRunAt === 'number' ? new Date(x.lastRunAt * (x.lastRunAt < 1e12 ? 1000 : 1)).toISOString() : x.lastRunAt) }) : when(x.reportedAt), cs].filter(Boolean).join(' · ')) };
    });
    G.push({ t: tx('backupT'), r: br.length ? br.concat([ro(tx('backupDevs'), String((s.backup && s.backup.devices) || 0))]) : [ro(tx('backupNone'), '')] });
    var ev = (s.events || []).map(function (e) {
      var line = e.kind === 'timeline' ? tx('evTimeline') : e.kind === 'album_invite' ? tx('evInvite', { a: imesc(e.album || '') }) : e.kind === 'album_photos' ? tx('evNew', { n: e.count || 1, a: imesc(e.album || '') }) : tx('evError', { c: imesc(e.code || '') });
      return { k: 'ro', t: line, v: when(e.at) };
    });
    G.push({ t: tx('eventsT'), r: ev.length ? ev : [ro(tx('eventsNone'), '')] });
    G.push({ r: [{ k: 'btn', t: tx('refresh'), act: function () { loadSync().then(redraw); return 0; } }] });
    return G;
  }

  /* ---- 3. Immich sessions ---- */
  function sessGroups() {
    var s = IT.sess;
    if (!s) return [{ r: [ro(tx('loading'), '')] }];
    if (s.state === 'key') return [{ r: [], n: tx('sessKey', { m: imesc((s.missing || []).join(', ')) }) }];
    if (s.state !== 'ok') return [{ r: [ro(tx('err'), imesc(s._err ? errText(s._err) : s.code || ''))] }];
    var L = s.items || [];
    return [{
      r: L.length ? L.map(function (x) {
        var nm = [x.device, x.os].filter(Boolean).join(' · ') || 'Immich', ic = /ios|android|phone|mobile/i.test(nm) ? IC.phone : IC.monitor;   /* same row shape as Account > Signed-in devices */
        return { k: 'act', t: '<span class="sxdev">' + ic + imesc(nm) + '</span>', sub: x.updatedAt && !isNaN(Date.parse(x.updatedAt)) ? t('sx.sess.seen', { t: fpast(Date.parse(x.updatedAt)) }) : '', bt: tx('sessOut'), act: function () {
          areq('DELETE', '/api/immich/sessions/' + encodeURIComponent(x.id)).then(function () { toast(tx('sessOutDone')); return loadSess(); }, function (e) { toast(errText(e)); }).then(redraw);
        } };
      }) : [ro(tx('sessNone'), '')], n: tx('sessNote')
    }, { r: [{ k: 'btn', t: tx('refresh'), act: function () { loadSess().then(redraw); return 0; } }] }];
  }

  /* ---- 4. admin ---- */
  function admBlock(title, b, rows) {
    if (!b) return { t: title, r: [ro(tx('loading'), '')] };
    if (b.state === 'admin') return { t: title, r: [ro(tx('admNeed'), '')], n: tx('admNeedNote') };
    if (b.state === 'key') return { t: title, r: [], n: tx('admKey', { m: imesc((b.missing || []).join(', ')) }) };
    if (b.state !== 'ok') return { t: title, r: [ro(tx('err'), tx('admErr'))] };
    return { t: title, r: rows(b.items || []) };
  }
  function admGroups() {
    var a = IT.adm;
    if (!a) return [{ r: [ro(tx('loading'), '')] }];
    if (a._err) return [{ r: [ro(tx('err'), imesc(errText(a._err)))] }];
    var G = [];
    G.push(admBlock(tx('queues'), a.queues, function (L) {
      return L.map(function (q) { return { k: 'go', t: qname(q.name) + (q.paused ? ' ' + badge('off', tx('paused')) : ''), to: 'imq-' + q.name, v: tx('queueRow', { w: q.waiting, a: q.active, f: q.failed }) }; });
    }));
    if (a.queues && a.queues.state === 'ok') G[G.length - 1].n = tx('queueLegend');
    G.push(admBlock(tx('users'), a.users, function (L) {
      return L.map(function (u) {
        var used = fsize(u.usedBytes || 0);
        return { k: 'ro', t: imesc(u.name || u.email) + (u.admin ? ' ' + badge('ok', tx('userAdmin')) : ''), v: u.quotaBytes ? tx('quotaOf', { u: used, q: fsize(u.quotaBytes) }) : tx('quotaNo', { u: used }) };
      });
    }));
    G.push(admBlock(tx('libs'), a.libraries, function (L) {
      return L.length ? L.map(function (l) {
        return { k: 'act', t: imesc(l.name), sub: tx('libRow', { n: l.assets == null ? '—' : l.assets, p: l.paths }) + (l.refreshedAt ? ' · ' + when(l.refreshedAt) : ''), bt: tx('scan'), act: function () {
          areq('POST', '/api/immich/admin/libraries/' + encodeURIComponent(l.id) + '/scan', {}).then(function () { toast(tx('scanStarted')); }, function (e) { toast(errText(e)); });
        } };
      }) : [ro(tx('libsNone'), '')];
    }));
    G.push({ r: [{ k: 'btn', t: tx('refresh'), act: function () { loadAdm().then(redraw); return 0; } }] });
    return G;
  }
  function queueCmd(name, command) {
    return areq('PUT', '/api/immich/admin/queues/' + encodeURIComponent(name), { command: command }).then(function () { toast(tx('done')); return loadAdm(); }, function (e) { toast(errText(e)); }).then(redraw);
  }
  function queuePage(q) {
    return { t: qname(q.name), up: 'imadm', load: loadAdm, g: [
      { r: [ro(qname(q.name), q.paused ? badge('off', tx('paused')) : badge('ok', tx('running'))), ro(tx('queueSub', { w: q.waiting, a: q.active, f: q.failed }), '')] },
      { r: [
        ].concat(q.name === 'backgroundTask' && !q.paused ? [] : [{ k: 'btn', t: q.paused ? tx('resume') : tx('pause'), act: function () { queueCmd(q.name, q.paused ? 'resume' : 'pause'); return 0; } }]).concat([
        { k: 'btn', t: tx('startMissing'), act: function () { queueCmd(q.name, 'start'); return 0; } },
        { k: 'btn', t: tx('rerunAll'), red: 1, act: function () { ask2(tx('rerunT', { n: qname(q.name) }), tx('rerunX'), tx('rerunAll'), function () { queueCmd(q.name, 'rerun'); }); return 0; } }
      ]) }
    ] };
  }

  /* ---- hook into the settings pages ---- */
  var phxSx0 = phxSx;
  phxSx = function (P) {
    phxSx0.apply(this, arguments);
    if (!meU()) return;
    var photos = P.photos;
    if (photos) {   /* viewer: prefer original, loop videos (the tap-to-turn-page switch stays off: T-039) */
      photos.g.splice(Math.min(1, photos.g.length), 0, { t: tx('viewTitle'), r: [
        { k: 'sw', t: tx('preferOrig'), get: function () { return !!S.set.pvorig; }, set: prefSw('pvorig') },
        { k: 'sw', t: tx('loopVideo'), get: function () { return !!S.set.pvvloop; }, set: prefSw('pvvloop') }
      ], n: tx('preferOrigNote') + ' ' + tx('loopVideoNote') });
    }
    var im = P.immich;
    if (live() && photos && typeof phxImm === 'function' && phxImm()) {   /* notifications: per-kind switches, default on */
      var n = P.notif;
      if (n && n.g) n.g.push({ t: tx('notifGroup'), r: [
        { k: 'sw', t: tx('notifInvite'), get: function () { return !!upush()['push.photos.album.invite']; }, set: function (v) { upush()['push.photos.album.invite'] = v; API.settings.put({ 'push.photos.album.invite': v }); } },
        { k: 'sw', t: tx('notifNew'), get: function () { return !!upush()['push.photos.album.new']; }, set: function (v) { upush()['push.photos.album.new'] = v; API.settings.put({ 'push.photos.album.new': v }); } }
      ] });
    }
    if (!live() || !im || im.hide) return;
    var rows = [{ k: 'go', t: tx('syncRow'), to: 'imsync' }, { k: 'go', t: tx('sessRow'), to: 'imsess' }];
    if (isAdmin()) rows.push({ k: 'go', t: tx('admRow'), to: 'imadm' });
    im.g.push({ t: tx('sourceTitle'), r: rows });
    P.imsync = { t: tx('syncTitle'), up: 'immich', load: loadSync, g: syncGroups() };
    P.imsess = { t: tx('sessTitle'), up: 'immich', load: loadSess, g: sessGroups() };
    if (isAdmin()) {
      P.imadm = { t: tx('admTitle'), up: 'immich', admin: 1, load: loadAdm, g: admGroups() };
      var qs = IT.adm && IT.adm.queues && IT.adm.queues.state === 'ok' ? IT.adm.queues.items : [];
      qs.forEach(function (q) { P['imq-' + q.name] = queuePage(q); P['imq-' + q.name].admin = 1; });
    }
  };
})();
