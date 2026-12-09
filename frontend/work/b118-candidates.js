/* T-056: candidate cards.  The App gets local health candidates through the
   bridge and server assistant candidates through the normal authenticated API. */
var T056 = {
  epoch: 0,
  items: [],
  loaded: false,
  seq: 0,
  busy: false,
  opening: null,
  deep: new URLSearchParams(location.hash.slice(1)).get('candidate'),
  expiry: 0,
  notif: null,
  saving: false,
  demo: {},
  health: null,
  handled: new Set()
};
const T056DEF = {
  health: true,
  sora: true,
  upload: true,
  startMinute: 1200,
  endMinute: 1440
};
function t056Uid() {
  var u = meU();
  return u ? String(u.id) : ''
}
function t056Valid(e, u) {
  return e === T056.epoch && u === t056Uid() && !!u
}
function t056Native() {
  var n = window.NWEB_NATIVE, c = n && n.caps && n.caps.health;
  return !!(natIs() && c && +c.version >= 2 && typeof window.NWEB_NATIVE_CALL === 'function')
}

function demoPreferences() {
  return T056.demo[t056Uid()] ||= {...T056DEF }
}
async function t056NotifGet() {
  const epoch = T056.epoch, uid = t056Uid();
  const value = t056Native() ? await NWEB_NATIVE_CALL('notifications.get', {}) :
      API.live               ? await areq('GET', '/api/settings/notifications', undefined, {quiet: true}) :
                               demoPreferences();
  if (t056Valid(epoch, uid)) T056.notif = value;
  return value;
}
async function t056NotifSet(ch) {
  if (t056Native()) return NWEB_NATIVE_CALL('notifications.set', ch);
  if (API.live) return areq('PATCH', '/api/settings/notifications', ch);
  return Object.assign(demoPreferences(), ch);
}
function t056DemoServer() {
  if (new URLSearchParams(location.search).get('candidate') === 'empty' ||
      sessionStorage.getItem('nweb.demo.candidate.' + t056Uid()) === 'handled') return [];
  const uid = t056Uid() || 'u1';
  const demoTitle = t('t056.demoWebTitle');
  const demoDraft = t('t056.demoWebDraft');
  let soraWritingEnabled = false;
  try {
    const settings = typeof ins66 === 'function' ? ins66().reco : null;
    soraWritingEnabled = settings?.v?.soraWritingEnabled === true;
  } catch (_) {}
  const demoAttachments = [0, 1, 2, 3].map((i) => ({
    id: 'sora-demo-att-' + i,
    type: 'image/jpeg',
    filename: 'Sample-Park-' + (i + 1) + '.jpg',
    size: 1800000 + i * 230000,
    url: MEMD.images[i % MEMD.images.length],
    thumbnailUrl: MEMD.images[i % MEMD.images.length],
    width: i % 2 ? 1200 : 1600,
    height: i % 2 ? 1350 : 1200
  }));
  return [{
    id: 'sora-demo-1',
    title: demoTitle,
    summary: demoDraft,
    draft: demoDraft,
    ...(soraWritingEnabled ? {rephrasesRemaining: 3} : {}),
    expiresAt: Date.now() + 2 * 864e5,
    imageUrl: MEMD.images[0],
    // The prototype keeps the same post shape the live endpoint returns so
    // opening a card exercises the real composer path rather than a second
    // ad-hoc composer.
    draftPost: {
      id: 'sora-demo-post-1',
      content: '# ' + demoTitle + '\n\n' + demoDraft,
      draft: true,
      visibility: 'private',
      authorId: uid,
      author: {id: uid, displayName: 'Assistant', username: 'assistant', avatarUrl: ''},
      attachments: demoAttachments,
      mediaOrder: demoAttachments.map(a => 'o' + a.id),
      rev: 1,
      tags: [],
      can: {edit: true}
    }
  }];
}
// Draw only the aggregate supplied by the phone. The canvas stays in this page until publication.
function healthArt(card) {
  const metrics = {
    sleep_longer: ['sleepMinutes', 'min'],
    sleep_earlier: ['earlierMinutes', 'min'],
    hrv_higher: ['increasePercent', '%'],
    move_goal: ['energyKcal', 'kcal'],
    workout: ['minutes', 'min']
  };
  const [field, unit] = metrics[card.type] || [];
  const value = card.numbers?.[field];
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 320;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createLinearGradient(0, 0, 480, 320);
  gradient.addColorStop(0, '#214761');
  gradient.addColorStop(1, '#287f80');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 480, 320);
  ctx.fillStyle = '#e3faf5';
  ctx.font = '500 24px sans-serif';
  ctx.fillText(card.dataDate || '', 32, 57);
  ctx.fillStyle = 'white';
  ctx.font = 'bold 64px sans-serif';
  let metric = '✓';
  if (Number.isFinite(value)) {
    if (unit === 'min') {
      const sleeping = card.type === 'sleep_longer';
      metric = new Intl.NumberFormat(LANG, {style: 'unit', unit: sleeping ? 'hour' : 'minute', unitDisplay: 'long', maximumFractionDigits: 1}).format(sleeping ? value / 60 : value);
    } else metric = Math.round(value) + ' ' + unit;
  }
  ctx.fillText(metric, 32, 177, 416);
  ctx.font = '500 28px sans-serif';
  ctx.fillText(card.title, 32, 263, 416);
  return canvas;
}

