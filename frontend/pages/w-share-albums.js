/* w-share-albums
 * Shared Immich album UI. This is an additive hook after b60/b61/b76.
 * The live API is the only data source; the feature is hidden unless the
 * backend exposes sharedAlbums or the explicit photosfeat=sharedAlbums test
 * switch is present.
 */
(function() {
var WSA = {members: null, activity: null, partners: null, map: null};
window.NWEB_SHARED_ALBUMS = WSA;
var WST = {
  sharedAlbum: {en: 'Shared album', zh: '共享相册', ja: '共有アルバム'},
  members: {en: 'Members', zh: '成员', ja: 'メンバー'},
  invite: {en: 'Invite member', zh: '邀请成员', ja: 'メンバーを招待'},
  inviteHint: {
    en: 'Choose an Immich user and a role.',
    zh: '选择要邀请的 Immich 用户和角色。',
    ja: '招待する Immich ユーザーと役割を選びます。'
  },
  inviteId: {en: 'No users available', zh: '没有可邀请的用户', ja: '招待できるユーザーはいません'},
  inviteGo: {en: 'Invite', zh: '邀请', ja: '招待'},
  role: {en: 'Role', zh: '角色', ja: '役割'},
  owner: {en: 'Owner', zh: '所有者', ja: '所有者'},
  editor: {en: 'Editor', zh: '编辑者', ja: '編集者'},
  viewer: {en: 'Viewer', zh: '查看者', ja: '閲覧者'},
  remove: {en: 'Remove', zh: '移除', ja: '削除'},
  leave: {en: 'Leave album', zh: '退出相册', ja: 'アルバムから退出'},
  leaveTitle:
      {en: 'Leave this shared album?', zh: '退出这个共享相册？', ja: 'この共有アルバムから退出しますか？'},
  leaveText: {
    en: 'You will no longer see this album.',
    zh: '退出后你将看不到这个相册。',
    ja: '退出するとこのアルバムは表示されなくなります。'
  },
  leaveDone: {en: 'Left the album', zh: '已退出相册', ja: 'アルバムから退出しました'},
  memberAdded: {en: 'Member invited', zh: '成员已邀请', ja: 'メンバーを招待しました'},
  memberUpdated: {en: 'Role updated', zh: '角色已更新', ja: '役割を更新しました'},
  memberRemoved: {en: 'Member removed', zh: '成员已移除', ja: 'メンバーを削除しました'},
  activity: {en: 'Activity', zh: '活动', ja: 'アクティビティ'},
  activityOn: {en: 'Allow likes and comments', zh: '允许点赞和评论', ja: 'いいねとコメントを許可'},
  activityHint: {
    en: 'This setting applies to this shared album.',
    zh: '此开关只对这个共享相册生效。',
    ja: 'この設定はこの共有アルバムに適用されます。'
  },
  activityDisabled: {
    en: 'Activity is off for this album.',
    zh: '此相册的活动已关闭。',
    ja: 'このアルバムのアクティビティはオフです。'
  },
  photoActivity: {en: 'Photo activity', zh: '照片活动', ja: '写真のアクティビティ'},
  likes: {en: 'Likes', zh: '点赞', ja: 'いいね'},
  comments: {en: 'Comments', zh: '评论', ja: 'コメント'},
  liked: {en: 'Liked', zh: '已赞', ja: 'いいね済み'},
  like: {en: 'Like', zh: '点赞', ja: 'いいね'},
  writeComment: {en: 'Write a comment', zh: '写评论', ja: 'コメントを書く'},
  send: {en: 'Send', zh: '发送', ja: '送信'},
  noActivity: {en: 'No activity yet', zh: '还没有活动', ja: 'まだアクティビティはありません'},
  activityDisabled: {
    en: 'Activity is off for this album.',
    zh: '此相册的活动已关闭。',
    ja: 'このアルバムのアクティビティはオフです。'
  },
  map: {en: 'Album map', zh: '相册地图', ja: 'アルバムの地図'},
  mapEmpty: {
    en: 'No geotagged photos in this album.',
    zh: '这个相册没有带位置的照片。',
    ja: 'このアルバムに位置情報付きの写真はありません。'
  },
  partners: {en: 'Partner libraries', zh: '伙伴照片库', ja: 'パートナーのライブラリ'},
  partner: {en: 'Partner', zh: '伙伴', ja: 'パートナー'},
  partnerAdd: {en: 'Add partner', zh: '添加伙伴', ja: 'パートナーを追加'},
  partnerHint: {
    en: 'Your partner can view and download your library.',
    zh: '伙伴可以查看和下载你照片库中的照片和视频。',
    ja: 'パートナーはライブラリの写真や動画を閲覧、ダウンロードできます。'
  },
  partnerId: {en: 'No users available', zh: '没有可添加的伙伴', ja: '追加できるパートナーはいません'},
  partnerEmpty: {
    en: 'No partner library connections yet.',
    zh: '还没有伙伴照片库连接。',
    ja: 'パートナーのライブラリ接続はまだありません。'
  },
  partnerMine: {en: 'Shared by you', zh: '你共享的', ja: 'あなたから共有'},
  partnerTheirs: {en: 'Shared with you', zh: '共享给你的', ja: 'あなたに共有'},
  inTimeline: {en: 'Include in timeline', zh: '并入时间线', ja: 'タイムラインに含める'},
  partnerAdded: {en: 'Partner added', zh: '伙伴已添加', ja: 'パートナーを追加しました'},
  partnerRemoved: {en: 'Partner removed', zh: '伙伴已移除', ja: 'パートナーを削除しました'},
  partnerUpdated:
      {en: 'Timeline setting updated', zh: '时间线设置已更新', ja: 'タイムライン設定を更新しました'},
  retry: {en: 'Retry', zh: '重试', ja: '再試行'},
  close: {en: 'Done', zh: '完成', ja: '完了'},
  cancel: {en: 'Cancel', zh: '取消', ja: 'キャンセル'},
  loading: {en: 'Loading…', zh: '正在加载…', ja: '読み込み中…'},
  failed: {
    en: 'Could not load this shared setting.',
    zh: '共享设置加载失败。',
    ja: '共有設定を読み込めませんでした。'
  },
  confirmRemove: {en: 'Remove this member?', zh: '移除这个成员？', ja: 'このメンバーを削除しますか？'},
  confirmPartner: {
    en: 'Remove this partner connection?',
    zh: '移除这个伙伴连接？',
    ja: 'このパートナー接続を削除しますか？'
  }
};
function tr(k, a) {
  var row = WST[k] || {}, lang = typeof LANG === 'string' ? LANG : 'en', s = row[lang] || row.en || k;
  return String(s).replace(/\{(\w+)\}/g, function(_, p) {
    return a && a[p] != null ? String(a[p]) : ''
  })
}
function txt(v) {
  return typeof imesc === 'function' ? imesc(String(v == null ? '' : v)) : String(v == null ? '' : v)
}
function attr(v) {
  return typeof mdesc === 'function' ? mdesc(String(v == null ? '' : v)) : txt(v)
}
function el(id) {
  return typeof $ === 'function' ? $(id) : document.getElementById(id)
}
function path(id, suffix) {
  return '/api/photos/albums/' + encodeURIComponent(String(id)) + (suffix || '')
}
function query(q) {
  var a = [], k;
  for (k in q || {})
    if (q[k] != null && q[k] !== '') a.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(q[k])));
  return a.length ? '?' + a.join('&') : ''
}
function album(id) {
  return typeof PXM !== 'undefined' && PXM.alb ? PXM.alb[id] || null : null
}
function me() {
  var id = typeof PHX !== 'undefined' && PHX.me ? PHX.me() : null;
  return id != null ? String(id) : ''
}
function role(a) {
  return a && a.role || 'viewer'
}
function canEdit(a) {
  return role(a) === 'owner'
}
function shared(a) {
  return !!a && (a.shared === true || Array.isArray(a.members) && a.members.length > 1)
}
function on() {
  var q = typeof PXQ !== 'undefined' && PXQ.get ? String(PXQ.get('photosfeat') || '') : '',
      explicit = q.split(',').indexOf('sharedAlbums') >= 0, im = typeof phxImm === 'function' && phxImm(),
      demo = typeof phxMode === 'function' && phxMode() === 'demo';
  return im && ((typeof phxHas === 'function' && phxHas('sharedAlbums')) || (explicit && demo))
}
function report(e) {
  if (typeof toast === 'function') toast(typeof errText === 'function' ? errText(e) : String(e || ''))
}
/* T-411：地图尺寸由 Map 容器量（--dq-map-w／--dq-map-h），变了派发 dqmapsize；这里只通知 Leaflet 重算 */
document.addEventListener('dqmapsize', function(e) {
  if (e.target && e.target.id === 'wsaMapFrame' && WSA.map && WSA.map.instance && WSA.map.instance.invalidateSize) WSA.map.instance.invalidateSize()
});
function closeSheet() {
  var x = el('wsaSheet');
  if (!x) return;
  if (WSA.members?.panel === x) WSA.members = null;
  if (WSA.activity?.panel === x) WSA.activity = null;
  x.remove();
}
function sheet(title, body, extra) {
  closeSheet();
  var x = document.createElement('div');
  x.id = 'wsaSheet';
  x.className = 'sheetwrap wsa-sheet';
  x.innerHTML = '<section class="glass sheet wsa-panel ' + (extra || '') +
      '" role="dialog" aria-modal="true" aria-labelledby="wsaTitle"><header><b id="wsaTitle">' + txt(title) +
      '</b><button type="button" data-wsa-close="1">' + txt(tr('close')) +
      '</button></header><div class="wsa-body">' + (body || '') + '</div></section>';
  el('ov').appendChild(x);
  x.addEventListener('click', function(e) {
    if (e.target === x) closeSheet()
  });
  if (typeof glassUp === 'function') glassUp();
  return x
}
function busy() {
  return '<div class="wsa-loading" role="status">' + (typeof SPIN !== 'undefined' ? SPIN : '') + '<span>' +
      txt(tr('loading')) + '</span></div>'
}
function fail(e, retry) {
  return '<div class="empty wsa-error" role="alert"><b>' + txt(tr('failed')) + '</b><span>' +
      txt(typeof errText === 'function' ? errText(e) : String(e || '')) + '</span>' +
      (retry ? '<button type="button" class="glass cap txt press" data-wsa-retry="1">' + txt(tr('retry')) +
               '</button>' :
               '') +
      '</div>'
}
function normalMembers(a) {
  return a && Array.isArray(a.members) ? a.members : []
}
function normalActivities(r) {
  return Array.isArray(r) ? r : (r && r.items) || []
}
function activityUser(x) {
  return x && x.user || {}
}

