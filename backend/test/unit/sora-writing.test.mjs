// 用真实归组器、临时数据库、HTTP 写作替身及成员 API 串起出卡、改写与打开草稿。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setupImmich } from './immich-helpers.mjs';
import { tempDb } from './helpers.mjs';
import { MIGRATIONS, migrate } from '../../src/db.mjs';
import { parseSoraWriterConfig } from '../../src/config.mjs';

const prose = {
  title: '海滨公园的这段时光',
  summary: '大家在海滨公园留下了几张照片。',
  draft: '把一起在海滨公园的这段时光，收在这几张照片里。',
};
const revised = {
  title: '一起在海滨公园',
  summary: '把这次出游的照片收在一起了。',
  draft: '我们一起去了海滨公园，留下了这组照片。',
};

async function writingFamily(t, mode = 'normal', { enableWriting = true, defaultLang = 'zh' } = {}) {
  const requests = [];
  let answer = mode;
  let release;
  let received;
  const pending = new Promise(resolve => { received = resolve; });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (answer === 'unavailable') { res.writeHead(503).end(); return; }
    if (answer === 'timeout') return; // 客户端必须自行中断。
    if (answer === 'pause') {
      received();
      await new Promise(resolve => { release = resolve; });
    }
    const copy = answer === 'invalid' ? { ...prose, draft: 'https://example.invalid/private' }
      : requests.length === 1 ? prose : revised;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(copy) }] }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { release?.(); server.closeAllConnections(); return new Promise(done => server.close(done)); });
  const url = 'http://127.0.0.1:' + server.address().port;
  let clock = Date.parse('2026-11-20T03:00:00Z');
  const f = await setupImmich({ nwebOpts: {
    now: () => clock, defaultLang,
    soraWriter: parseSoraWriterConfig({ NWEB_SORA_WRITER_URL: url + '/p/sora/v1/responses', NWEB_SORA_WRITER_TOKEN: 'only-for-this-local-test' }),
  } });
  t.after(f.teardown);
  const admin = await f.connect(), dad = await f.bound('dad'), mom = await f.bound('mom');
  f.nweb.store.users.updateProfile(f.users.dad.id, { displayName: '小树' });
  const list = async (client = dad) => (await client.req('GET', '/api/candidates')).body.candidates;
  const settings = json => admin.req('PUT', '/api/admin/instance/reco', { json });
  if (enableWriting) assert.equal((await settings({ soraWritingEnabled: true })).status, 200);
  f.im.state.assets.clear();
  await f.nweb.app.sora.runOnce({ full: true });
  assert.equal(requests.length, 0);
  for (let i = 0; i < 6; ++i) {
    f.im.addAsset(i % 2 ? f.fam.dad : f.fam.mom, {
      fileCreatedAt: new Date(clock - (8 - i / 6) * 3600000).toISOString(),
      city: '海滨公园', latitude: 35.45, longitude: 139.63, originalFileName: 'private-camera-file.jpg',
    });
  }
  return {
    f, admin, dad, mom, requests, list, settings, pending,
    setMode: m => { answer = m; }, release: () => release?.(),
    nextDay: () => { clock += 86400000; },
    scan: () => f.nweb.app.sora.runOnce(),
    rephrase: (client, id) => client.req('POST', '/api/candidates/' + id + '/rephrase'),
  };
}

