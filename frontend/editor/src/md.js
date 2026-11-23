// Markdown ⇄ ProseMirror 文档。存储仍是 Markdown；往返无损的做法：
//  1. 先用 markdown-it（与前端渲染一致地关掉 setext 标题、缩进代码、HTML、实体、引用定义）切出顶层块，记下每块的原文和块前的分隔原文；
//  2. 每块单独转成 ProseMirror 节点，并做安全检查：节点重新序列化后，(a) 再解析结构相同，(b) 用页面的渲染函数渲染出的 HTML 与原文相同；
//     不满足的块（编辑器不认识的写法）整块变成「原样保留块」（raw_block，不可编辑，序列化时原样输出）；
//  3. 序列化时，没被改过的顶层块（节点对象没变）原样输出原文和分隔，被改过或新加的块才重新生成。
// 所以「解析 → 不编辑 → 序列化」逐字节相等；改过的块按 serializer 的规范化输出（清单见 README）。
import MarkdownIt from "markdown-it";
import { MarkdownParser, MarkdownSerializer, MarkdownSerializerState } from "prosemirror-markdown";
import { schema } from "./schema.js";

// ---------- markdown-it：与前端 md()（kit/nweb.tpl.html）对齐 ----------
const mdit = new MarkdownIt("default", { html: false, linkify: true, breaks: true, typographer: false });
mdit.disable(["lheading", "code", "html_block", "html_inline", "entity", "reference"]);
mdit.validateLink = (u) => /^(https?:|mailto:)/i.test(String(u).trim()) || /^\/api\/(posts|public)\/att\//.test(String(u).trim());
// ==高亮==（前端渲染支持）
mdit.inline.ruler.before("emphasis", "nw_mark", (state, silent) => {
  const s = state.src, p = state.pos;
  if (s.charCodeAt(p) !== 0x3d || s.charCodeAt(p + 1) !== 0x3d) return false;
  const end = s.indexOf("==", p + 2);
  if (end < 0 || end === p + 2 || /\s/.test(s[p + 2]) || s.slice(p + 2, end).includes("\n")) return false;
  if (!silent) {
    state.push("mark_open", "mark", 1).markup = "==";
    const oldMax = state.posMax; state.pos = p + 2; state.posMax = end; state.md.inline.tokenize(state); state.posMax = oldMax;
    state.push("mark_close", "mark", -1).markup = "==";
  }
  state.pos = end + 2; return true;
});

// $行内公式$ 与 $$ 块公式（前端渲染用 KaTeX；规则与 kit/nweb.tpl.html 的 md() 一致：开头 $ 后不是空白，结尾 $ 前不是空白或反斜杠、后面不是数字）
const MATHI = /^\$(?=[^\s$])([^$\n]*?[^\s$\\])\$(?!\d)/;
mdit.inline.ruler.before("escape", "nw_math", (state, silent) => {
  if (state.src.charCodeAt(state.pos) !== 0x24) return false;
  const m = MATHI.exec(state.src.slice(state.pos));
  if (!m) return false;
  if (!silent) { const t = state.push("math_inline", "math", 0); t.content = m[1]; t.markup = "$"; }
  state.pos += m[0].length; return true;
});
mdit.block.ruler.before("fence", "nw_mathb", (state, start, end, silent) => {
  const line = (n) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  if (state.sCount[start] - state.blkIndent >= 4 || !/^\$\$\s*$/.test(line(start))) return false;
  let n = start + 1; while (n < end && !/^\$\$\s*$/.test(line(n))) n++;
  if (n >= end) return false;
  if (silent) return true;
  const t = state.push("math_block", "div", 0);
  t.content = state.getLines(start + 1, n, state.sCount[start], false); t.map = [start, n + 1]; t.markup = "$$";
  state.line = n + 1; return true;
}, { alt: ["paragraph", "reference", "blockquote", "list"] });

function listIsTight(tokens, i) { while (++i < tokens.length) if (tokens[i].type !== "list_item_open") return tokens[i].hidden; return false; }
const alignOf = (tok) => { const st = tok.attrGet && tok.attrGet("style"); const m = st && /text-align:(\w+)/.exec(st); return m ? m[1] : null; };

