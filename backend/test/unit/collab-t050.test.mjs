import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collabFamily } from './collab-helpers.mjs';
import { clientId, realPng, upload, WEBM, say } from './chat-helpers.mjs';

const stop = f => { f.nweb.app.collab.stop(); f.nweb.app.chat.transcriber.stop(); f.nweb.cleanup(); };

async function projectAndWaitingCard(f, title = 'T-050') {
  const projects = (await f.pm('GET', '/projects')).body.projects;
  if (!projects.some(project => project.id === 'nweb')) {
    await f.pm('POST', '/projects', { opId: f.op(), id: 'nweb', name: 'NWEB' });
  }
  const ticket = (await f.pm('POST', '/tickets', {
    opId: f.op(), project: 'nweb', title,
  })).body.ticket;
  await f.pm('POST', `/tickets/${ticket.id}/step`, { opId: f.op(), to: 'research' });
  const card = (await f.pm('POST', '/cards', {
    opId: f.op(), ticket: ticket.id, kind: 'plan', todo: '请确认', ifNot: '暂停', try: { none: '不用试' },
  })).body.card;
  assert.equal(card.state, 'pending');
  assert.equal(card.after.ok.step, 'proto');
  return { ticket, card };
}

async function sendVoiceUnderCard(f, conversation, cardId) {
  const file = await upload(f.b.alice, conversation, {
    bytes: WEBM(), name: 'feedback.webm', type: 'audio/webm;codecs=opus', kind: 'voice',
  });
  assert.equal(file.status, 201);
  return f.b.alice.req('POST', `/api/chat/conversations/${conversation}/messages`, {
    json: {
      clientId: clientId(), kind: 'voice', fileId: file.body.file.id,
      voice: { durationMs: 1200, waveform: [1, 40, 200, 30] },
      collabRef: { kind: 'card', id: cardId },
    },
  });
}

test('T-050: the first text, voice, or image under an Owner card rejects it once; later messages are supplements', async () => {
  const f = await collabFamily();
  try {
    const boot = (await f.b.alice.req('GET', '/api/collab')).body;
    const cases = [];
    for (const kind of ['text', 'voice', 'image']) {
      const { ticket, card } = await projectAndWaitingCard(f, `T-050 ${kind}`);
      let sent;
      if (kind === 'text') {
        sent = await say(f.b.alice, boot.homeConvUid, '首条意见', { collabRef: { kind: 'card', id: card.id } });
      } else if (kind === 'voice') {
        sent = await sendVoiceUnderCard(f, boot.homeConvUid, card.id);
      } else {
        const file = await upload(f.b.alice, boot.homeConvUid, { bytes: await realPng(), name: 'feedback.png', type: 'image/png', kind: 'image' });
        assert.equal(file.status, 201);
        sent = await f.b.alice.req('POST', `/api/chat/conversations/${boot.homeConvUid}/messages`, {
          json: { clientId: clientId(), kind: 'image', fileId: file.body.file.id, collabRef: { kind: 'card', id: card.id } },
        });
      }
      assert.equal(sent.status, 201, JSON.stringify(sent.body));
      const answered = (await f.pm('GET', `/cards/${card.id}`)).body.card;
      assert.equal(answered.state, 'answered');
      assert.equal(answered.answer.ok, false);
      const firstAnswer = structuredClone(answered.answer);

      // A second message under the now-answered card remains a line, but it
      // cannot create another card_reply.
      const follow = await say(f.b.alice, boot.homeConvUid, '补充说明', { collabRef: { kind: 'card', id: card.id } });
      assert.equal(follow.status, 201);
      const replies = (await f.pm('GET', '/inbox?state=all&limit=100')).body.items
        .filter(item => item.kind === 'card_reply' && item.ctx.id === card.id);
      assert.equal(replies.length, 1);
      assert.deepEqual((await f.pm('GET', `/cards/${card.id}`)).body.card.answer, firstAnswer);
      const lines = (await f.b.alice.req('GET', `/api/collab/lines?card=${card.id}`)).body.lines;
      assert.ok(lines.some(line => line.input === kind));
      assert.ok(lines.some(line => line.text === '补充说明'));
      cases.push({ kind, card: card.id, ticket: ticket.id });
    }
    assert.equal(cases.length, 3);
  } finally { stop(f); }
});