test('同组首次只写一次，共享卡说明与真实草稿分别缓存；重启和重算复用，三次改写由全组共用', async t => {
  const h = await writingFamily(t);
  assert.equal((await h.scan()).drafts, 1);
  const [card] = await h.list();
  assert.equal(card.title, prose.title);
  assert.equal(card.summary, prose.summary);
  assert.equal(card.draft, prose.draft);
  assert.equal(card.rephrasesRemaining, 3);
  assert.equal((await h.list(h.mom))[0].summary, prose.summary);
  const path = '/api/posts/' + card.draftPostId;
  assert.equal((await h.dad.req('GET', path)).body.post.content, '# ' + prose.title + '\n\n' + prose.draft);
  assert.equal((await h.rephrase(h.admin, card.id)).status, 404);
  h.f.nweb.reopen();
  assert.equal((await h.scan()).drafts, 0);
  assert.equal(h.requests.length, 1);
  const facts = JSON.parse(h.requests[0].input).facts;
  assert.deepEqual(Object.keys(facts).sort(), ['kind', 'people', 'photoCount', 'places', 'time', 'weather']);
  assert.deepEqual(facts.people, { count: 2, names: ['小树'] });
  assert.deepEqual(facts.places, ['海滨公园']);
  assert.equal(facts.photoCount, 6);
  assert.equal(facts.weather, null);
  assert.equal(h.requests[0].store, false);
  for (const [i, who] of [h.dad, h.mom, h.dad].entries()) {
    const r = await h.rephrase(who, card.id);
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'written');
    assert.equal(r.body.candidate.summary, revised.summary);
    assert.equal(r.body.candidate.rephrasesRemaining, 2 - i);
  }
  assert.equal((await h.rephrase(h.mom, card.id)).body.error.code, 'sora_card_limit');
  assert.equal(h.requests.length, 4);
  assert.notEqual(h.requests[0].instructions, h.requests[1].instructions);
  assert.equal((await h.mom.req('GET', path)).body.post.content, '# ' + revised.title + '\n\n' + revised.draft);
  const sent = JSON.stringify(h.requests);
  assert.doesNotMatch(sent, /private-camera-file|139\.63|35\.45|immich-dad|bindingUserId|thumbnail=true|data:image/);
  h.nextDay();
  assert.equal((await h.list())[0].rephrasesRemaining, 3);
  assert.equal((await h.rephrase(h.dad, card.id)).status, 200);
});

for (const mode of ['invalid', 'unavailable', 'timeout', 'disabled']) {
  test('写作 ' + mode + ' 时模板卡和真实草稿仍能打开，重算不补请求', async t => {
    const h = await writingFamily(t, mode);
    if (mode === 'disabled') assert.equal((await h.settings({ soraWritingEnabled: false })).status, 200);
    assert.equal((await h.scan()).drafts, 1);
    const [card] = await h.list();
    assert.match(card.title, /海滨公园/);
    assert.notEqual(card.title, prose.title);
    const opened = await h.dad.req('GET', '/api/posts/' + card.draftPostId);
    assert.equal(opened.body.post.content, '# ' + card.title + '\n\n' + card.draft);
    await h.scan();
    assert.equal(h.requests.length, mode === 'disabled' ? 0 : 1);
    if (mode === 'disabled') {
      assert.equal(card.rephrasesRemaining, undefined);
      assert.equal((await h.rephrase(h.dad, card.id)).body.error.code, 'sora_disabled');
    }
  });
}

test('写作语言按收卡成员的界面语言：实例默认 en、成员设 zh 时首稿用中文提示，改写按操作者语言', async t => {
  const h = await writingFamily(t, 'normal', { defaultLang: 'en' });
  for (const who of [h.dad, h.mom]) assert.equal((await who.req('PUT', '/api/settings', { json: { lang: 'zh' } })).status, 200);
  assert.equal((await h.scan()).drafts, 1);
  assert.equal(JSON.parse(h.requests[0].input).language, 'zh');
  assert.equal(h.f.nweb.config.defaultLang, 'en');
  assert.equal((await h.mom.req('PUT', '/api/settings', { json: { lang: 'ja' } })).status, 200);
  const [card] = await h.list();
  assert.equal((await h.rephrase(h.mom, card.id)).status, 200);
  assert.equal(JSON.parse(h.requests[1].input).language, 'ja');
});

test('成员没设界面语言时，写作语言退回实例默认语言', async t => {
  const h = await writingFamily(t, 'normal', { defaultLang: 'en' });
  assert.equal((await h.scan()).drafts, 1);
  assert.equal(JSON.parse(h.requests[0].input).language, 'en');
});