/* Real routes in src/routes/photos-albums.mjs and photos-social.mjs. */
var X = API.photosx;
X.albumDetail = X.albumDetail || function(id) {
  return areq('GET', path(id))
};
X.albumMembers = X.albumMembers || function(id) {
  return areq('GET', path(id)).then(function(a) {
    return {
      album: a, items: normalMembers(a)
    }
  })
};
X.albumMemberAdd = X.albumMemberAdd || function(id, userId, memberRole) {
  return areq('PUT', path(id, '/users'), {albumUsers: [{userId: userId, role: memberRole}]})
};
X.albumMemberRole = X.albumMemberRole || function(id, userId, memberRole) {
  return areq('PUT', path(id, '/user/' + encodeURIComponent(String(userId))), {role: memberRole})
};
X.albumMemberRemove = X.albumMemberRemove || function(id, userId) {
  return areq('DELETE', path(id, '/user/' + encodeURIComponent(String(userId))))
};
X.albumActivity = X.albumActivity || function(id) {
  return X.albumDetail(id)
};
X.albumActivitySet = X.albumActivitySet || function(id, enabled) {
  return areq('PATCH', path(id), {isActivityEnabled: !!enabled})
};
X.activities = X.activities || function(q) {
  return areq('GET', '/api/photos/activities' + query(q))
};
X.activityStatistics = X.activityStatistics || function(q) {
  return areq('GET', '/api/photos/activities/statistics' + query(q))
};
X.activityCreate = X.activityCreate || function(body) {
  return areq('POST', '/api/photos/activities', body)
};
X.activityDelete = X.activityDelete || function(id) {
  return areq('DELETE', '/api/photos/activities/' + encodeURIComponent(String(id)))
};
X.albumMapMarkers = X.albumMapMarkers || function(id) {
  return areq('GET', path(id, '/map-markers'))
};
X.users = X.users || function() {
  return areq('GET', '/api/photos/users')
};
X.partners = X.partners || function(direction) {
  return areq('GET', '/api/photos/partners' + query({direction: direction}))
};
X.partnerAdd = X.partnerAdd || function(sharedWithId) {
  return areq('POST', '/api/photos/partners', {sharedWithId: sharedWithId})
};
X.partnerSet = X.partnerSet || function(id, inTimeline) {
  return areq('PUT', '/api/photos/partners/' + encodeURIComponent(String(id)), {inTimeline: !!inTimeline})
};
X.partnerRemove = X.partnerRemove || function(id) {
  return areq('DELETE', '/api/photos/partners/' + encodeURIComponent(String(id)))
};

