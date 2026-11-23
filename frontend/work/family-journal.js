// The journal reads existing posts and assistant cards. Health summaries belong to the native session.
let journalPage = null;
function isJournalTab(tab) {
  return tab === 'home' || tab === 'journal';
}
function journalScope() {
  const tab = S.g === 2 && pkid()[5];
  return isJournalTab(tab) && meU() ? tab : null;
}
function journalReset() {
  journalPage = null;
  document.getElementById('journal-mood')?.remove();
}
function journalCurrent(page) {
  return page === journalPage && t056Valid(page.epoch, page.uid) && page.scope === journalScope();
}
function journalReload() {
  journalPage = null;
  if (journalScope()) draw(true);
}
function journalUpdatePost(post) {
  if (!journalPage) return;
  for (const row of journalPage.rows) {
    if (row.post?.id === post.id) row.post = pnorm(post);
  }
}
function journalRemovePost(id) {
  if (journalPage) journalPage.rows = journalPage.rows.filter(row => row.post?.id !== id);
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
async function journalLoad(page, more) {
  if (page.busy) return;
  page.busy = true;
  page.error = null;
  const params = new URLSearchParams({scope: page.scope});
  if (more) params.set('cursor', page.next);
  const feed = API.live ? areq('GET', '/api/journal?' + params) : journalDemoRows(page.scope);
  const getLocal = !more && t056Native();
  const [remote, local] = await Promise.allSettled([feed, getLocal ? NWEB_NATIVE_CALL('candidates.list', {}) : []]);
  if (!journalCurrent(page)) return;
  page.busy = false;
  if (remote.status === 'fulfilled') {
    const rows = remote.value.items.map(row => {
      if (row.post) row.post = pnorm(row.post);
      if (row.candidate) journalCandidate(row, 'server', page);
      return row;
    });
    page.rows = more ? page.rows.concat(rows) : rows;
    page.next = remote.value.nextCursor;
  } else page.error = remote.reason;
  if (getLocal && local.status === 'fulfilled') {
    page.local = local.value.filter(c => c.expiresAt > Date.now()).map(c =>
      journalCandidate({type:'candidate', kind:'health', state:'active', at:new Date(c.dataDate + 'T00:00:00').getTime(), candidate:c}, 'health', page));
  }
  if (getLocal) page.localError = local.status === 'rejected' ? local.reason : null;
  draw(true);
}
function journalFindCard(source, id) {
  if (!journalPage || !journalCurrent(journalPage)) return null;
  return [...journalPage.local, ...journalPage.rows].find(row =>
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
function journalContent() {
  const scope = journalScope(), uid = t056Uid();
  if (!journalPage || journalPage.scope !== scope || journalPage.uid !== uid) {
    journalPage = {scope, uid, epoch:T056.epoch, rows:[], local:[], busy:false, next:null};
    journalLoad(journalPage, false);
  }
  const page = journalPage, mine = scope === 'journal', query = S.q.trim().toLocaleLowerCase();
  const items = [...page.rows, ...page.local].filter(row => {
    if (row.candidate && row.state === 'active' && T056.handled.has(candidateKey(row.candidate))) return false;
    if (!query) return true;
    return [row.post?.content, row.post?.author?.displayName, row.candidate?.title, row.candidate?.draft, t('journal.' + row.kind)]
      .some(value => value?.toLocaleLowerCase().includes(query));
  }).sort((a,b) => b.at - a.at);
  let html = '<section class="family-journal feed list"><div class="journal-tools"><button type="button" class="glass cap txt press" data-journal-tool="' +
    (mine ? 'mood' : 'mine') + '">' + IC.pen + t(mine ? 'journal.write' : 'journal.mine') + '</button></div>';
  let day = '';
  for (const row of items) {
    const key = ymd6(new Date(row.at));
    if (key !== day) {
      day = key;
      html += '<h2 class="psday">' + imesc(fdate(row.at, {year:'numeric', month:'long', day:'numeric', weekday:'short'})) + '</h2>';
    }
    html += journalReadRow(row);
  }
  if (page.error || page.localError) {
    html += '<div class="pmore" role="status">' + t('err.loadFail') + '<button class="glass cap txt press" data-journal-tool="retry">' + t('common.retry') + '</button></div>';
  } else if (!items.length && !page.busy) {
    html += '<div class="empty">' + (query ? IC.find : IC.cal) + '<b>' + t(query ? 'common.noResults' : mine ? 'journal.emptyMine' : 'journal.emptyHome') + '</b></div>';
  }
  if (page.busy) html += '<div class="pmore" role="status">' + SPIN + t('common.loading') + '</div>';
  else if (page.next && !page.error) html += '<div class="pmore"><button class="glass cap txt press" data-journal-tool="more">' + t('journal.more') + '</button></div>';
  return html + '</section>';
}
function journalMood() {
  const uid = t056Uid(), epoch = T056.epoch;
  const panel = layer('journal-mood', '<section class="glass sheet cp" role="dialog" aria-modal="true" aria-labelledby="journal-mood-title"><header><button data-l3x="journal-mood">' +
    t('common.cancel') + '</button><b id="journal-mood-title">' + t('journal.newMood') + '</b><button data-journal-save disabled>' + t('common.save') +
    '</button></header><textarea aria-label="' + t('journal.newMood') + '" placeholder="' + t('journal.moodPlaceholder') +
    '"></textarea><div class="gn">' + IC.lock + ' ' + t('journal.privateSave') + '</div><div class="cperr" role="alert"></div></section>');
  const input = panel.querySelector('textarea'), save = panel.querySelector('[data-journal-save]');
  input.focus();
  input.oninput = () => {save.disabled = !input.value.trim();};
  save.onclick = async () => {
    if (!t056Valid(epoch, uid) || save.disabled) return;
    input.readOnly = save.disabled = true;
    const content = input.value.trim() + '\n\n#' + t('journal.moodTag');
    try {
      await API.posts.create({content, draft:true, visibility:'private', atts:[], ids:[]});
      if (!t056Valid(epoch, uid)) return;
      if (panel.isConnected) unlayer('journal-mood');
      journalReload();
      toast(t('posts.saved'));
    } catch (error) {
      if (panel.isConnected && t056Valid(epoch, uid)) {
        panel.querySelector('[role=alert]').textContent = errText(error);
        input.readOnly = save.disabled = false;
      }
    }
  };
}
document.addEventListener('click', event => {
  const button = event.target.closest?.('[data-journal-tool],[data-journal-draft]');
  const page = journalPage;
  if (!button || !page || !journalCurrent(page)) return;
  if (button.dataset.journalDraft) {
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