test('上游已配置但管理员未启用时仍使用模板，不发送写作请求', async t => {
  const h = await writingFamily(t, 'normal', { enableWriting: false });
  assert.equal((await h.scan()).drafts, 1);
  const [card] = await h.list();
  assert.match(card.title, /海滨公园/);
  assert.equal(card.rephrasesRemaining, undefined);
  assert.equal(h.requests.length, 0);
  assert.equal((await h.rephrase(h.dad, card.id)).body.error.code, 'sora_disabled');
});

test('实例当日写作上限包含首稿和改写，普通成员不可调整；管理员调高后立即生效', async t => {
  const h = await writingFamily(t);
  const limits = { soraWritingDailyLimit: 1 };
  assert.equal((await h.dad.req('PUT', '/api/admin/instance/reco', { json: limits })).status, 403);
  assert.equal((await h.settings(limits)).status, 200);
  await h.scan();
  const [card] = await h.list();
  assert.equal((await h.rephrase(h.dad, card.id)).body.error.code, 'sora_daily_limit');
  assert.equal(h.requests.length, 1);
  assert.equal((await h.settings({ soraWritingDailyLimit: 2 })).status, 200);
  h.setMode('invalid');
  assert.equal((await h.rephrase(h.dad, card.id)).body.outcome, 'fallback');
  assert.equal(h.requests.length, 2);
});

test('助手等待期间成员改稿，迟到回复不覆盖人写的正文；另一位同时点改写不再次调用', async t => {
  const h = await writingFamily(t);
  await h.scan();
  const [card] = await h.list();
  h.setMode('pause');
  const request = h.rephrase(h.dad, card.id);
  await h.pending;
  assert.equal((await h.rephrase(h.mom, card.id)).body.error.code, 'sora_busy');
  const edit = { content: '这段文字由家人亲自修改。', baseRev: h.f.nweb.store.coedit.rev(card.draftPostId) };
  const path = '/api/posts/' + card.draftPostId;
  assert.equal((await h.mom.req('PATCH', path, { json: edit })).status, 200);
  h.release();
  assert.equal((await request).body.error.code, 'sora_draft_edited');
  assert.equal((await h.dad.req('GET', path)).body.post.content, edit.content);
  assert.equal(h.requests.length, 2);
});

test('自动日额按启用的家人人数乘二；两个不同组共用额度', async t => {
  const h = await writingFamily(t);
  h.f.nweb.setUser(h.f.users.boss.id, { rowStatus: 'ARCHIVED' });
  h.f.nweb.setUser(h.f.users.kid.id, { rowStatus: 'ARCHIVED' });
  for (let i = 0; i < 6; ++i) {
    h.f.im.addAsset(i % 2 ? h.f.fam.dad : h.f.fam.mom, {
      fileCreatedAt: new Date(Date.parse('2026-11-19T03:00:00Z') + i * 60000).toISOString(),
      city: '海滨公园', latitude: 37.47, longitude: 138.66,
    });
  }
  assert.equal((await h.scan()).drafts, 2);
  assert.equal(h.requests.length, 2);
  const [first, second] = await h.list();
  assert.equal((await h.rephrase(h.mom, first.id)).status, 200);
  assert.equal((await h.rephrase(h.dad, second.id)).status, 200);
  assert.equal((await h.rephrase(h.dad, first.id)).body.error.code, 'sora_daily_limit');
  assert.equal(h.requests.length, 4);
});

