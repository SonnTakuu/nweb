import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { sendVoice, say, upload, realPng } from './chat-helpers.mjs';

test('voice done/empty/failed/off/timeout; late transcript supplements once and persisted timeout recovers after restart', async () => {
  let now = Date.now();
  const f = await collabFamily({ now: () => now });
  try {
    const chat = f.nweb.app.chat;
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    for (const [text, state] of [['转写结果', 'done'], ['', 'empty'], [null, 'failed']]) {
      chat.setBridges({ stt: { available: true, transcribe: async () => { if (text == null) throw new Error('synthetic STT failure'); return { text }; } } });
      const r = await sendVoice(f.b.alice, home);
      assert.equal(r.status, 201);
      await chat.transcriber.idle();
      const item = (await f.pm('GET', '/inbox')).body.items.at(-1);
      assert.equal(item.say.voice.transcript, state);
    }
    chat.setBridges({ stt: { available: false } });
    await sendVoice(f.b.alice, home);
    assert.equal((await f.pm('GET', '/inbox')).body.items.at(-1).say.voice.transcript, 'off');
    let resolve;
    chat.setBridges({ stt: { available: true, transcribe: () => new Promise(r => { resolve = r; }) } });
    await sendVoice(f.b.alice, home);
    now += 90001;
    f.nweb.app.collab.recoverVoices();
    let inbox = (await f.pm('GET', '/inbox')).body.items;
    assert.equal(inbox.at(-1).say.voice.transcript, 'timeout');
    const timeoutSeq = inbox.at(-1).seq;
    resolve({ text: '迟到的转写' });
    await chat.transcriber.idle();
    inbox = (await f.pm('GET', '/inbox')).body.items;
    assert.equal(inbox.at(-1).kind, 'say_edit');
    assert.equal(inbox.at(-1).of, timeoutSeq);
    assert.equal(inbox.at(-1).say.voice.transcript, 'done');
    assert.equal(inbox.at(-1).say.files.length, 1);
    chat.setBridges({ stt: { available: true, transcribe: () => new Promise(() => {}) } });
    await sendVoice(f.b.alice, home);
    chat.transcriber.stop();
    f.nweb.app.collab.stop();
    f.nweb.reopen();
    now += 90001;
    f.nweb.app.collab.recoverVoices();
    assert.equal((await f.pm('GET', '/inbox')).body.items.at(-1).say.voice.transcript, 'timeout');
  } finally { f.nweb.app.chat.transcriber.stop(); f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});

test('Owner edits/recalls and secret-bearing filenames stay redacted in all inbox copies', async () => {
  const f = await collabFamily();
  try {
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    const sent = await say(f.b.alice, home, '原文');
    const id = sent.body.message.id;
    const url = `/api/chat/conversations/${home}/messages/${id}`;
    assert.equal((await f.b.alice.req('PATCH', url, { json: { text: '密码：abcdefg' } })).status, 200);
    assert.equal((await f.b.alice.req('DELETE', `${url}?for=all`)).status, 200);
    const items = (await f.pm('GET', '/inbox')).body.items;
    assert.deepEqual(items.map(i => i.kind), ['say', 'say_edit', 'say_recall']);
    assert.equal(items[1].say.text, '密码：［已隐藏］');
    const up = await upload(f.b.alice, home, { bytes: await realPng(), name: '密码：abcdefg.png', type: 'image/png', kind: 'image' });
    await say(f.b.alice, home, '', { kind: 'image', fileId: up.body.file.id });
    assert.ok(!(JSON.stringify((await f.pm('GET', '/inbox')).body)).includes('abcdefg'));
  } finally { f.nweb.app.collab.stop(); f.nweb.cleanup(); }
});