function menuRow(k, ic, label, red) {
  return '<button type="button" class="pxpr wsa-menu-row' + (red ? ' red' : '') + '" data-wsa="' + attr(k) +
      '"><i class="pxcv" aria-hidden="true">' + (ic || '') + '</i><span>' + txt(label) + '</span></button>'
}
function albumRows(a) {
  var s = menuRow('members', IC.users, tr('members')) + menuRow('activity', IC.msg, tr('activity')) +
      menuRow('map', IC.pplmap || IC.pinmap || IC.map, tr('map'));
  if (role(a) !== 'owner') s += menuRow('leave', IC.x, tr('leave'), true);
  return s
}
function appendRows(a) {
  var p = el('pxpw'), pane, host;
  if (!p || !a || !on()) return;
  pane = p.querySelector('.pxp');
  if (!pane || pane.querySelector('.wsa-menu-host')) return;
  host = document.createElement('div');
  host.className = 'wsa-menu-host';
  host.innerHTML = albumRows(a);
  pane.appendChild(host);
  if (typeof glassUp === 'function') glassUp()
}
function renderNonOwnerMore(v) {
  var a = typeof PXM !== 'undefined' && PXM.cur ? PXM.alb[PXM.cur] : null, head, b, actions;
  if (!on() || !shared(a) || !a || role(a) === 'owner' || !v) return;
  head = v.querySelector('.pxah');
  if (!head || head.querySelector('.wsa-nonowner-more')) return;
  b = document.createElement('button');
  b.type = 'button';
  b.className = 'glass round press pxamore wsa-nonowner-more';
  b.dataset.pxaa = 'more';
  b.setAttribute('aria-haspopup', 'dialog');
  b.setAttribute('aria-label', t('common.more'));
  b.innerHTML = IC.more;
  actions = head.querySelector('.pxab');
  if (!actions) {
    actions = document.createElement('div');
    actions.className = 'pxab';
    head.appendChild(actions)
  }
  actions.appendChild(b)
}
const albumPage = pxaPage;
pxaPage = function(view) {
  albumPage(view);
  renderNonOwnerMore(view);
};
if (typeof pxaAct === 'function') {
  var pxaAct0 = pxaAct;
  pxaAct = function(k) {
    var a = typeof PXM !== 'undefined' && PXM.cur ? PXM.alb[PXM.cur] : null;
    if (k !== 'more' || !a || !on()) return pxaAct0.apply(this, arguments);
    if (role(a) === 'owner') {
      pxaAct0.apply(this, arguments);
      appendRows(a)
    } else {
      if (typeof pxShClose === 'function') pxShClose();
      pxSheet(txt(a.name || tr('sharedAlbum')), albumRows(a));
    }
  }
}

