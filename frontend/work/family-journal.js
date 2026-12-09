// The journal reads existing posts and assistant cards. Health summaries belong to the native session.
let journalPage = null; // current scope's page; journalPages keeps one per scope so tab switches restore it.
let journalPages = {};
let journalShown = null;
let journalPainted = new WeakMap();
let journalVisit = null;
let journalResume = performance.getEntriesByType('navigation')[0]?.type === 'reload';
function isJournalTab(tab) {
  return tab === 'home' || tab === 'journal';
}
function journalScope() {
  const tab = S.g === 2 && pkid()[5];
  return isJournalTab(tab) && meU() ? tab : null;
}
function journalReset() {
  journalPage = null;
  journalPages = {};
  journalShown = null;
  journalVisit = null;
  document.getElementById('journal-mood')?.remove();
}
function journalVisitSync() {
  if (journalScope() === 'home') {
    const uid = t056Uid();
    if (journalVisit?.uid === uid) return;
    const key = 'nweb.journal.visit.' + uid;
    let seed = Date.now() % 1000000000;
    try {
      const active = journalResume && sessionStorage.getItem(key);
      if (active) seed = Number(active);
      else {
        const previous = localStorage.getItem(key);
        if (previous !== null) seed = (Number(previous) + 1) % 1000000000;
        localStorage.setItem(key, seed);
        sessionStorage.setItem(key, seed);
      }
    } catch (_) {} // Storage can be unavailable in an embedded browser.
    journalVisit = {uid, seed, mode:'recommend'};
    journalPages = {};
    journalPage = null;
    journalResume = false;
  } else if (meU()) {
    // Keep the visit (seed and mode) while the member browses their own journal so Home comes back unchanged.
    journalResume = false;
  }
}
function journalCurrent(page) {
  return journalPages[page.scope] === page && t056Valid(page.epoch, page.uid);
}
// Reload in place: the stale page stays on screen, every page already loaded is fetched again, then swapped in at once.
function journalReload() {
  const page = journalPages[journalScope()];
  if (page && journalCurrent(page)) journalLoad(page, false);
  else if (journalScope()) { journalPage = null; draw(true); }
}
function journalUpdatePost(post) {
  for (const page of Object.values(journalPages)) {
    for (const row of [...page.rows, ...page.memories]) {
      if (row.post?.id === post.id) row.post = pnorm(post);
    }
  }
}
function journalRemovePost(id) {
  for (const page of Object.values(journalPages)) {
    page.rows = page.rows.filter(row => row.post?.id !== id);
    page.memories = page.memories.filter(row => row.post.id !== id);
  }
}
async function journalDemoRows(scope) {
  const uid = t056Uid();
  const {items} = await API.posts.list('latest');
  const rows = items.filter(p => scope === 'home' || String(p.authorId) === uid)
    .map(post => ({type: post.draft ? 'draft' : 'post', kind: post.draft ? 'mood' : 'diary',
      at: Date.parse(post.displayTime || post.createdAt), post}));
  for (const card of t056DemoServer()) rows.push({type: 'candidate', kind: 'outing', at: Date.now() - 3600000,
    state: 'active', candidate: card});
  return {items: rows, nextCursor: null};
}
function journalCandidate(row, source, page) {
  const c = row.candidate;
  c.source = source;
  c.account = page.uid;
  c.epoch = page.epoch;
  if (source === 'health') {
    c.art = healthArt(c);
    c.imageUrl = c.art.toDataURL('image/png');
  }
  return row;
}
function journalFeed(page, cursor) {
  const params = new URLSearchParams({scope: page.scope});
  if (cursor) params.set('cursor', cursor);
  else if (page.scope === 'home') params.set('memorySeed', journalVisit.seed);
  return API.live ? areq('GET', '/api/journal?' + params) : journalDemoRows(page.scope);
}
// more=true appends the next page. Otherwise it (re)loads the first page plus as many pages as were already shown.
async function journalLoad(page, more) {
  if (page.busy) { if (!more) page.again = true; return; }
  const refresh = !more && page.loaded;
  page.busy = true;
  page.syncing = refresh;
  page.error = null;
  const getLocal = !more && t056Native();
  const remoteJob = (async () => {
    if (more) return [await journalFeed(page, page.next)];
    const out = [await journalFeed(page, null)];
    while (out.length < page.pages && out.at(-1).nextCursor) out.push(await journalFeed(page, out.at(-1).nextCursor));
    return out;
  })();
  const [remote, local] = await Promise.allSettled([remoteJob, getLocal ? NWEB_NATIVE_CALL('candidates.list', {}) : []]);
  if (!journalCurrent(page)) return;
  page.busy = false;
  page.syncing = false;
  if (remote.status === 'fulfilled') {
    const chunks = remote.value, last = chunks.at(-1);
    if (!more) page.memories = (chunks[0].memories || []).map(row => ({...row, post:pnorm(row.post)}));
    // Both views edit the same post; keep the memory's identity when it appears in the timeline.
    const memoryPosts = new Map(page.memories.map(({post}) => [post.id, post]));
    const rows = chunks.flatMap(chunk => chunk.items).map(row => {
      if (row.post) row.post = memoryPosts.get(row.post.id) || pnorm(row.post);
      if (row.candidate) journalCandidate(row, 'server', page);
      return row;
    });
    page.rows = more ? page.rows.concat(rows) : rows;
    page.next = last.nextCursor;
    page.pages = more ? page.pages + 1 : chunks.length;
    page.loaded = true;
  } else if (!refresh) page.error = remote.reason; // A failed background refresh keeps the stale rows instead of blanking them.
  if (getLocal && local.status === 'fulfilled') {
    page.local = local.value.filter(c => c.expiresAt > Date.now()).map(c =>
      journalCandidate({type:'candidate', kind:'health', state:'active', at:new Date(c.dataDate + 'T00:00:00').getTime(), candidate:c}, 'health', page));
  }
  if (getLocal) page.localError = local.status === 'rejected' && !page.local.length ? local.reason : null;
  const again = page.again;
  page.again = false;
  if (page.scope === journalScope()) draw(true);
  if (again) journalLoad(page, false);
}
function journalFindCard(source, id) {
  const page = journalPages[journalScope()];
  if (!page || !journalCurrent(page)) return null;
  return [...page.local, ...page.rows].find(row =>
    row.candidate?.source === source && row.candidate.id === id)?.candidate;
}
function journalReadRow(row) {
  const label = t('journal.' + row.kind);
  if (row.candidate) {
    const c = row.candidate;
    if (row.state === 'active' && c.expiresAt > Date.now()) return t056Card(c);
    const state = row.state === 'dismissed' ? 'dismissed' : 'expired';
    return '<article class="post journal-entry"><small>' + imesc(label) + ' · ' + t('journal.' + state) +
      '</small><strong>' + imesc(c.title) + '</strong><p>' + imesc(c.draft || c.summary) + '</p></article>';
  }
  const p = row.post;
  if (row.type === 'draft') {
    return '<button class="post journal-entry" data-journal-draft="' + mdesc(p.id) + '"><small>' +
      imesc(label) + ' · ' + t('journal.draft') + '</small><p>' + imesc(p.content) + '</p></button>';
  }
  return pcard(p, false);
}
function journalRecommended(items, page) {
  const memories = page.memories;
  const lifted = new Set(memories.map(row => row.post.id));
  let html = '', index = 0, posts = 0;
  for (const row of items) {
    if (row.type === 'post' && lifted.has(row.post.id)) continue;
    html += journalReadRow(row);
    if (row.type === 'post' && ++posts % 3 === 0 && index < memories.length) html += journalReadRow(memories[index++]);
  }
  // A short feed still exposes its memories; never append them ahead of a page we haven't loaded.
  if (!page.next) for (const row of memories.slice(index)) html += journalReadRow(row);
  return html;
}
function journalContent() {
  const scope = journalScope(), uid = t056Uid();
  let page = journalPages[scope];
  if (!page || page.uid !== uid || page.epoch !== T056.epoch) {
    page = journalPages[scope] = {scope, uid, epoch:T056.epoch, rows:[], local:[], memories:[], busy:false, next:null, pages:1, loaded:false};
    journalLoad(page, false);
  } else if (journalShown !== page && page.loaded) journalLoad(page, false); // Re-entering a kept page revalidates it behind the stale view.
  journalShown = journalPage = page;
  const mine = scope === 'journal', query = S.q.trim().toLocaleLowerCase();
  // T-293 ③：标题菜单的「谁能看」「时间范围」；有条件时只留动态本身（助手卡片没有可见范围），回忆不再穿插
  const fv = meU() ? PF.vis : [], ff = fv.length || PF.from || PF.to;
  const fa = PF.from ? new Date(PF.from + 'T00:00:00').getTime() : 0, fb = PF.to ? new Date(PF.to + 'T00:00:00').getTime() + 864e5 : Infinity;
  const items = [...page.rows, ...page.local].filter(row => {
    if (row.candidate && row.state === 'active' && T056.handled.has(candidateKey(row.candidate))) return false;
    if (ff && (!row.post || (fv.length && !fv.includes(row.post.visibility)) || row.at < fa || row.at >= fb)) return false;
    if (!query) return true;
    return [row.post?.content, row.post?.author?.displayName, row.candidate?.title, row.candidate?.draft, t('journal.' + row.kind)]
      .some(value => value?.toLocaleLowerCase().includes(query));
  }).sort((a,b) => b.at - a.at);
  const recommended = !mine && !query && !ff && journalVisit.mode === 'recommend' && page.memories.length > 0;
  /* T-293 ①：「推荐｜按时间」两段直接摊开（素材库 ui.segment／view-switch，同一份 vsw）；②：「我的手记」胶囊拿掉，「记下心情」进顶栏「＋」菜单 */
  const modes = mine ? '' : vsw({id:'journal-mode', label:t('journal.home'), options:['recommend', 'chronological'].map(mode =>
    ({id:mode, label:t('journal.' + mode)})), value:journalVisit.mode, on(mode) {
      if (journalVisit.mode === mode) return;
      journalVisit.mode = mode; draw();
    }});
  const loading = page.busy && !page.syncing;
  let html = '<section class="family-journal feed list' + (recommended ? ' journal-recommended' : '') +
    '" data-journal-key="' + mdesc([scope, uid, mine ? 'mine' : journalVisit.mode].join('|')) + '"><div class="journal-tools">' + modes + '</div>' + pchips();
  let day = '';
  if (recommended) html += journalRecommended(items, page);
  else for (const row of items) {
    const key = ymd6(new Date(row.at));
    if (key !== day) {
      day = key;
      html += '<h2 class="psday">' + imesc(fdate(row.at, {year:'numeric', month:'long', day:'numeric', weekday:'short'})) + '</h2>';
    }
    html += journalReadRow(row);
  }
  if (page.error || page.localError) {
    html += '<div class="pmore" role="status">' + t('err.loadFail') + '<button class="glass cap txt press" data-journal-tool="retry">' + t('common.retry') + '</button></div>';
  } else if (!items.length && !loading) {
    html += '<div class="empty">' + (query ? IC.find : ff ? IC.lfilter : IC.cal) + '<b>' + t(query ? 'common.noResults' : ff ? 'posts.flt.none' : mine ? 'journal.emptyMine' : 'journal.emptyHome') + '</b></div>';
  }
  if (loading) html += '<div class="pmore" role="status">' + SPIN + t('common.loading') + '</div>';
  else if (page.next && !page.error) html += '<div class="pmore"><button class="glass cap txt press" data-journal-tool="more">' + t('journal.more') + '</button></div>';
  return html + '</section>';
}
// Keyed patch of #view: rows that did not change keep their DOM (and loaded IMGs); only differences are touched.
function journalKey(node) {
  if (node.nodeType !== 1) return null;
  const d = node.dataset;
  if (d.post) return 'post:' + d.post;
  if (d.t056Id) return 'card:' + d.t056Source + ':' + d.t056Id;
  if (d.journalDraft) return 'draft:' + d.journalDraft;
  if (d.journalMode) return 'mode:' + d.journalMode;
  if (d.dqvs) return 'vsw:' + d.dqvs;
  if (node.classList.contains('pchips')) return 'chips';
  if (d.journalTool) return 'tool:' + d.journalTool;
  if (node.id) return 'id:' + node.id;
  if (node.matches('h2.psday')) return 'day:' + node.textContent;
  return null;
}
function journalMorphNode(a, b) {
  if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
  for (const {name, value} of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  for (const {name} of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  if (a.classList.contains('dqvs')) return; // 视图切换由素材库组件自己画，不拿空占位去冲掉它
  journalMorphKids(a, b);
}
function journalMorphKids(a, b) {
  const olds = [...a.childNodes], byKey = new Map(), used = new Set();
  for (const n of olds) { const k = journalKey(n); if (k !== null && !byKey.has(k)) byKey.set(k, n); }
  let plain = olds.filter(n => journalKey(n) === null), pi = 0;
  const next = [];
  for (const n of [...b.childNodes]) {
    const k = journalKey(n);
    let match = null;
    if (k !== null) match = byKey.get(k);
    else { while (pi < plain.length && used.has(plain[pi])) pi++; match = plain[pi]; }
    if (match && !used.has(match) && match.nodeName === n.nodeName) {
      used.add(match);
      journalMorphNode(match, n);
      next.push(match);
    } else next.push(a.ownerDocument.importNode(n, true));
  }
  for (const n of olds) if (!used.has(n)) n.remove();
  let cursor = a.firstChild;
  for (const n of next) {
    if (n === cursor) cursor = cursor.nextSibling;
    else a.insertBefore(n, cursor);
  }
}
// Parent contract: html comes from journalContent(); container is the live #view that may hold cached markup.
// Returns 'same' (nothing touched), 'patch' (keyed diff) or 'replace' (different scope/account/mode or foreign markup).
function journalPaint(container, html) {
  const last = journalPainted.get(container);
  if (last && last.html === html && container.children.length === 1 && container.firstElementChild === last.root) return 'same';
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const next = tpl.content.firstElementChild, cur = container.firstElementChild;
  let mode = 'replace';
  if (next && cur && container.children.length === 1 && cur.matches('.family-journal') &&
      cur.dataset.journalKey && cur.dataset.journalKey === next.dataset.journalKey) {
    journalMorphNode(cur, next);
    mode = 'patch';
  } else container.innerHTML = html;
  journalPainted.set(container, {html, root: container.firstElementChild});
  return mode;
}
function journalMood() {
  compose({mood:true});
  CP.moodSession = {uid:t056Uid(), epoch:T056.epoch};
}
async function journalSaveMood() {
  const editor = CP;
  if (!editor?.mood || editor.busy) return;
  const {uid, epoch} = editor.moodSession;
  if (!t056Valid(epoch, uid)) return;
  const text = $('cpt').value.trim();
  if (!text) { cperr(t('err.c.empty_post')); return; }
  if (editor.atts.some(x => x.st !== 'ok')) { cperr(t('posts.err.attFailed')); return; }
  const content = cseJoin(text) + '\n\n#' + t('journal.moodTag');
  if (plim(content).over) { cperr(t('err.c.content_too_long')); return; }
  editor.busy = true;
  cpatts();
  try {
    await API.posts.create({content, draft:true, visibility:'private',
      atts:editor.atts.map(x => x.att), ids:editor.atts.map(x => x.att.id)});
    if (!t056Valid(epoch, uid) || CP !== editor) return;
    cpclose();
    journalReload();
    toast(t('posts.saved'));
  } catch (error) {
    if (CP === editor && t056Valid(epoch, uid)) {
      editor.busy = false;
      cpatts();
      cperr(errText(error));
    }
  }
}
document.addEventListener('click', event => {
  if (event.target.closest?.('[data-journal-private]')) journalSaveMood();
});
document.addEventListener('click', event => {
  const button = event.target.closest?.('[data-journal-tool],[data-journal-draft],[data-journal-mode]');
  const page = journalPages[journalScope()];
  if (!button || !page || !journalCurrent(page)) return;
  if (button.dataset.journalMode) {
    const mode = button.dataset.journalMode;
    if (journalVisit.mode === mode) return;
    journalVisit.mode = mode;
    draw();
    document.querySelector('[data-segm="journal-mode"]')?.focus({preventScroll:true});
  } else if (button.dataset.journalDraft) {
    const draft = page.rows.find(row => row.post?.id === button.dataset.journalDraft)?.post;
    if (draft) { PD.cache[draft.id] = draft; compose(draft); }
  } else if (button.dataset.journalTool === 'mine') {
    S.k[2] = pkidOf('journal'); S.q = ''; $('q').value = ''; draw();
  } else if (button.dataset.journalTool === 'mood') journalMood();
  else if (button.dataset.journalTool === 'more') { journalLoad(page, true); draw(true); }
  else journalReload();
});
addEventListener('nwebnative', event => {
  if (journalScope() && event.detail?.type === 'candidates.changed') journalReload();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && journalScope()) journalReload();
});
/* T-293 ⑮：iPad、电脑上，在动态页空白处右键出我们自己的菜单（发动态、记下心情、推荐／按时间、刷新），不出浏览器自带的菜单；
   手机（触屏）不做右键。照 Sora 11-30 的做法；点到动态、按钮、输入框时不拦，照旧。 */
(function () {
  const BLOCK = '.post,.t056-card,.journal-entry,button,a,input,textarea,select,summary,h2.psday,.pmore,#chm,.menu';
  document.addEventListener('contextmenu', event => {
    if (!journalScope() || !meU() || !matchMedia('(pointer:fine)').matches) return;
    const target = event.target;
    if (!target?.closest || target.closest(BLOCK) || !target.closest('#view')) return;
    if (document.querySelector('.ov:not([hidden]) .sheet, #cpw')) return;
    event.preventDefault();
    const x = event.clientX, y = event.clientY, at = {getBoundingClientRect: () => ({left:x, right:x, top:y, bottom:y})};
    const mine = journalScope() === 'journal';
    chmenu(
      mrow('role="menuitem" data-ctxm="compose"', IC.pen, t('posts.compose')) +
      mrow('role="menuitem" data-ctxm="mood"', IC.heart || IC.pen, t('journal.write')) +
      (mine ? '' : '<hr>' + mrow('role="menuitem" data-ctxm="mode"', IC.refresh, t('journal.' + (journalVisit.mode === 'recommend' ? 'chronological' : 'recommend')))) +
      '<hr>' + mrow('role="menuitem" data-ctxm="reload"', IC.refresh, t('journal.refresh')),
      at, {k:'ctxm', gap:0});
  }, true);
  document.addEventListener('click', event => {
    const row = event.target.closest?.('#chm [data-ctxm]');
    if (!row) return;
    event.stopPropagation(); event.preventDefault();
    chmenu();
    const k = row.dataset.ctxm;
    if (k === 'compose') plsGo('text');
    else if (k === 'mood') journalMood();
    else if (k === 'mode') { journalVisit.mode = journalVisit.mode === 'recommend' ? 'chronological' : 'recommend'; draw(); }
    else journalReload();
  }, true);
})();