function candidateKey(c) {
  return c.source + '|' + c.id
}
function t056Feed() {
  return S.g === 2 && ['latest', 'foryou'].includes(pkid()[5]) && !S.q
}
function t056ArmExpiry() {
  clearTimeout(T056.expiry);
  if (!T056.items.length) return;
  const end = Math.min(...T056.items.map(c => c.expiresAt));
  const remaining = Math.max(0, end - Date.now() + 1);
  // A shared draft can disappear when another participant publishes it. Keep
  // one bounded foreground refresh while the card is visible; do not poll in
  // the background, where the existing visibilitychange hook takes over.
  const delay = t056Feed() && !document.hidden ? Math.min(45_000, remaining) : remaining;
  T056.expiry = setTimeout(() => {
    t056Paint();
    if (!document.hidden) t056Load(true);
    else t056ArmExpiry()
  }, delay);
}
async function t056Load(force) {
  const uid = t056Uid(), epoch = T056.epoch;
  if (!uid || (!t056Feed() && !CP)) return;
  if (!force && T056.loaded) return;
  T056.loaded = true;
  const seq = ++T056.seq;
  const [health, server] = await Promise.allSettled([
    t056Native() ? NWEB_NATIVE_CALL('candidates.list', {}) : [],
    API.live ? areq('GET', '/api/candidates', undefined, {quiet: true}) : {candidates: t056DemoServer()}
  ]);
  if (!t056Valid(epoch, uid) || seq !== T056.seq) return;
  const local = (health.value || []).map(c => ({...c, source: 'health'}));
  const remote = (server.value?.candidates || []).map(c => ({...c, source: 'server'}));
  const choices = local.concat(remote).filter(c => c.expiresAt > Date.now() && !T056.handled.has(candidateKey(c)));
  if (T056.deep && API.live && !choices.some(c => c.id === T056.deep)) {
    try {
      const result = await areq('GET', '/api/candidates/' + encodeURIComponent(T056.deep), undefined, {quiet: true});
      const card = result && (result.candidate || result);
      if (card && card.id === T056.deep && card.expiresAt > Date.now() && !T056.handled.has('server|' + card.id)) {
        choices.unshift({...card, source: 'server'})
      }
    } catch (_) {
      // A stale notification is harmless; the normal feed remains visible.
    }
  }
  if (!t056Valid(epoch, uid) || seq !== T056.seq) return;
  const target = choices.find(c => c.id === T056.deep);
  T056.items = (target ? [target, ...choices.filter(c => c !== target)] : choices).slice(0, 2);
  for (const card of T056.items) {
    card.account = uid;
    card.epoch = epoch;
    if (card.source === 'health') {
      card.art = healthArt(card);
      card.imageUrl = card.art.toDataURL('image/png')
    }
  }
  t056Paint();
  t056ArmExpiry();
}