export const parser = new MarkdownParser(schema, mdit, {
  blockquote: { block: "blockquote" },
  paragraph: { block: "paragraph" },
  list_item: { block: "list_item" },
  bullet_list: { block: "bullet_list", getAttrs: (tok, toks, i) => ({ tight: listIsTight(toks, i), bullet: tok.markup || "-" }) },
  ordered_list: { block: "ordered_list", getAttrs: (tok, toks, i) => ({ order: +tok.attrGet("start") || 1, tight: listIsTight(toks, i), delim: (tok.markup || ".").slice(-1) }) },
  heading: { block: "heading", getAttrs: (tok) => ({ level: +tok.tag.slice(1) }) },
  fence: { block: "code_block", getAttrs: (tok) => ({ lang: (tok.info || "").trim(), fence: tok.markup || "```" }), noCloseToken: true },
  hr: { node: "horizontal_rule", getAttrs: (tok) => ({ markup: tok.markup || "---" }) },
  image: { node: "image", getAttrs: (tok) => ({ src: tok.attrGet("src"), title: tok.attrGet("title") || null, alt: tok.content || "" }) },
  hardbreak: { node: "hard_break" },
  softbreak: { node: "hard_break" },
  em: { mark: "em" },
  strong: { mark: "strong" },
  s: { mark: "strike" },
  mark: { mark: "mark" },
  link: { mark: "link", getAttrs: (tok) => ({ href: tok.attrGet("href"), title: tok.attrGet("title") || null, auto: tok.markup === "linkify" || tok.markup === "autolink" }) },
  code_inline: { mark: "code", noCloseToken: true },
  math_inline: { mark: "math", noCloseToken: true },
  math_block: { block: "math_block", noCloseToken: true },
  table: { block: "table" },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: "table_row" },
  th: { block: "table_header", getAttrs: (tok) => ({ align: alignOf(tok) }) },
  td: { block: "table_cell", getAttrs: (tok) => ({ align: alignOf(tok) }) },
});

// 任务列表：列表项第一段以 [ ] / [x] 开头 → list_item.checked
function tasks(node) {
  if (node.isTextblock || node.isLeaf) return node;
  const kids = []; node.forEach((c) => kids.push(tasks(c)));
  let attrs = node.attrs;
  if (node.type === schema.nodes.list_item && kids.length && kids[0].type === schema.nodes.paragraph) {
    const p = kids[0], f = p.firstChild;
    const m = f && f.isText && !f.marks.length && /^\[([ xX])\](?: |$)/.exec(f.text);
    if (m) {
      const rest = f.text.slice(m[0].length);
      const inl = []; if (rest) inl.push(f.withText(rest)); for (let i = 1; i < p.childCount; i++) inl.push(p.child(i));
      kids[0] = p.type.create(p.attrs, inl);
      attrs = { ...attrs, checked: m[1] !== " ", xmark: m[1] };
    }
  }
  return node.type.create(attrs, kids, node.marks);
}