function openMembers(a) {
  if (!a || !on()) return;
  if (typeof pxShClose === 'function') pxShClose();
  const state = WSA.members =
      {album: a, id: String(a.id), items: null, candidates: null, mode: 'list', busy: false, error: null};
  const panel = state.panel = sheet(a.name || tr('sharedAlbum'), busy(), 'wsa-members-sheet');
  Promise.all([X.albumMembers(a.id), X.users()])
      .then(
          function(r) {
            if (WSA.members !== state || !panel.isConnected) return;
            WSA.members.album = r[0].album || a;
            WSA.members.items = r[0].items || normalMembers(r[0].album || a);
            WSA.members.candidates = Array.isArray(r[1]) ? r[1] : (r[1] && r[1].items) || [];
            membersPaint()
          },
          function(e) {
            if (WSA.members === state && panel.isConnected) {
              WSA.members.error = e;
              membersPaint()
            }
          })
}
function memberRow(m, a) {
  var id = String(m.id || m.userId || ''), r = m.role || 'viewer', mine = id === me(),
      control = canEdit(a) && r !== 'owner';
  return '<div class="li wsa-member-row"><i class="wsa-avatar" aria-hidden="true">' +
      txt((Array.from(String(m.name || id))[0] || '?').toUpperCase()) + '</i><span class="sxt"><b>' +
      txt(m.name || id) + '</b>' +
      (mine ? '<small>' + txt(typeof t === 'function' ? t('posts.participants.you') : 'You') + '</small>' :
              '') +
      '</span>' +
      (control ? '<select class="wsa-role" data-wsa-role="' + attr(id) + '" aria-label="' + txt(tr('role')) +
               '"><option value="editor"' + (r === 'editor' ? ' selected' : '') + '>' + txt(tr('editor')) +
               '</option><option value="viewer"' + (r === 'viewer' ? ' selected' : '') + '>' +
               txt(tr('viewer')) + '</option></select>' :
                 '<small>' + txt(tr(r)) + '</small>') +
      (control ? '<button type="button" class="red wsa-member-remove" data-wsa-member-remove="' + attr(id) +
               '" aria-label="' + txt(tr('remove')) + '">' + (IC.x || '') + '</button>' :
                 '') +
      '</div>'
}
var membersPaint = function() {
  var s = WSA.members, e = el('wsaSheet'), a = s && s.album, body, rows;
  if (!s || !e) return;
  if (s.error) {
    e.querySelector('.wsa-body').innerHTML = fail(s.error, true);
    return
  }
  if (!s.items) {
    e.querySelector('.wsa-body').innerHTML = busy();
    return
  }
  if (s.mode === 'invite') {
    var candidates = (s.candidates || []).filter(function(u) {
      return !s.items.some(function(m) {
        return String(m.id || m.userId) === String(u.id || u.userId)
      })
    });
    body = '<form class="pxf" id="wsa-invite-form" novalidate><p class="gn">' + txt(tr('inviteHint')) +
        '</p><label class="pxfl"><span>' + txt(tr('members')) + '</span><select id="wsa-invite-id" required>' +
        (candidates.length ? candidates
                                 .map(function(u) {
                                   return '<option value="' + attr(u.id || u.userId) + '">' +
                                       txt(u.name || u.displayName || u.email || u.id) + '</option>'
                                 })
                                 .join('') :
                             '<option value="">' + txt(tr('inviteId')) + '</option>') +
        '</select></label><label class="pxfl"><span>' + txt(tr('role')) +
        '</span><select id="wsa-invite-role"><option value="editor">' + txt(tr('editor')) +
        '</option><option value="viewer">' + txt(tr('viewer')) +
        '</option></select></label><div class="wsa-form-actions"><button type="button" class="glass cap txt press" data-wsa-invite-cancel="1">' +
        txt(tr('cancel')) + '</button><button type="submit" class="lgb" ' +
        (candidates.length ? '' : 'disabled') + '>' + txt(tr('inviteGo')) + '</button></div></form>'
  } else {
    rows = s.items
               .map(function(m) {
                 return memberRow(m, a)
               })
               .join('');
    body =
        (canEdit(a) ?
             '<div class="wsa-toolbar"><button type="button" class="glass cap txt press" data-wsa-invite="1">' +
                 (IC.plus || '') + '<span>' + txt(tr('invite')) + '</span></button></div>' :
             '') +
        '<div class="grp wsa-members-list">' + (rows || '<div class="empty">' + txt(tr('members')) + '</div>') +
        '</div>'
  }
  e.querySelector('.wsa-body').innerHTML = body;
  if (typeof glassUp === 'function') glassUp()
};
function memberWrite(job, done) {
  var s = WSA.members;
  if (!s || s.busy) return;
  s.busy = true;
  job().then(
      function(r) {
        if (WSA.members !== s) return;
        s.busy = false;
        done(r);
        membersPaint()
      },
      function(e) {
        if (WSA.members === s) {
          s.busy = false;
          report(e);
          membersPaint()
        }
      })
}
function invite() {
  var s = WSA.members, id = el('wsa-invite-id') && el('wsa-invite-id').value.trim(),
      r = el('wsa-invite-role') && el('wsa-invite-role').value;
  if (!s || !id) return;
  memberWrite(
      function() {
        return X.albumMemberAdd(s.id, id, r || 'viewer')
      },
      function(res) {
        s.album = res || s.album;
        s.items = normalMembers(res || s.album);
        if (typeof PXM !== 'undefined' && PXM.alb) PXM.alb[s.id] = s.album;
        s.mode = 'list';
        if (typeof toast === 'function') toast(tr('memberAdded'))
      })
}
async function leave(a) {
  const uid = me();
  if (!uid || PXM.cur !== a.id || role(a) === 'owner') return;
  try {
    await X.albumMemberRemove(a.id, 'me');
    if (me() !== uid || PXM.cur !== a.id) return;
    PXM.lists = {};
    delete PXM.alb[a.id];
    delete PXM.items[a.id];
    pxShClose();
    pxaClose();
    toast(tr('leaveDone'));
  } catch (error) {
    if (me() === uid && PXM.cur === a.id) report(error);
  }
}