function t056Card(c) {
  const isSora = c.source === 'server';
  const hasRephraseLimit = isSora && Number.isInteger(c.rephrasesRemaining);
  const rephraseDisabled = T056.busy || !hasRephraseLimit || c.rephrasesRemaining <= 0;
  const summary = isSora ? (c.summary || c.draft || '') : (c.draft || '');
  const status = c.rephraseOutcome === 'fallback' ? t('t056.rephraseFallback') :
      c.rephraseOutcome === 'written' ? t('t056.rephraseWritten') : '';
  const actions = [['publish', 'send'], ['edit', 'edit']];
  if (hasRephraseLimit) actions.push(['rephrase', 'rephrase']);
  actions.push(['dismiss', 'dismiss']);
  return '<article class="t056-card" data-t056-id="' + mdesc(c.id) + '" data-t056-source="' + c.source +
      '"><div class="t056-art"><img src="' + mdesc(c.imageUrl || '') + '" alt="' + mdesc(c.title) +
      '"></div><div class="t056-copy"><small>' +
      imesc(c.source === 'health' ? t('t056.sourceHealth') : t('t056.sourceSora')) + '</small><strong class="t056-title">' +
      imesc(c.title) + '</strong><p class="t056-summary">' +
      imesc(summary) + '</p>' +
      (status ? '<small class="t056-status" role="status">' + imesc(status) + '</small>' : '') +
      (hasRephraseLimit ? '<small class="t056-limit">' +
        imesc(t('t056.rephraseRemaining', {n: c.rephrasesRemaining})) + '</small>' : '') +
      '<div class="t056-actions">' + actions.map(
          ([action, key]) => '<button type="button" data-t056-act="' + action + '"' +
              (T056.busy || action === 'rephrase' && rephraseDisabled ? ' disabled' : '') +
              '>' + t('t056.' + key) + '</button>').join('') +
      '</div></div></article>';
}

function t056RephraseErrorKey(code) {
  return {
    sora_card_limit: 't056.rephraseCardLimit',
    sora_daily_limit: 't056.rephraseDailyLimit',
    sora_busy: 't056.rephraseBusyError',
    sora_draft_edited: 't056.rephraseDraftEdited',
    sora_disabled: 't056.rephraseDisabled',
    candidate_not_found: 't056.rephraseNotFound'
  }[code] || 't056.rephraseError'
}
function t056ApplyCandidate(c, next, outcome) {
  if (!next || next.id !== c.id) return;
  // A foreground refresh can replace the row while the assistant is writing.
  c = journalFindCard(c.source, c.id) || T056.items.find(item => item.source === c.source && item.id === c.id);
  if (!c) return;
  ++T056.seq;
  Object.assign(c, next);
  t056ArmExpiry();
  if (!Object.prototype.hasOwnProperty.call(next, 'rephrasesRemaining')) delete c.rephrasesRemaining;
  if (Number.isInteger(c.rephrasesRemaining))
    c.rephrasesRemaining = Math.max(0, Math.min(3, c.rephrasesRemaining));
  c.rephraseOutcome = outcome === 'fallback' ? 'fallback' : outcome === 'written' ? 'written' : '';
  const post = t056DraftPost(c);
  if (post && typeof c.draft === 'string')
    post.content = '# ' + (c.title || '') + '\n\n' + c.draft;
}
async function t056RefreshCard(c, epoch, uid) {
  if (!API.live || !c || !t056Valid(epoch, uid)) return false;
  try {
    const result = await areq('GET', '/api/candidates/' + encodeURIComponent(c.id), undefined, {quiet: true});
    if (!t056Valid(epoch, uid)) return false;
    const latest = result && (result.candidate || result);
    if (!latest || latest.id !== c.id) return false;
    t056ApplyCandidate(c, latest, null);
    t056Paint();
    return true;
  } catch (_) {
    return false;
  }
}
async function t056Rephrase(c) {
  if (T056.busy || !c || c.source !== 'server' || !t056Valid(c.epoch, c.account) ||
      !Number.isInteger(c.rephrasesRemaining) || c.rephrasesRemaining <= 0 || c.expiresAt <= Date.now()) return;
  const epoch = T056.epoch, uid = t056Uid();
  T056.busy = true;
  t056Paint();
  try {
    let result;
    if (API.live) {
      result = await areq('POST', '/api/candidates/' + encodeURIComponent(c.id) + '/rephrase', {});
    } else {
      const n = 3 - c.rephrasesRemaining;
      result = {outcome: 'written', candidate: {
        ...c,
        title: t('t056.demoRephraseTitle' + (n + 1)),
        summary: t('t056.demoRephraseSummary' + (n + 1)),
        draft: t('t056.demoRephraseDraft' + (n + 1)),
        rephrasesRemaining: Math.max(0, c.rephrasesRemaining - 1)
      }};
    }
    if (!t056Valid(epoch, uid)) return;
    t056ApplyCandidate(c, result && (result.candidate || result), result && result.outcome);
    t056Paint();
  } catch (e) {
    if (!t056Valid(epoch, uid)) return;
    if (e.code === 'candidate_not_found') {
      T056.handled.add(candidateKey(c));
      t056Paint();
      t056Load(true);
    } else {
      await t056RefreshCard(c, epoch, uid);
      if (!t056Valid(epoch, uid)) return;
      toast(t(t056RephraseErrorKey(e.code)));
    }
  } finally {
    if (t056Valid(epoch, uid)) {
      T056.busy = false;
      t056Paint();
    }
  }
}

