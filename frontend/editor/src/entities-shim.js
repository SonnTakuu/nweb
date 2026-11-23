// markdown-it 只在链接地址、代码块语言等少数地方用 entities 解码；编辑器关掉了实体规则（和前端一致：&amp; 照原文显示），
// 所以这里用一个小实现代替 2 万多字节的完整实体表：只认数字实体和最常见的几个。
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeHTML(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1); try { return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; } catch (_) { return m; } }
    return Object.prototype.hasOwnProperty.call(NAMED, e.toLowerCase()) ? NAMED[e.toLowerCase()] : m;
  });
}
export const decodeHTMLStrict = decodeHTML;