function activityRow(x) {
  var u = activityUser(x), name = u.name || u.displayName || tr('partner');
  return '<div class="li wsa-activity-row"><i class="wsa-avatar" aria-hidden="true">' +
      txt((Array.from(String(name))[0] || '?').toUpperCase()) + '</i><span class="sxt"><b>' + txt(name) +
      '</b>' +
      (x.type === 'like' ? '<small>' + txt(tr('liked')) + '</small>' :
                           '<small>' + txt(x.comment || '') + '</small>') +
      '</span>' + (x.type === 'like' ? IC.heart : '') + '</div>'
}
function activityPaint() {
  var s = WSA.activity, e = el('wsaSheet'), stats = s && s.stats || {likes: 0, comments: 0},
      items = s && (s.items || []).map(activityRow).join('');
  if (!s || !e) return;
  if (s.error) {
    e.querySelector('.wsa-body').innerHTML = fail(s.error, true);
    return
  }
  var h = (canEdit(s.album) ?
               '<button type="button" class="li wsa-setting-row" role="switch" data-wsa-activity-toggle="1" aria-checked="' +
                   (!!s.enabled) + '"><span class="sxt"><b>' + txt(tr('activityOn')) + '</b></span><i class="sw" aria-hidden="true"></i></button>' :
               '') +
      (!s.enabled ? '<div class="gn">' + txt(tr('activityDisabled')) + '</div>' :
                    '<div class="wsa-stat-row"><span>' + IC.heart + ' ' + txt(tr('likes')) + ' <b>' +
               (+stats.likes || 0) + '</b></span><span>' + IC.msg + ' ' + txt(tr('comments')) + ' <b>' +
               (+stats.comments || 0) +
               '</b></span><button type="button" class="glass cap txt press" data-wsa-activity-like="1" aria-pressed="' +
               !!s.like + '">' + IC.heart + '<span>' + txt(s.like ? tr('liked') : tr('like')) +
               '</span></button></div>') +
      '<div class="grp wsa-activity-list">' +
      (items || '<div class="empty">' + txt(tr('noActivity')) + '</div>') + '</div>' +
      (s.enabled ?
           '<form id="wsa-comment-form" class="pxf"><label class="pxfl"><span>' + txt(tr('writeComment')) +
               '</span><textarea id="wsa-comment" maxlength="10000" rows="2" placeholder="' +
               attr(tr('writeComment')) + '"></textarea></label><button type="submit" class="lgb">' +
               txt(tr('send')) + '</button></form>' :
           '');
  e.querySelector('.wsa-body').innerHTML = h;
  var b = e.querySelector('[data-wsa-activity-toggle]');
  if (b) b.querySelector('.sw').setAttribute('aria-checked', !!s.enabled);
  if (typeof glassUp === 'function') glassUp()
}
function openActivity(kind, id, albumId) {
  if (!on() || !albumId) return;
  if (typeof pxShClose === 'function') pxShClose();
  var a = album(albumId);
  if (!a || (kind === 'photo' && !shared(a))) return;
  const state = WSA.activity = {
    kind: kind,
    id: String(id),
    albumId: String(albumId),
    album: a,
    items: null,
    stats: null,
    like: null,
    error: null,
    busy: false
  };
  const panel = state.panel = sheet(kind === 'album' ? (a.name || tr('sharedAlbum')) : tr('photoActivity'), busy(), 'wsa-activity-sheet');
  Promise
      .all([
        X.albumDetail(albumId), X.activities({
          albumId: albumId,
          assetId: kind === 'photo' ? id : undefined,
          level: kind === 'photo' ? 'asset' : 'album'
        }),
        X.activityStatistics({albumId: albumId, assetId: kind === 'photo' ? id : undefined})
      ])
      .then(
          function(r) {
            if (WSA.activity === state && panel.isConnected) {
              var items = normalActivities(r[1]);
              WSA.activity.album = r[0];
              WSA.activity.enabled = r[0].isActivityEnabled === true;
              WSA.activity.items = items;
              WSA.activity.stats = r[2];
              WSA.activity.like = items.filter(function(x) {
                return x.type === 'like' && String((x.user || {}).id) === me()
              })[0] ||
                  null;
              activityPaint()
            }
          },
          function(e) {
            if (WSA.activity === state && panel.isConnected) {
              WSA.activity.error = e;
              activityPaint()
            }
          })
}
function activityWrite(job) {
  var s = WSA.activity;
  if (!s || s.busy) return;
  s.busy = true;
  job().then(
      function() {
        if (WSA.activity !== s) return;
        s.busy = false;
        openActivity(s.kind, s.id, s.albumId)
      },
      function(e) {
        if (WSA.activity === s) {
          s.busy = false;
          report(e);
          activityPaint()
        }
      })
}
function activityToggle() {
  var s = WSA.activity;
  if (s)
    activityWrite(function() {
      return X.albumActivitySet(s.albumId, !s.enabled)
    })
}
function activityLike() {
  var s = WSA.activity;
  if (!s || !s.enabled) return;
  if (s.like)
    activityWrite(function() {
      return X.activityDelete(s.like.id)
    });
  else
    activityWrite(function() {
      return X.activityCreate(
          {albumId: s.albumId, assetId: s.kind === 'photo' ? s.id : undefined, type: 'like'})
    })
}
function activityComment() {
  var s = WSA.activity, v = el('wsa-comment'), comment = v && v.value.trim();
  if (!s || !s.enabled || !comment) return;
  activityWrite(function() {
    return X.activityCreate(
        {albumId: s.albumId, assetId: s.kind === 'photo' ? s.id : undefined, type: 'comment', comment: comment})
  })
}