function t056DraftPost(c) {
  const value = c && (c.draftPost || c.post ||
      (c.draft && typeof c.draft === 'object' ? c.draft : null));
  return value && typeof value === 'object' && value.id ? value : null
}
function t056DraftId(c) {
  const post = t056DraftPost(c);
  return String(c && (c.draftPostId || c.postId || c.draftId || (post && post.id)) || '') || null
}
async function t056OpenDraft(c) {
  if (T056.busy || !c || !t056Valid(c.epoch, c.account) || c.expiresAt <= Date.now()) return;
  const epoch = T056.epoch, uid = t056Uid();
  let post;
  T056.busy = true;
  t056Paint();
  try {
    post = await t056FetchDraft(c);
    if (!t056Valid(epoch, uid)) return;
    if (typeof PD !== 'undefined' && PD.cache) PD.cache[post.id] = post;
    T056.opening = {candidate: c, post: post};
    compose(post);
  } catch (e) {
    if (t056Valid(epoch, uid) && e.code !== 'candidate_already_published') toast(t('t056.error'))
  } finally {
    if (t056Valid(epoch, uid)) {
      T056.busy = false;
      t056Paint()
    }
  }
}
async function t056FetchDraft(c) {
  const id = t056DraftId(c);
  let post = t056DraftPost(c);
  if (!post && id && API.live) {
    const result = await API.posts.getx(id);
    post = result && result.post;
  }
  if (!post || !post.id)
    throw aerr(404, 'candidate_draft_missing');
  if (c.source === 'server' && post.draft === false) {
    if (t056Valid(c.epoch, c.account)) {
      T056.handled.add(candidateKey(c));
      t056Paint();
      t056Load(true)
    }
    throw aerr(409, 'candidate_already_published');
  }
  return pnorm(post)
}
function t056ComposerBusy() {
  return !!(CP && (CP.busy || CP.edit || CP.atts.length || $('cpt')?.value.trim()))
}
async function t056PublishDraft(c) {
  if (T056.busy || !c || !t056Valid(c.epoch, c.account) || c.expiresAt <= Date.now()) return;
  if (t056ComposerBusy()) {
    toast(t('t056.finishDraft'));
    return
  }
  const epoch = T056.epoch, uid = t056Uid();
  T056.busy = true;
  t056Paint();
  try {
    const post = await t056FetchDraft(c);
    const published = API.live ? await API.posts.update(post.id, {
      draft: false,
      visibility: 'workspace',
      baseRev: Number.isSafeInteger(post.rev) ? post.rev : 1
    }) : post;
    if (!t056Valid(epoch, uid)) return;
    t056Published(c);
    if (t056Feed() && published) {
      const next = pnorm(published);
      if (!PS.items.some(p => p.id === next.id)) PS.items.unshift(next);
      draw(true)
    }
    toast(t('t056.published'))
  } catch (e) {
    if (t056Valid(epoch, uid) && e.code !== 'candidate_already_published') toast(t('t056.error'))
  } finally {
    if (t056Valid(epoch, uid)) {
      T056.busy = false;
      t056Paint()
    }
  }
}
function t056Paint() {
  T056.items = T056.items.filter(
      c => c.expiresAt > Date.now() && c.account === t056Uid() && !T056.handled.has(candidateKey(c)));
  const feed = $('view'), editor = document.querySelector('.sheet.cp header');
  for (const [id, anchor] of [
           ['t056-candidates', t056Feed() && feed], ['t056-compose', CP && !CP.edit && !CP.t056 && editor]]) {
    let el = $(id);
    if (!anchor || !T056.items.length) {
      el?.remove();
      continue
    }
    if (!el) {
      el = document.createElement('section');
      el.id = id;
      el.className = 't056-list';
      if (id === 't056-compose' && editor.closest('.sheet').matches('.cpwide, :has(#cpformat)'))
        editor.closest('.sheet').querySelector('.cpbody').prepend(el);
      else if (id === 't056-compose')
        anchor.after(el);
      else
        anchor.prepend(el)
    }
    el.setAttribute('aria-label', t('t056.title'));
    el.innerHTML = T056.items.map(t056Card).join('');
  }
  if (CP?.t056 && editor && !$('t056-preview')) {
    const img = document.createElement('img');
    img.id = 't056-preview';
    img.alt = CP.t056.title;
    img.src = CP.t056.imageUrl;
    editor.after(img);
  }
  if (T056.deep) {
    const target = [...document.querySelectorAll('#t056-candidates article')].find(
        el => el.dataset.t056Id === T056.deep);
    if (target) {
      T056.deep = null;
      target.scrollIntoView({block: 'nearest'});
    }
  }
}
async function t056Mark(c, action) {
  if (c.source === 'health') return NWEB_NATIVE_CALL('candidates.mark', {id: c.id, action});
  if (API.live)
    return areq('POST', '/api/candidates/' + encodeURIComponent(c.id) + '/mark', {action}, {quiet: true});
  sessionStorage.setItem('nweb.demo.candidate.' + t056Uid(), 'handled');
}
function t056Published(c) {
  if (!c || !t056Valid(c.epoch, c.account)) return;
  T056.handled.add(candidateKey(c));
  t056Paint();
  t056Mark(c, 'published').catch(() => { if (t056Valid(c.epoch, c.account)) toast(t('t056.markError')); })
    .finally(() => { if (t056Valid(c.epoch, c.account) && journalScope()) journalReload(); });
}
async function t056CreatePost(c, o) {
  if (!c) return API.posts.create(o);
  if (!t056Valid(c.epoch, c.account) || c.expiresAt <= Date.now()) throw aerr(409, 'candidate_expired');
  if (API.live) {
    let blob;
    if (c.art)
      blob = await new Promise(resolve => c.art.toBlob(resolve, 'image/png'));
    else {
      const response = await fetch(c.imageUrl, {credentials: 'same-origin'});
      if (!response.ok) throw aerr(502, 'candidate_image');
      blob = await response.blob()
    }
    if (!blob || !blob.type.startsWith('image/')) throw aerr(502, 'candidate_image');
    const ext = blob.type.split('/')[1].split('+')[0];
    o.candidateImage = new File([blob], 'photo.' + ext, {type: blob.type});
  } else
    o.atts = [
      {
        id: c.id,
        type: c.art ? 'image/png' : 'image/jpeg',
        filename: 'photo',
        url: c.imageUrl,
        thumbnailUrl: c.imageUrl
      },
      ...o.atts
    ];
  if (!t056Valid(c.epoch, c.account)) throw aerr(409, 'candidate_expired');
  return API.posts.create(o);
}
async function t056Act(c, action) {
  if (T056.busy || !t056Valid(c.epoch, c.account) || c.expiresAt <= Date.now()) return;
  if (action === 'rephrase') {
    await t056Rephrase(c);
    return;
  }
  // Assistant candidates point at a shared private post. Both actions enter the
  // normal editor; only the editor's publish action changes the post from a
  // draft. Never synthesize a new post from the card text for this source.
  if (c.source === 'server' && t056DraftId(c) && action !== 'dismiss') {
    if (t056ComposerBusy()) {
      toast(t('t056.finishDraft'));
      return
    }
    if (action === 'publish') await t056PublishDraft(c);
    else await t056OpenDraft(c);
    return
  }
  if (action === 'edit') {
    if (t056ComposerBusy()) {
      toast(t('t056.finishDraft'));
      return
    }
    T056.opening = c;
    compose();
    return;
  }
  T056.busy = true;
  t056Paint();
  try {
    if (action === 'dismiss') {
      await t056Mark(c, 'dismissed');
      if (t056Valid(c.epoch, c.account)) T056.handled.add(candidateKey(c))
    } else {
      const visibility = VISK[S.set.postvis ?? 1] || 'workspace';
      const post = await t056CreatePost(c, {content: c.draft, visibility, ids: [], atts: []});
      if (t056Valid(c.epoch, c.account)) {
        t056Published(c);
        if (t056Feed()) {
          PS.items.unshift(pnorm(post));
          draw(true)
        }
        toast(t('t056.published'))
      }
    }
  } catch (e) {
    if (t056Valid(c.epoch, c.account)) toast(t('t056.error'))
  } finally {
    if (t056Valid(c.epoch, c.account)) {
      T056.busy = false;
      t056Paint()
    }
  }
}
addEventListener('click', function(e) {
  const b = e.target.closest?.('[data-t056-act]');
  if (!b) return;
  const row = b.closest('article');
  const inJournal = !!row.closest('.family-journal');
  const card = inJournal ? journalFindCard(row.dataset.t056Source, row.dataset.t056Id)
      : T056.items.find(c => c.id === row.dataset.t056Id && c.source === row.dataset.t056Source);
  if (card) {
    e.preventDefault();
    e.stopPropagation();
    const action = b.dataset.t056Act;
    const request = t056Act(card, action);
    if (inJournal) {
      draw(true);
      request.then(() => {
        if (!t056Valid(card.epoch, card.account) || !journalScope()) return;
        if (action === 'dismiss' && T056.handled.has(candidateKey(card))) journalReload();
        else draw(true);
      });
    }
  }
}, true);
/* I-008: screenshot / screen-recording tidy-up card.  Same list and card styling as the
   candidate cards above; the server decides the batch, the buttons only act on that batch. */
