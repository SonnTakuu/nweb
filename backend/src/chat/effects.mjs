// 消息效果（0.6.5，05-聊天.md §24）：iMessage 那种「带效果发送」。后端只校验、存、原样传递；播放与「播放过没有」全在前端（本机）。
//
// effect = { kind: 'bubble' | 'screen', name }
//   bubble（气泡效果）：slam 重击、loud 大声、gentle 轻柔、invisible 隐形墨水
//   screen（全屏效果）：echo、spotlight、balloons、confetti、love、lasers、fireworks、celebration
// 允许矩阵（按消息类型）：text → bubble / screen（纯 emoji 也是 text）；image / voice → 只有 bubble；file、card、system → 都不行。
// 纯函数，不碰库（存储在 store/chat.mjs 的 effect_kind / effect_name 两列，迁移 v45）。

export const EFFECTS = Object.freeze({
  bubble: Object.freeze(['slam', 'loud', 'gentle', 'invisible']),
  screen: Object.freeze(['echo', 'spotlight', 'balloons', 'confetti', 'love', 'lasers', 'fireworks', 'celebration']),
});
export const EFFECT_KINDS_BY_MSG = Object.freeze({
  text: Object.freeze(['bubble', 'screen']),
  image: Object.freeze(['bubble']),
  voice: Object.freeze(['bubble']),
});
// 内容在摘要（推送正文、会话列表的 lastMessage、引用摘要）里要藏起来的效果。
export const HIDDEN_EFFECTS = Object.freeze(['invisible']);

// 校验请求里的 effect。返回 { effect: {kind, name} | null } 或 { error: 'bad_effect' | 'effect_not_allowed' }。
//   undefined / null → 没有效果；形状不对、kind / name 不认识 → bad_effect；这种消息类型不能带这种效果 → effect_not_allowed。
export function checkEffect(raw, msgKind) {
  if (raw === undefined || raw === null) return { effect: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'bad_effect' };
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('name')) return { error: 'bad_effect' };
  const { kind, name } = raw;
  if (typeof kind !== 'string' || !Object.hasOwn(EFFECTS, kind)) return { error: 'bad_effect' };
  if (typeof name !== 'string' || !EFFECTS[kind].includes(name)) return { error: 'bad_effect' };
  if (!(EFFECT_KINDS_BY_MSG[msgKind] ?? []).includes(kind)) return { error: 'effect_not_allowed' };
  return { effect: { kind, name } };
}

export const EFFECT_ERROR_TEXT = Object.freeze({
  bad_effect: 'effect 要是 {kind, name}：kind 只能是 bubble 或 screen，name 要在对应的列表里',
  effect_not_allowed: '这种消息不能带这个效果（全屏效果只能用在文字消息上；文件、通知、系统消息不能带效果）',
});

// 库里的两列 → 对外形状。撤回的消息恒为 null（撤回时列也清空了，这里再保险一次）。
export function effectOf(row) {
  if (!row || row.recalled_ms !== null || !row.effect_kind || !row.effect_name) return null;
  return { kind: row.effect_kind, name: row.effect_name };
}

// 摘要要不要藏原文：→ { kind: 'effect', name } | null。
export function hiddenPreview(row) {
  const e = effectOf(row);
  return e && e.kind === 'bubble' && HIDDEN_EFFECTS.includes(e.name) ? { kind: 'effect', name: e.name } : null;
}
