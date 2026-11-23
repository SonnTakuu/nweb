import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { createChatStore } from '../../src/store/chat.mjs';

test('v47 upgrades existing conversations and migration is idempotent', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db, MIGRATIONS.filter(m => m.version < 47));
    db.prepare("INSERT INTO nweb_chat_conv (uid,type,title,created_ms,updated_ms) VALUES ('old','assistant','Old',1,1)").run();
    const top = Math.max(...MIGRATIONS.map((m) => m.version)); // 并行线各自加了迁移（v48 视频、v49 推荐、v50/v51 Immich、v52 项目、v53 照片备份……）：比最大的那个
    assert.equal(migrate(db), top);
    assert.equal(migrate(db), top);
    const row = db.prepare("SELECT title,icon,icon_color,title_source,icon_source FROM nweb_chat_conv WHERE uid='old'").get();
    assert.deepEqual({ ...row }, { title:'Old', icon:null, icon_color:null, title_source:'auto', icon_source:'none' });
  } finally { db.close(); }
});

test('assistant metadata sources apply independently and once', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db);
    const cs = createChatStore({ db, dataDir: '.' });
    const c = cs.createAssistant(1, 'Initial', 10, 'Assistant', 'user');
    assert.equal(c.title_source, 'user');
    assert.equal(cs.setSessionMeta(c.id, { title:'Ignored', icon:{name:'book',color:'blue'} }, {source:'agent', once:true}), true);
    let row = cs.getConv(c.uid);
    assert.equal(row.title, 'Initial');
    assert.equal(row.icon, 'book');
    assert.equal(row.icon_source, 'agent');
    assert.equal(cs.setSessionMeta(c.id, {title:'Ignored',icon:{name:'cat',color:'rose'}}, {source:'agent',once:true}), false);
    assert.equal(cs.setSessionMeta(c.id, {title:'New',icon:{name:'cat',color:'rose'}}, {source:'agent'}), true);
    row = cs.getConv(c.uid);
    assert.equal(row.title_source, 'agent');
    assert.equal(row.icon, 'cat');
    assert.equal(cs.setSessionMeta(c.id, {title:null,icon:null}, {source:'user'}), true);
    row = cs.getConv(c.uid);
    assert.equal(row.title_source, 'auto');
    assert.equal(row.icon_source, 'none');
    assert.equal(row.icon_color, null);
    cs.setTitle(c.id, 'User', 'user');
    cs.setTitle(c.id, 'Preserved');
    assert.equal(cs.getConv(c.uid).title_source, 'user');
    const g = cs.createGroup(1, [], 'Group');
    assert.equal(cs.setSessionMeta(g.id, {title:'No'}, {source:'user'}), false);
    cs.setTitle(g.id, 'Group 2', 'user');
    assert.equal(cs.getConv(g.uid).title_source, 'auto');
  } finally { db.close(); }
});

test('recentText respects owner visibility, recall, effects, and limit', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db);
    const cs = createChatStore({db, dataDir:'.'});
    const c = cs.createAssistant(1, null, 10);
    for (let i = 0; i < 12; i++) cs.insertMessage(c.id, {senderType:'user', senderId:1, kind:'text', body:`text${i}`});
    const hidden = cs.insertMessage(c.id, {senderType:'user',senderId:1,kind:'text',body:'hidden'}).msg;
    cs.hideMessage(1, hidden.id);
    const recalled = cs.insertMessage(c.id, {senderType:'user',senderId:1,kind:'text',body:'recalled'}).msg;
    cs.recallMessage(recalled.id);
    cs.insertMessage(c.id, {senderType:'user',senderId:1,kind:'text',body:'secret',effect:{kind:'bubble',name:'invisible'}});
    cs.insertMessage(c.id, {senderType:'user',senderId:1,kind:'card',body:'card'});
    assert.deepEqual(cs.recentText(c.id, 1), Array.from({length:10}, (_, i) => `text${i+2}`));
    assert.deepEqual(cs.recentText(c.id, 2), []);
    cs.hideConv(c.id, 1);
    assert.deepEqual(cs.recentText(c.id, 1), []);
    cs.insertMessage(c.id, {senderType:'assistant',kind:'text',body:'new'});
    assert.deepEqual(cs.recentText(c.id, 1), ['new']);
    cs.removeMember(c.id, 1);
    assert.deepEqual(cs.recentText(c.id, 1), []);
  } finally { db.close(); }
});

test('icon palette validates names, colors, shape, and stable defaults', async () => {
  const {SESSION_ICONS, ICON_COLORS, iconColor, checkIcon} = await import('../../src/chat/session-meta.mjs');
  assert.equal(SESSION_ICONS.length, 48);
  assert.equal(new Set(SESSION_ICONS).size, 48);
  assert.deepEqual(ICON_COLORS, ['rose','orange','amber','green','teal','blue','indigo','violet']);
  assert.ok(ICON_COLORS.includes(iconColor('session-id')));
  assert.equal(iconColor('session-id'), iconColor('session-id'));
  assert.deepEqual(checkIcon({name:SESSION_ICONS[0]}, 'session-id'), {name:SESSION_ICONS[0],color:iconColor('session-id')});
  assert.deepEqual(checkIcon({name:SESSION_ICONS[0],color:'blue'}, 'session-id'), {name:SESSION_ICONS[0],color:'blue'});
  assert.equal(checkIcon(null, 'session-id', {nullable:true}), null);
  for (const raw of [null, [], 'book', {}, {name:'not-an-icon'}, {name:SESSION_ICONS[0],color:'bad'}, {name:SESSION_ICONS[0],color:null}, {name:SESSION_ICONS[0],extra:true}]) {
    assert.throws(() => checkIcon(raw, 'session-id'), e => e.status === 400 && e.code === 'bad_icon');
  }
});
