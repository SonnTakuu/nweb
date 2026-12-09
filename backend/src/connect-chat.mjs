// 跨 App 聊天面（core connect v1 /chat，T-372）在 NWEB 的接线：直接用现有聊天服务（chat/service.mjs）和实时通道，不另存、不另写一套。
// 只认两条会话：「我和妻子」（单聊；妻子 = 人物图里「我」这个账户节点的未结束伴侣线另一头的账户）、「我和 Sora」（本人最早的主助手会话，没有就建）。
// 返回对外形状：会话 { id, uid, type, title, members:[{sub,displayName}], lastSeq, readSeq, peerReadSeq, unread, hasUnread }；
// 消息 { id, seq, senderSub, senderType, senderName, mine, kind, body, createdAt, clientId, status, recalled, mediation?, file?, system?:{code,actorId} }（sub = 本地用户号字符串，和 OIDC 的 sub 一致）。
const SPOUSE_SQL = `SELECT o.user_id AS uid FROM nweb_person me
  JOIN nweb_person_edge e ON e.kind = 'partner' AND e.ended = 0 AND e.deleted_at IS NULL AND (e.from_id = me.id OR e.to_id = me.id)
  JOIN nweb_person o ON o.id = CASE WHEN e.from_id = me.id THEN e.to_id ELSE e.from_id END
  WHERE me.user_id = ? AND me.deleted_at IS NULL AND o.deleted_at IS NULL AND o.user_id IS NOT NULL ORDER BY e.id LIMIT 1`;
const ASSISTANT_SQL = `SELECT c.uid FROM nweb_chat_conv c JOIN nweb_chat_member m ON m.conv_id = c.id
  WHERE c.type = 'assistant' AND c.agent_bot IS NULL AND m.user_id = ? AND m.left_ms IS NULL ORDER BY c.id LIMIT 1`;

const sub = (id) => String(id);
const convOf = (v) => ({
  id: v.id, uid: v.id, type: v.type, title: v.title,
  members: v.members.map((m) => ({ sub: sub(m.id), displayName: m.displayName })),
  lastSeq: v.lastSeq, readSeq: v.readSeq, peerReadSeq: v.peerReadSeq, unread: v.unreadCount, hasUnread: v.unread,
});
const messageOf = (v) => ({
  id: v.id, seq: v.seq, senderSub: v.sender.type === 'user' ? sub(v.sender.id) : v.sender.type, senderType: v.sender.type, senderName: v.sender.displayName,
  mine: v.mine, kind: v.kind, body: v.text, createdAt: v.createdAt, clientId: v.clientId, status: v.status, recalled: v.recalled,
  ...(v.mediation ? { mediation: v.mediation } : {}), ...(v.file ? { file: v.file } : {}),
  ...(v.system ? { system: { code: v.system.code, actorId: v.system.actorId === null || v.system.actorId === undefined ? null : sub(v.system.actorId) } } : {}),
});

export function createConnectChat({ db, chat, hub }) {
  const spouseRow = db.prepare(SPOUSE_SQL);
  const assistantRow = db.prepare(ASSISTANT_SQL);
  function conversations(userId) {
    const spouseId = spouseRow.get(userId)?.uid ?? null;
    const a = assistantRow.get(userId);
    return {
      spouse: spouseId ? convOf(chat.createDm(userId, spouseId).conversation) : null,
      assistant: convOf(a ? chat.get(userId, a.uid) : chat.createAssistantConv(userId).conversation),
    };
  }
  return {
    conversations,
    messages(userId, cid, { before = null, limit } = {}) {
      const r = chat.messages(userId, cid, { before, ...(limit ? { limit: Math.min(limit, 100) } : {}) });
      return { items: r.items.map(messageOf), hasMoreBefore: r.hasMoreBefore };
    },
    async send(userId, cid, b) {
      const { kind, text, fileId, clientId, urgent } = b;
      const res = await chat.send(userId, cid, { kind, text, fileId, clientId, urgent });
      return res.mediation ? { mediation: res.mediation, created: res.created } : { message: messageOf(res.message), created: res.created };
    },
    read: (userId, cid, seq) => chat.read(userId, cid, seq),
    events: (userId, { lastEventId }) => hub.connect(userId, { lastEventId }).stream,
    // 事件里的消息、会话换成和上面 REST 一样的形状（其余事件原样）。
    eventData(type, d) {
      if (d.message?.sender) return { ...d, message: messageOf(d.message) };
      if (d.conversation?.members) return { ...d, conversation: convOf(d.conversation) };
      return d;
    },
    presence: (userId, b) => hub.setPresence(userId, b.connectionId, { conversationId: b.conversationId ?? null, visible: b.visible, active: b.active }),
    unread(userId) {
      const { spouse, assistant } = conversations(userId);
      return { count: (spouse?.unread ?? 0) + assistant.unread };
    },
    mediation: {
      pref: (u, cid) => chat.mediation.pref(u, cid),
      setPref: (u, cid, enabled) => chat.mediation.setPref(u, cid, enabled),
      batch: (u, cid) => chat.mediation.batchFor(u, cid),
      confirm: (u, cid, o) => chat.mediation.confirm(u, cid, o),
      revise: (u, cid, o) => chat.mediation.revise(u, cid, o),
      answer: (u, cid, o) => chat.mediation.answer(u, cid, o),
      cancel: (u, cid) => chat.mediation.cancel(u, cid),
    },
  };
}
