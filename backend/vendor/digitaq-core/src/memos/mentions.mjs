// @ 提醒的识别（纯函数）。推送（push.mjs）和收件箱（store/memos.mjs）共用同一条规则。
//
// 文字里 @ 了哪些 Memos 用户名（小写、去重）。规则：
// - 用户名照 Memos 的规则：字母数字开头结尾，中间可有连字符，1–32 位；
// - @ 前面是开头或非「字母数字 . _ % + - @」（排除 person@example.invalid 这类邮箱）；
// - 用户名后面紧跟的不能还是字母数字（太长的不算）。
// 0.26.2 没有 @ 提醒（没有解析、没有通知），这是 NWeb 的扩展。
const MENTION = /(^|[^A-Za-z0-9._%+\-@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,30}[A-Za-z0-9])?)(?![A-Za-z0-9])/g;
export function findMentions(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(MENTION)) out.add(m[2].toLowerCase());
  return [...out];
}