test('v70 有效旧卡升级后可手动改写，升级保留人工编辑和已有草稿', t => {
  const f = tempDb();
  t.after(f.cleanup);
  const { db } = f, now = Date.now();
  migrate(db, MIGRATIONS.filter(m => m.version < 71));
  db.exec(`INSERT INTO memo(uid,creator_id,content) VALUES ('previous',1,'自己写的正文');
    INSERT INTO nweb_post_coedit(post_uid,draft,participants_json) VALUES ('previous',1,'[1,2]');
    INSERT INTO nweb_post_revisions VALUES ('previous',1,1,1,'# 原稿','{}','','private'),('previous',2,1,2,'自己写的正文','{}','','private');`);
  db.prepare(`INSERT INTO nweb_sora_event(group_id,kind,started_at,ended_at,photo_count) VALUES('old-group','outing',?,?,4)`).run(now-60000, now);
  db.prepare(`INSERT INTO nweb_candidate(user_id,candidate_id,group_id,draft_post_id,title,draft,image_url,expires_at,created_at,updated_at,kind)
    VALUES (1,'old-card','old-group','previous','原稿','','',?,?,?,'outing')`).run(now+86400000,now,now);
  migrate(db);
  const state = db.prepare('SELECT * FROM nweb_sora_write_group').get();
  assert.equal(state.draft_post_id, 'previous');
  assert.equal(JSON.parse(state.facts_json).photoCount, 4);
  assert.equal(state.expected_revision, 1);
  assert.equal(db.prepare('SELECT content FROM memo WHERE uid=?').get('previous').content, '自己写的正文');
  assert.equal(db.prepare('SELECT count(*) AS n FROM nweb_sora_write_call').get().n, 0);
});

test('校验：正文普通换行接受，真正的控制字符仍拒', async () => {
  const { buildWriterFacts, validateWriterOutput } = await import('../../src/sora/writer.mjs');
  const facts = buildWriterFacts({ startedAt: '2026-11-22T04:10:00Z', endedAt: '2026-11-22T04:30:00Z', place: 'Motoyoyogichō', photoCount: 3 });
  const ok = { title: 'Motoyoyogichō的午后', summary: '在Motoyoyogichō留下了3张照片。', draft: '2026年11月22日，在Motoyoyogichō。\n\n留下了3张照片。' };
  assert.equal(validateWriterOutput(ok, facts, 'zh'), true);
  assert.equal(validateWriterOutput({ ...ok, draft: ok.draft.replace('\n\n', '\r\n') }, facts, 'zh'), true);
  assert.equal(validateWriterOutput({ ...ok, draft: ok.draft + '\u0007' }, facts, 'zh'), false);
  assert.equal(validateWriterOutput({ ...ok, title: 'Motoyoyogichō\n午后' }, facts, 'zh'), false);
});

test('校验：整句汉字标题不当陌生地名，编出来的「地名 · 」和「在X度过」仍拒', async () => {
  const { buildWriterFacts, validateWriterOutput } = await import('../../src/sora/writer.mjs');
  const facts = buildWriterFacts({ startedAt: '2026-11-22T04:10:00Z', place: 'Motoyoyogichō', photoCount: 3 });
  const base = { title: '午后的散步时光', summary: '在Motoyoyogichō留下了3张照片。', draft: '2026年11月22日，在Motoyoyogichō。' };
  assert.equal(validateWriterOutput(base, facts, 'zh'), true);
  assert.equal(validateWriterOutput({ ...base, title: '元代代木町的清晨出行' }, facts, 'zh'), true);
  assert.equal(validateWriterOutput({ ...base, title: '巴黎 · 午后' }, facts, 'zh'), false);
  assert.equal(validateWriterOutput({ ...base, draft: '2026年11月22日，大家一起去了巴黎。' }, facts, 'zh'), false);
  assert.equal(validateWriterOutput({ ...base, draft: '2026年11月22日，在巴黎度过了3张照片的时光。' }, facts, 'zh'), false);
});

test('时间：实例时区为空时交给 Sora 的是东京当地时间，不是 UTC；照片自带时区优先', async () => {
  const { buildWriterFacts } = await import('../../src/sora/writer.mjs');
  const group = { startedAt: '2026-11-22T04:10:00Z', endedAt: '2026-11-22T04:40:00Z', place: 'Motoyoyogichō', photoCount: 3 };
  assert.deepEqual({ ...buildWriterFacts(group).time }, { start: '2026-11-22 13:10', end: '2026-11-22 13:40' });
  assert.equal(buildWriterFacts(group, { timeZone: undefined }).time.start, '2026-11-22 13:10');
  assert.equal(buildWriterFacts({ ...group, timeZone: 'America/New_York' }).time.start, '2026-11-21 23:10');
});