var SHOTC = {card: null, loaded: false, busy: false, seq: 0};
// The card sits at the top of the family-record home and of the latest / for-you feeds.
function shotcShown() {
  return t056Feed() || journalScope() === 'home'
}
async function shotcLoad(force) {
  const uid = t056Uid(), epoch = T056.epoch;
  if (!uid || !shotcShown() || !API.live || (SHOTC.loaded && !force)) return;
  SHOTC.loaded = true;
  const seq = ++SHOTC.seq;
  let r;
  try {
    r = await areq('GET', '/api/photos/shotclean', undefined, {quiet: true})
  } catch (_) {
    return
  }
  if (!t056Valid(epoch, uid) || seq !== SHOTC.seq) return;
  SHOTC.card = r && r.card ? {...r.card, account: uid} : null;
  shotcPaint()
}
function shotcPaint() {
  const feed = $('view');
  let el = $('shotc-list');
  const c = SHOTC.card;
  if (!c || !feed || !shotcShown() || c.account !== t056Uid()) {
    el?.remove();
    return
  }
  if (!el) {
    el = document.createElement('section');
    el.id = 'shotc-list';
    el.className = 't056-list';
    feed.prepend(el)
  }
  el.setAttribute('aria-label', t('shotc.source'));
  const dis = SHOTC.busy ? ' disabled' : '';
  el.innerHTML = '<article class="t056-card shotc-card" data-shotc-id="' + mdesc(String(c.id)) + '"><div class="t056-art shotc-art">' +
      c.thumbs.map(u => '<img src="' + mdesc(u) + '" alt="" loading="lazy">').join('') +
      '</div><div class="t056-copy"><small>' + imesc(t('shotc.source')) + '</small><strong class="t056-title">' +
      imesc(t('shotc.title', {n: c.count})) + '</strong><p class="t056-summary">' + imesc(t('shotc.body')) +
      '</p><div class="t056-actions"><button type="button" data-shotc-act="trash"' + dis + '>' + t('shotc.trash') +
      '</button><button type="button" data-shotc-act="dismiss"' + dis + '>' + t('shotc.keep') + '</button></div></div></article>'
}
async function shotcAct(action) {
  const c = SHOTC.card, uid = t056Uid(), epoch = T056.epoch;
  if (!c || SHOTC.busy || c.account !== uid) return;
  SHOTC.busy = true;
  shotcPaint();
  try {
    const r = await areq('POST', '/api/photos/shotclean/' + encodeURIComponent(c.id) + '/' + action, {});
    if (t056Valid(epoch, uid)) {
      SHOTC.card = null;
      if (action === 'trash') toast(t('shotc.done', {n: r.trashed}))
    }
  } catch (_) {
    if (t056Valid(epoch, uid)) toast(t('shotc.error'))
  } finally {
    SHOTC.busy = false;
    if (t056Valid(epoch, uid)) shotcPaint()
  }
}
addEventListener('click', function(e) {
  const b = e.target.closest?.('[data-shotc-act]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  shotcAct(b.dataset.shotcAct)
}, true);
const candidateDrawBase = draw;
draw = function(keep) {
  const result = candidateDrawBase.apply(this, arguments);
  if (!journalScope()) journalPage = null;
  const inFeed = t056Feed();
  if (!inFeed) T056.loaded = false;
  if (!shotcShown()) SHOTC.loaded = false;
  t056Paint();
  shotcPaint();
  if (inFeed) t056Load(false);
  if (shotcShown()) shotcLoad(false)
  return result
};

function t056Clock(m) {
  m = Math.max(0, Math.min(1440, +m || 0));
  return m === 1440 ? '24:00' :
                      String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0')
}
function t056ParseClock(s) {
  var m = /^(\d{1,2}):([0-5]\d)$/.exec(String(s || '').trim());
  if (!m) return null;
  var h = +m[1], mi = +m[2];
  if (h === 24 && mi === 0) return 1440;
  if (h > 23) return null;
  return h * 60 + mi
}
async function t056NotifChange(ch) {
  if (T056.saving || !T056.notif) return;
  const epoch = T056.epoch, uid = t056Uid(), before = T056.notif;
  T056.saving = true;
  T056.notif = {...before, ...ch};
  sxmk();
  if ($('sx')) sxdraw(0);
  try {
    const value = await t056NotifSet(ch);
    if (t056Valid(epoch, uid)) {
      T056.notif = value;
      if ('sora' in ch) t056PushRefresh()
    }
  } catch (e) {
    if (t056Valid(epoch, uid)) {
      T056.notif = before;
      toast(errText(e))
    }
  } finally {
    if (t056Valid(epoch, uid)) {
      T056.saving = false;
      sxmk();
      if ($('sx')) sxdraw(0)
    }
  }
}
function candidateSettingsRows() {
  const prefs = T056.notif || T056DEF;
  const rows = ['health', 'sora', 'upload'].map(k => ({
                                                  k: 'sw',
                                                  t: t('t056.' + k),
                                                  get: () => prefs[k],
                                                  dis: () => !T056.notif || T056.saving,
                                                  set: v => t056NotifChange({[k]: v})
                                                }));
  rows.push({
    k: 'raw',
    h: () => '<div class="li t056-time-row"><span class="sxt">' + t('t056.range') +
        '</span><div class="t056-times">' +
        ['start', 'end']
            .map(
                k => '<label>' + t('t056.' + k) + '<input data-t056-time="' + k + '" aria-label="' +
                    t('t056.' + k) + '" value="' + t056Clock(prefs[k + 'Minute']) + '"' +
                    (!T056.notif || T056.saving ? ' disabled' : '') + '></label>')
            .join('<span>–</span>') +
        '</div></div>'
  });
  if (t056Native()) {
    if (T056.health?.available && !T056.health.enabled)
      rows.push({
        k: 'btn',
        t: t('t056.allowHealth'),
        act: () => {
          NWEB_NATIVE_CALL('health.authorize', {}).then(status => {
            T056.health = status;
            t056Load(true);
            sxmk();
            if ($('sx')) sxdraw(0)
          }, () => toast(t('t056.error')))
        }
      });
    if (!cfNat() || CFPUSH.st?.state !== 'on')
      rows.push({
        k: 'btn',
        t: t('t056.allowNotifications'),
        act: () => {
          NWEB_NATIVE_CALL('notifications.authorize', {}).then(r => {
            if (!r.allowed) toast(t('t056.notifyDenied'))
          }, () => toast(t('t056.error')))
        }
      });
  }
  return rows;
}
const candidateSettingsBase = sxmk;
sxmk = function() {
  const result = candidateSettingsBase.apply(this, arguments);
  const panel = SXP?.notif;
  if (!panel) return result;
  panel.g.unshift({t056: true, t: t('t056.group'), r: candidateSettingsRows()});
  const originalLoad = panel.load;
  panel.load = async function() {
    const uid = t056Uid(), epoch = T056.epoch;
    await Promise.all([
      originalLoad.apply(this, arguments), t056NotifGet(),
      t056Native() ? NWEB_NATIVE_CALL('health.status', {})
                         .then(
                             s => {
                               if (t056Valid(epoch, uid)) T056.health = s
                             },
                             noop) :
                     null
    ]);
    return true;
  };
  return result;
};

addEventListener('change', function(e) {
  var b = e.target.closest && e.target.closest('[data-t056-time]');
  if (!b) return;
  var st = t056ParseClock((document.querySelector('[data-t056-time="start"]') || {}).value),
      en = t056ParseClock((document.querySelector('[data-t056-time="end"]') || {}).value);
  if (st == null || en == null || st >= en) {
    toast(t('t056.rangeError'));
    if ($('sx')) sxdraw(0);
    return
  }
  t056NotifChange({startMinute: st, endMinute: en})
}, true);
function t056PushRefresh() {
  if (t056Native() && API.live && CFPUSH.st?.token) cfPushReg(CFPUSH.st, true)
}
async function t056Register(key, body) {
  if (t056Native()) {
    try {
      body.soraEnabled = (await t056NotifGet()).sora;
    } catch {
      // Omitting soraEnabled preserves this device's last registered preference.
    }
  }
  if (CFPUSH.regKey !== key || !meU() || !key.startsWith(meU().id + '|'))
    throw aerr(409, 'registration_changed');
  return cfReq('POST', CFPUSH.url, body);
}
const candidateAfterAuth = afterAuth;
afterAuth = function() {
  T056.epoch++;
  T056.seq++;
  T056.items = [];
  T056.handled.clear();
  T056.busy = false;
  T056.saving = false;
  T056.loaded = false;
  T056.opening = null;
  T056.health = null;
  T056.notif = null;
  clearTimeout(T056.expiry);
  if (CP?.t056) cpclose();
  if (typeof PLS !== 'undefined' && PLS.keep?.t056) plsDrop();
  return candidateAfterAuth.apply(this, arguments)
};
addEventListener('nwebnative', e => {
  if (e.detail?.type === 'candidates.changed') t056Load(true)
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) t056Load(true)
});
const candidatePushRoute = window.NWEB_PUSH_ROUTE;
window.NWEB_PUSH_ROUTE = function(path) {
  if (typeof path === 'string' && path.startsWith('/') && !path.startsWith('//')) {
    try {
      const u = new URL(path, location.origin);
      if (u.origin === location.origin) T056.deep = new URLSearchParams(u.hash.slice(1)).get('candidate')
    } catch {
    }
  }
  const ok = candidatePushRoute(path);
  if (ok && T056.deep) t056Load(true);
  return ok
};