function mapItems(r) {
  return (Array.isArray(r) ? r : (r && r.items) || [])
      .map(function(x) {
        return {
          id: x.id, lat: +x.lat, lng: +(x.lng != null ? x.lng : x.lon), city: x.city || null
        }
      })
      .filter(function(x) {
        return isFinite(x.lat) && isFinite(x.lng)
      })
}
function mapPaint(s) {
  var c = el('wsaMapCanvas'), status = el('wsaMapStatus');
  if (!c) return;
  if (s.error) {
    status.innerHTML = fail(s.error, true);
    return
  }
  if (!s.items) {
    status.innerHTML = busy();
    return
  }
  if (!s.items.length) {
    status.innerHTML = '<div class="empty">' + (IC.pinmap || '') + '<b>' + txt(tr('mapEmpty')) + '</b></div>';
    return
  }
  status.innerHTML = '<span class="glass cap txt wsa-map-count">' + s.items.length + '</span>';
  gmap(c, {
    lat: s.items[0].lat,
    lng: s.items[0].lng,
    zoom: 10,
    zoomBtns: typeof lpwide === 'function' ? lpwide() : true
  })
      .then(
          function(m) {
            if (WSA.map !== s || !m || typeof LF === 'undefined') return;
            s.instance = m;
            s.items.forEach(function(p) {
              var k = LF.marker([p.lat, p.lng], {
                          icon: gdot('other', false),
                          keyboard: true,
                          title: p.city || tr('map')
                        }).addTo(m);
              k.on('click', function() {
                mapPhoto(s, p.id)
              })
            });
            if (s.items.length > 1 && m.fitBounds)
              m.fitBounds(
                  s.items.map(function(p) {
                    return [p.lat, p.lng]
                  }),
                  {padding: [28, 28], maxZoom: 14})
          },
          function(e) {
            if (WSA.map === s) {
              s.error = e;
              mapPaint(s)
            }
          })
}
function openMap(a, keep) {
  if (!a || !on()) return;
  if (typeof pxShClose === 'function') pxShClose();
  var s = keep && WSA.map && WSA.map.id === String(a.id) ?
      WSA.map :
      {id: String(a.id), album: a, items: null, error: null};
  WSA.map = s;
  ov('<section class="pg wsa-map-page" aria-label="' + attr(tr('map')) + '">' +
     ptop(txt(a.name || tr('map')), '') +
     '<div class="wsa-map-frame" id="wsaMapFrame" data-c="Map"><div id="wsaMapCanvas" class="wsa-map-canvas" data-map-host role="application" aria-label="' +
     attr(tr('map')) + '"></div><s data-c="Overlay" data-align="fill" class="wsa-map-ov"><div id="wsaMapStatus" class="wsa-map-status" data-slot="c"></div></s></div></section>');
  if (!keep || !s.items)
    X.albumMapMarkers(a.id).then(
        function(r) {
          if (WSA.map === s) {
            s.items = mapItems(r);
            mapPaint(s)
          }
        },
        function(e) {
          if (WSA.map === s) {
            s.error = e;
            mapPaint(s)
          }
        });
  else
    mapPaint(s)
}
function mapPhoto(s, id) {
  var L = typeof PXM !== 'undefined' && PXM.items && PXM.items[s.id] ? PXM.items[s.id].filter(function(x) {
    return x && String(x.id) === String(id)
  }) :
                                                                       [];
  var open = function(items) {
    if (!items.length) return;
    PV.lv = {items: items, L: null, px: 1};
    viewer(0, [0]);
    OV.after = function() {
      if (WSA.map === s) openMap(s.album, true)
    }
  };
  if (L.length)
    open(L);
  else if (API.photos && API.photos.get)
    API.photos.get(id).then(function(d) {
      open([lmput(d)])
    }, report)
}