// ---------- 序列化 ----------
const isWord = (c) => c != null && /[\p{L}\p{N}]/u.test(c);
// 最少转义：只转义按我们的语法会被当成标记的字符
function esc(str, startOfLine) {
  if (this.inAutolink) return str;
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const c = str[i], n = str[i + 1];
    if (c === "\\" && n && /[\\`*_{}\[\]()#+\-.!~>|]/.test(n)) out += "\\\\";
    else if (c === "`" || c === "*") out += "\\" + c;
    else if (c === "_" && !(isWord(str[i - 1]) && isWord(n))) out += "\\_";
    else if (c === "~" && n === "~") { out += "\\~\\~"; i++; }
    else if (c === "[" && /^\[[^\]\n]*\][(\[]/.test(str.slice(i))) out += "\\[";
    else if (c === "$" && str.indexOf("$", i + 1) > i) out += "\\$";   // 免得两个 $ 之间变成公式
    else out += c;
  }
  const sol = startOfLine || this.out === "" || this.out.endsWith("\n" + this.delim) || (this.out.endsWith("\n") && !this.delim);
  if (sol) {
    out = out.replace(/^(\s*)(#{1,6})(\s|$)/, "$1\\$2$3").replace(/^(\s*)([-+])(\s|$)/, "$1\\$2$3").replace(/^(\s*)>/, "$1\\>")
      .replace(/^(\s*\d{1,9})([.)])(\s|$)/, "$1\\$2$3").replace(/^(\s*)(`{3,}|~{3,})/, (m, a, b) => a + "\\" + b)
      .replace(/^(\s*)([-_])(\s*\2){2,}\s*$/, (m, a) => a + "\\" + m.slice(a.length));
  }
  return out;
}
MarkdownSerializerState.prototype.esc = esc;

function isPlainURL(link, parent, index, side) {
  if (!link.attrs.auto) return false;
  const content = parent.child(index + (side < 0 ? -1 : 0));
  if (!content.isText || content.marks[content.marks.length - 1] !== link) return false;
  const t = content.text, h = link.attrs.href;
  if (t !== h && "http://" + t !== h && "https://" + t !== h && "mailto:" + t !== h) return false;
  if (index === (side < 0 ? 1 : parent.childCount - 1)) return true;
  const next = parent.child(index + (side < 0 ? -2 : 1));
  return !link.isInSet(next.marks);
}
const backticks = (s) => { let m, re = /`+/g, len = 0; while ((m = re.exec(s))) len = Math.max(len, m[0].length); return len; };

function cellMd(state, cell) {
  const sub = new MarkdownSerializerState(state.nodes, state.marks, state.options);
  sub.renderInline(cell);
  return sub.out.replace(/\n/g, " ").replace(/(^|[^\\])\|/g, "$1\\|").trim();
}

export const serializer = new MarkdownSerializer({
  blockquote(state, node) { state.wrapBlock("> ", null, node, () => state.renderContent(node)); },
  code_block(state, node) {
    const txt = node.textContent, ch = (node.attrs.fence || "```")[0];
    const n = Math.max(3, backticks(ch === "`" ? txt : txt.replace(/[^~]/g, (x) => (x === "~" ? "`" : " "))) + 1);
    const f = (ch === "~" ? "~" : "`").repeat(Math.max(n, (node.attrs.fence || "```").length));
    state.write(f + (node.attrs.lang || "") + "\n");
    state.text(txt, false);
    state.ensureNewLine(); state.write(f); state.closeBlock(node);
  },
  heading(state, node) { state.write("#".repeat(node.attrs.level) + " "); state.renderInline(node, false); state.closeBlock(node); },
  horizontal_rule(state, node) { state.write(node.attrs.markup || "---"); state.closeBlock(node); },
  bullet_list(state, node) { state.renderList(node, "  ", () => (node.attrs.bullet || "-") + " "); },
  ordered_list(state, node) {
    const start = node.attrs.order || 1, d = node.attrs.delim || ".", maxW = String(start + node.childCount - 1).length + 2;
    state.renderList(node, " ".repeat(maxW), (i) => String(start + i) + d + " ");
  },
  list_item(state, node) { if (node.attrs.checked != null) state.write("[" + (node.attrs.checked ? (node.attrs.xmark === "X" ? "X" : "x") : " ") + "] "); state.renderContent(node); },
  paragraph(state, node) { state.renderInline(node); state.closeBlock(node); },
  image(state, node) { state.write("![" + state.esc(node.attrs.alt || "") + "](" + node.attrs.src + (node.attrs.title ? ' "' + node.attrs.title.replace(/"/g, '\\"') + '"' : "") + ")"); },
  hard_break(state, node, parent, index) {
    for (let i = index + 1; i < parent.childCount; i++) if (parent.child(i).type !== node.type) { state.write("\n"); return; }
  },
  text(state, node) { state.text(node.text, !state.inAutolink); },
  table(state, node) {
    const rows = []; node.forEach((r) => { const cs = []; r.forEach((c) => cs.push(cellMd(state, c))); rows.push(cs); });
    const n = Math.max(...rows.map((r) => r.length)), al = [];
    for (let j = 0; j < n; j++) { const c = node.firstChild.maybeChild(j); al.push(c ? c.attrs.align : null); }
    const line = (cs) => "| " + Array.from({ length: n }, (_, j) => cs[j] || "").join(" | ") + " |";
    const sep = "| " + al.map((a) => (a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---")).join(" | ") + " |";
    const out = [line(rows[0] || []), sep].concat(rows.slice(1).map(line));
    out.forEach((l, i) => { state.write(l); if (i < out.length - 1) state.ensureNewLine(); });
    state.closeBlock(node);
  },
  math_block(state, node) { state.write("$$\n"); state.text(node.textContent, false); state.ensureNewLine(); state.write("$$"); state.closeBlock(node); },
  raw_block(state, node) { state.text(node.attrs.src, false); state.closeBlock(node); },
}, {
  em: { open: "*", close: "*", mixable: true, expelEnclosingWhitespace: true },
  strong: { open: "**", close: "**", mixable: true, expelEnclosingWhitespace: true },
  strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
  mark: { open: "==", close: "==", mixable: true, expelEnclosingWhitespace: true },
  link: {
    open(state, mark, parent, index) { state.inAutolink = isPlainURL(mark, parent, index, 1); return state.inAutolink ? "" : "["; },
    close(state, mark, parent, index) {
      const a = state.inAutolink; state.inAutolink = undefined;
      return a ? "" : "](" + mark.attrs.href.replace(/[()"\s]/g, (c) => encodeURIComponent(c)) + (mark.attrs.title ? ' "' + mark.attrs.title.replace(/"/g, '\\"') + '"' : "") + ")";
    },
    mixable: false,
  },
  math: { open: "$", close: "$", escape: false },
  code: {
    open(_s, _m, parent, index) { return bt(parent.child(index), -1); },
    close(_s, _m, parent, index) { return bt(parent.child(index - 1), 1); },
    escape: false,
  },
}, { strict: true, tightLists: true });
function bt(node, side) {
  let ticks = /`+/g, m, len = 0;
  if (node.isText) while ((m = ticks.exec(node.text))) len = Math.max(len, m[0].length);
  let r = len > 0 && side > 0 ? " `" : "`";
  for (let i = 0; i < len; i++) r += "`";
  if (len > 0 && side < 0) r += " ";
  return r;
}

// ---------- 顶层块切分 + 原文保留 ----------
const SRC = new WeakMap();   // 顶层节点 → { src, sep }
export const srcOf = (n) => SRC.get(n);

const RAWPAT = [
  /^\s{0,3}\[[^\]\n]+\]:\s*\S/m,          // 引用式链接的定义
  /\[[^\]\n]+\]\[[^\]\n]*\]/,              // 引用式链接 [文字][名字]
  /<\/?[a-zA-Z][^>\n]*>/,                  // 看起来像 HTML（前端当文字显示，编辑器分不清，原样保留）
];
const codeFree = (s) => s.replace(/^\s{0,3}(`{3,}|~{3,})[\s\S]*?^\s{0,3}\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "");

export function serializeBlock(node) { return serializer.serialize(schema.topNodeType.create(null, node.attrs.sep != null ? node.type.create({ ...node.attrs, sep: null }, node.content, node.marks) : node)); }

function blockOK(node, src, render) {
  if (!node) return false;
  if (RAWPAT.some((r) => r.test(codeFree(src)))) return false;
  let ser;
  try { ser = serializeBlock(node); } catch (_) { return false; }
  let again;
  try { again = parseBlocks(ser, null, true); } catch (_) { return false; }
  if (again.length !== 1 || !again[0].eq(node)) return false;
  if (render) { try { if (render(ser) !== render(src)) return false; } catch (_) { return false; } }
  return true;
}

// 只切块并转节点（不做安全检查），给安全检查自己用
function parseBlocks(src, render, plain) {
  const toks = mdit.parse(src, {});
  const lines = src.split("\n"), lineStart = [0];
  for (let i = 0; i < lines.length; i++) lineStart.push(lineStart[i] + lines[i].length + 1);
  const ranges = [];
  for (const t of toks) if (t.level === 0 && t.nesting >= 0 && t.map && t.type !== "inline") {
    let [a, b] = t.map; while (b > a + 1 && /^\s*$/.test(lines[b - 1])) b--;
    ranges.push([lineStart[a], lineStart[b - 1] + lines[b - 1].length]);
  }
  const out = []; let prev = 0;
  for (const [s, e] of ranges) {
    const bsrc = src.slice(s, e), sep = src.slice(prev, s); prev = e;
    let node = null;
    try { const d = parser.parse(bsrc); if (d.childCount === 1) node = tasks(d.firstChild); } catch (_) { node = null; }
    if (plain && !node) throw new Error("bad block");
    if (!plain) {
      if (!blockOK(node, bsrc, render)) node = schema.nodes.raw_block.create({ src: bsrc });
      node = node.type.create({ ...node.attrs, sep }, node.content, node.marks);   // 块前的分隔记在节点上：内容被改了也沿用原来的空行
      SRC.set(node, { src: bsrc, sep });
    }
    out.push(node);
  }
  out.trail = src.slice(prev);
  return out;
}

export function parse(src, render) {
  src = String(src == null ? "" : src);
  const nodes = parseBlocks(src, render, false);
  const doc = schema.topNodeType.create({ trail: nodes.trail }, nodes.length ? nodes : [schema.nodes.paragraph.create()]);
  return doc;
}

export function serialize(doc) {
  let out = "", first = true;
  doc.forEach((child) => {
    const info = SRC.get(child), sp = child.attrs.sep;
    if (!info && child.type === schema.nodes.paragraph && child.childCount === 0) return;   // 空段落不写
    const sep = first ? (sp && /^\s*$/.test(sp) ? sp : "") : (sp && sp.includes("\n") && /^\s*$/.test(sp) ? sp : "\n\n");
    out += sep + (info ? info.src : serializeBlock(child)); first = false;
  });
  // 第一块的分隔（开头的空行）只在第一块是原文时保留
  return out + (doc.attrs.trail || "");
}

// 纯文本像不像 Markdown（粘贴时用）
export function looksLikeMarkdown(t) {
  return /(^|\n)\s{0,3}(#{1,6}\s|>\s?|[-*+]\s|\d{1,9}[.)]\s|```|~~~|\|.*\|)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)/.test(t);
}