test('T-050: issuing a new Owner card withdraws older pending cards on that ticket atomically', async () => {
  const f = await collabFamily();
  try {
    const { ticket, card: oldCard } = await projectAndWaitingCard(f, 'T-050 replacement');
    const second = await f.pm('POST', '/cards', {
      opId: f.op(), ticket: ticket.id, kind: 'plan', todo: '请试第二版', ifNot: '等反馈', try: { none: '看一眼' }, notify: 'silent',
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const newCard = second.body.card;
    assert.equal((await f.pm('GET', `/cards/${oldCard.id}`)).body.card.state, 'withdrawn');
    assert.match((await f.pm('GET', `/cards/${oldCard.id}`)).body.card.withdrawReason, /新等待 Owner 卡/);
    assert.equal((await f.pm('GET', `/cards/${newCard.id}`)).body.card.state, 'pending');
    const pending = (await f.pm('GET', `/cards?state=pending&ticket=${ticket.id}&limit=20`)).body.cards;
    assert.deepEqual(pending.map(card => card.id), [newCard.id]);

    // Replaying the PM operation is a read of the original response, not a
    // second withdrawal or a second card.
    const replay = await f.pm('POST', '/cards', {
      opId: 't050-replay-card-0001', ticket: ticket.id, kind: 'plan', todo: '重放卡', ifNot: '不应新增', try: { none: '不用试' }, notify: 'silent',
    });
    const replayAgain = await f.pm('POST', '/cards', {
      opId: 't050-replay-card-0001', ticket: ticket.id, kind: 'plan', todo: '重放卡', ifNot: '不应新增', try: { none: '不用试' }, notify: 'silent',
    });
    assert.equal(replay.status, 201);
    assert.deepEqual(replayAgain.body, replay.body);
    assert.equal((await f.pm('GET', `/cards/${newCard.id}`)).body.card.state, 'withdrawn');
    assert.equal((await f.pm('GET', `/cards/${replay.body.card.id}`)).body.card.state, 'pending');
  } finally { stop(f); }
});

test('T-050: a pending voice message rejects the card before STT finishes', async () => {
  const f = await collabFamily();
  let resolve;
  try {
    const { ticket, card } = await projectAndWaitingCard(f, 'T-050 voice timing');
    f.nweb.app.chat.setBridges({ stt: {
      available: true,
      transcribe: () => new Promise(done => { resolve = done; }),
    } });
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    const sent = await sendVoiceUnderCard(f, home, card.id);
    assert.equal(sent.status, 201);
    const immediate = (await f.pm('GET', `/cards/${card.id}`)).body.card;
    assert.equal(immediate.state, 'answered');
    assert.equal(immediate.answer.ok, false);
    resolve({ text: '转写完成' });
    await f.nweb.app.chat.transcriber.idle();
    const lines = (await f.b.alice.req('GET', `/api/collab/lines?card=${card.id}`)).body.lines;
    assert.deepEqual(lines.map(line => line.input), ['voice']);
    assert.equal(lines[0].text, '转写完成');
    assert.equal(ticket.state, 'run');
  } finally {
    resolve?.({ text: '' });
    stop(f);
  }
});

test('T-050: a plain ticket reference does not guess which pending card to reject', async () => {
  const f = await collabFamily();
  try {
    const { ticket, card } = await projectAndWaitingCard(f, 'T-050 ticket reference');
    const home = (await f.b.alice.req('GET', '/api/collab')).body.homeConvUid;
    const sent = await say(f.b.alice, home, '工单范围的补充', { collabRef: { kind: 'ticket', id: ticket.id } });
    assert.equal(sent.status, 201);
    assert.equal((await f.pm('GET', `/cards/${card.id}`)).body.card.state, 'pending');
    assert.equal((await f.pm('GET', '/inbox?state=all&limit=100')).body.items.some(item => item.kind === 'card_reply'), false);
  } finally { stop(f); }
});

test('T-050: silent import keeps multiple historical pending cards on one ticket', async () => {
  const f = await collabFamily();
  try {
    const result = await f.pm('POST', '/import', {
      opId: f.op(),
      projects: [{ id: 'nweb', name: 'NWEB' }],
      tickets: [{ id: 'T-050', project: 'nweb', title: '历史卡' }],
      cards: [
        { id: 'C-050', ticket: 'T-050', kind: 'plan', todo: '第一版', ifNot: '暂停', try: { none: '不用试' } },
        { id: 'C-051', ticket: 'T-050', kind: 'plan', todo: '第二版', ifNot: '暂停', try: { none: '不用试' } },
      ],
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true, JSON.stringify(result.body));
    const cards = (await f.pm('GET', '/cards?state=pending&ticket=T-050&limit=20')).body.cards;
    assert.deepEqual(cards.map(card => card.id).sort(), ['C-050', 'C-051']);
  } finally { stop(f); }
});