function partnerList(direction) {
  return X.partners(direction)
}
function partnerRow(x, direction) {
  const id = attr(x.id);
  const name = txt(x.name || x.id);
  const control = direction === 'with'
      ? '<span>' + txt(tr('inTimeline')) + '</span><button type="button" class="sw" role="switch" data-wsa-partner-toggle="' +
          id + '" aria-label="' + txt(tr('inTimeline')) + '" aria-checked="' + !!x.inTimeline + '"></button>'
      : '<button type="button" class="red wsa-member-remove" data-wsa-partner-remove="' + id +
          '" aria-label="' + txt(tr('remove')) + '">' + IC.x + '</button>';
  return '<div class="li wsa-partner-row"><i class="wsa-avatar" aria-hidden="true">' +
      txt(Array.from(x.name || x.id)[0].toUpperCase()) + '</i><span class="sxt"><b>' + name + '</b></span>' + control + '</div>';
}
function partnerPaint(override) {
  var s = WSA.partners, e = el('wsaPartnerBody'), h = '';
  if (!e || !s) return;
  if (override) {
    e.innerHTML = override;
    return
  }
  if (s.error) {
    e.innerHTML = fail(s.error, true);
    return
  }
  if ((s.by || []).length)
    h += '<h2 class="gt">' + txt(tr('partnerMine')) + '</h2>' +
        s.by.map(function(x) {
              return partnerRow(x, 'by')
            })
            .join('');
  if ((s.with || []).length)
    h += '<h2 class="gt">' + txt(tr('partnerTheirs')) + '</h2>' +
        s.with
            .map(function(x) {
              return partnerRow(x, 'with')
            })
            .join('');
  e.innerHTML = '<p class="gn">' + txt(tr('partnerHint')) + '</p><div class="grp wsa-partner-list">' +
      (h || '<div class="empty">' + txt(tr('partnerEmpty')) + '</div>') + '</div>'
}
function partnerLoad() {
  var s = WSA.partners;
  partnerPaint(busy());
  Promise.all([partnerList('shared-by'), partnerList('shared-with'), X.users()])
      .then(
          function(r) {
            if (WSA.partners !== s) return;
            s.by = Array.isArray(r[0]) ? r[0] : [];
            s.with = Array.isArray(r[1]) ? r[1] : [];
            s.candidates = Array.isArray(r[2]) ? r[2] : (r[2] && r[2].items) || [];
            partnerPaint()
          },
          function(e) {
            if (WSA.partners === s) {
              s.error = e;
              partnerPaint()
            }
          })
}
function openPartners() {
  if (!on()) return;
  if (typeof pxShClose === 'function') pxShClose();
  WSA.partners = {by: null, with: null, candidates: null, error: null, busy: false};
  ov('<section class="pg wsa-partner-page" aria-label="' + attr(tr('partners')) + '"><div class="wsa-ns" data-c="NavigationStack" data-covers="tabbar">' +
     ptop(
         txt(tr('partners')),
         '<button type="button" class="glass cap txt press" data-wsa-partner-invite="1">' + (IC.plus || '') +
             '<span>' + txt(tr('partnerAdd')) + '</span></button>') +
     '<div id="wsaPartnerBody" data-c="ScrollView"></div></div></section>');
  partnerLoad()
}
function partnerInvite() {
  var s = WSA.partners || {}, used = (s.by || []).concat([{id: me()}]),
      candidates = (s.candidates || []).filter(function(u) {
        return !used.some(function(x) {
          return String(x.id) === String(u.id || u.userId)
        })
      });
  sheet(
      tr('partnerAdd'),
      '<form class="pxf" id="wsa-partner-form"><p class="gn">' + txt(tr('partnerHint')) +
          '</p><label class="pxfl"><span>' + txt(tr('partner')) +
          '</span><select id="wsa-partner-id" required>' +
          (candidates.length ? candidates
                                   .map(function(u) {
                                     return '<option value="' + attr(u.id || u.userId) + '">' +
                                         txt(u.name || u.displayName || u.email || u.id) + '</option>'
                                   })
                                   .join('') :
                               '<option value="">' + txt(tr('partnerId')) + '</option>') +
          '</select></label><div class="wsa-form-actions"><button type="button" class="glass cap txt press" data-wsa-close="1">' +
          txt(tr('cancel')) + '</button><button type="submit" class="lgb" ' +
          (candidates.length ? '' : 'disabled') + '>' + txt(tr('partnerAdd')) + '</button></div></form>',
      'wsa-partner-invite-sheet')
}
function partnerWrite(job, done) {
  var s = WSA.partners;
  if (!s || s.busy) return;
  s.busy = true;
  job().then(
      function(r) {
        if (WSA.partners !== s) return;
        s.busy = false;
        done(r);
        partnerLoad()
      },
      function(e) {
        if (WSA.partners === s) {
          s.busy = false;
          report(e);
          partnerPaint()
        }
      })
}
function partnerAdd() {
  var v = el('wsa-partner-id'), id = v && v.value.trim();
  if (!id) return;
  partnerWrite(
      function() {
        return X.partnerAdd(id)
      },
      function() {
        closeSheet();
        if (typeof toast === 'function') toast(tr('partnerAdded'))
      })
}
function partnerToggle(id) {
  var s = WSA.partners, x = (s.with || []).filter(function(y) {
    return String(y.id) === String(id)
  })[0];
  if (x)
    partnerWrite(
        function() {
          return X.partnerSet(id, !x.inTimeline)
        },
        function() {
          if (typeof toast === 'function') toast(tr('partnerUpdated'))
        })
}
function partnerRemove(id) {
  partnerWrite(
      function() {
        return X.partnerRemove(id)
      },
      function() {
        if (typeof toast === 'function') toast(tr('partnerRemoved'))
      })
}

if (typeof shut === 'function') {
  var shut0 = shut;
  shut = function() {
    if (WSA.map && WSA.map.instance && typeof pmKill === 'function') {
      pmKill(WSA.map.instance);
      WSA.map.instance = null
    }
    return shut0.apply(this, arguments)
  }
}
if (typeof phxPv === 'function') {
  var pv0 = phxPv;
  phxPv = function(it) {
    pv0(it);
    var p = el('pv'), bar = p && p.querySelector('.pbar');
    if (!on() || !PXM.cur || !shared(PXM.alb[PXM.cur]) || !bar || !phxPvOn()) return;
    if (!bar.querySelector('[data-wsa-photo-activity]')) {
      var b = document.createElement('button');
      b.type = 'button';
      b.dataset.wsaPhotoActivity = '1';
      b.setAttribute('aria-label', tr('photoActivity'));
      b.innerHTML = IC.msg || '';
      bar.appendChild(b)
    }
  }
}
if (typeof PHX !== 'undefined' && PHX.libRow) {
  PHX.libRow({
    key: 'partners',
    feat: 'partners',
    icon: IC.users,
    label: function() {
      return tr('partners')
    },
    act: openPartners
  });
  (function() {
    var rows = phxLibRows;
    phxLibRows = function() {
      return rows().filter(function(r) {
        return r.key !== 'partners' || on()
      })
    }
  })()
}
if (typeof PHX !== 'undefined' && PHX.on) {
  PHX.on('change', function() {
    closeSheet();
    if (el('wsaPartnerBody') || el('wsaMapCanvas')) shut();
    WSA.members = WSA.activity = WSA.partners = WSA.map = null
  });

}

document.addEventListener('click', function(e) {
  var b = e.target.closest && e.target.closest('button');
  if (!b) return;
  if (b.dataset.wsaClose) {
    e.preventDefault();
    e.stopPropagation();
    closeSheet();
    return
  }
  if (b.dataset.wsa === 'members') {
    e.preventDefault();
    e.stopPropagation();
    openMembers(PXM.alb[PXM.cur]);
    return
  }
  if (b.dataset.wsa === 'activity') {
    e.preventDefault();
    e.stopPropagation();
    openActivity('album', PXM.cur, PXM.cur);
    return
  }
  if (b.dataset.wsa === 'map') {
    e.preventDefault();
    e.stopPropagation();
    openMap(PXM.alb[PXM.cur]);
    return
  }
  if (b.dataset.wsa === 'leave') {
    e.preventDefault();
    e.stopPropagation();
    var a = PXM.alb[PXM.cur];
    if (a) ask2(tr('leaveTitle'), tr('leaveText'), tr('leave'), () => leave(a));
    return
  }
  if (b.dataset.wsaPhotoActivity) {
    e.preventDefault();
    e.stopPropagation();
    var it = typeof pxPvCur === 'function' ? pxPvCur() : null;
    if (it && PXM.cur) openActivity('photo', it.id, PXM.cur);
    return
  }
  if (b.dataset.wsaInvite) {
    e.preventDefault();
    e.stopPropagation();
    if (WSA.members) {
      WSA.members.mode = 'invite';
      membersPaint()
    }
    return
  }
  if (b.dataset.wsaInviteCancel) {
    e.preventDefault();
    e.stopPropagation();
    if (WSA.members) {
      WSA.members.mode = 'list';
      membersPaint()
    }
    return
  }
  if (b.dataset.wsaMemberRemove) {
    e.preventDefault();
    e.stopPropagation();
    var mid = b.dataset.wsaMemberRemove;
    ask2(tr('confirmRemove'), '', tr('remove'), function() {
      var s = WSA.members;
      if (s)
        memberWrite(
            function() {
              return X.albumMemberRemove(s.id, mid)
            },
            function(r) {
              s.items = normalMembers(r).length ? normalMembers(r) : s.items.filter(function(m) {
                return String(m.id || m.userId) !== String(mid)
              });
              if (typeof toast === 'function') toast(tr('memberRemoved'))
            })
    });
    return
  }
  if (b.dataset.wsaActivityToggle) {
    e.preventDefault();
    e.stopPropagation();
    activityToggle();
    return
  }
  if (b.dataset.wsaActivityLike) {
    e.preventDefault();
    e.stopPropagation();
    activityLike();
    return
  }
  if (b.dataset.wsaPartnerInvite) {
    e.preventDefault();
    e.stopPropagation();
    partnerInvite();
    return
  }
  if (b.dataset.wsaPartnerToggle) {
    e.preventDefault();
    e.stopPropagation();
    partnerToggle(b.dataset.wsaPartnerToggle);
    return
  }
  if (b.dataset.wsaPartnerRemove) {
    e.preventDefault();
    e.stopPropagation();
    var pid = b.dataset.wsaPartnerRemove;
    ask2(tr('confirmPartner'), '', tr('remove'), function() {
      partnerRemove(pid)
    });
    return
  }
  if (b.dataset.wsaRetry) {
    e.preventDefault();
    e.stopPropagation();
    if (WSA.members)
      openMembers(WSA.members.album);
    else if (WSA.activity)
      openActivity(WSA.activity.kind, WSA.activity.id, WSA.activity.albumId);
    else if (WSA.map)
      openMap(WSA.map.album);
    else if (WSA.partners)
      partnerLoad()
  }
}, true);
document.addEventListener('change', function(e) {
  var t = e.target;
  if (t && t.dataset && t.dataset.wsaRole) {
    var s = WSA.members, id = t.dataset.wsaRole, r = t.value;
    if (s)
      memberWrite(
          function() {
            return X.albumMemberRole(s.id, id, r)
          },
          function() {
            s.items.forEach(function(m) {
              if (String(m.id || m.userId) === String(id)) m.role = r
            });
            if (typeof toast === 'function') toast(tr('memberUpdated'))
          })
  }
}, true);
document.addEventListener('submit', function(e) {
  if (e.target.id === 'wsa-invite-form') {
    e.preventDefault();
    e.stopPropagation();
    invite();
    return
  }
  if (e.target.id === 'wsa-comment-form') {
    e.preventDefault();
    e.stopPropagation();
    activityComment();
    return
  }
  if (e.target.id === 'wsa-partner-form') {
    e.preventDefault();
    e.stopPropagation();
    partnerAdd()
  }
}, true);
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape' && el('wsaSheet')) {
    e.stopPropagation();
    closeSheet()
  }
}, true);
})();
