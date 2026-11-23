// NWEB 动态编辑器（所见即所得，存储 Markdown）。window.NWEDIT.create(o) → 编辑器实例。
// o: { mount, md, t(key,vars), ic(name)→svg, render(md)→html（页面的渲染函数，用来判断编辑器是否完全理解某一块）,
//      onChange(md), onSubmit(), onFiles(files), tags()→Promise<string[]>, bar（工具条容器）, barMode: "top"|"bottom", lang }
import { EditorState, Plugin, PluginKey, TextSelection, NodeSelection, Selection } from "prosemirror-state";
import { EditorView, Decoration, DecorationSet } from "prosemirror-view";
import { Slice, Fragment } from "prosemirror-model";
import { keymap } from "prosemirror-keymap";
import { history, undo, redo, undoDepth, redoDepth } from "prosemirror-history";
import { baseKeymap, toggleMark, setBlockType, wrapIn, lift, chainCommands, exitCode } from "prosemirror-commands";
import { inputRules, InputRule, textblockTypeInputRule, wrappingInputRule, undoInputRule } from "prosemirror-inputrules";
import { wrapInList, splitListItem, liftListItem, sinkListItem } from "prosemirror-schema-list";
import { findWrapping } from "prosemirror-transform";
import { gapCursor } from "prosemirror-gapcursor";
import { dropCursor } from "prosemirror-dropcursor";
import { tableEditing, goToNextCell, addRowAfter, deleteRow, addColumnAfter, deleteColumn, deleteTable, isInTable, selectedRect, TableView, fixTables } from "prosemirror-tables";
import { schema } from "./schema.js";
import { parse, serialize, looksLikeMarkdown, serializeBlock } from "./md.js";

const N = schema.nodes, M = schema.marks;
const LANGS = ["", "mermaid", "js", "ts", "py", "sh", "go", "sql", "css", "html", "json", "yaml", "md", "java", "c", "cpp", "rust", "swift", "kotlin", "diff"];
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const URLRE = /^(https?:\/\/|mailto:)\S+$/i;

// ---------- 输入规则 ----------
function markRule(re, type, open, getAttrs) {
  // re 的第 1 组是整段标记（含两边记号），第 2 组是里面的文字；close = 整段 - open - 文字
  return new InputRule(re, (state, m, start, end) => {
    const full = m[1], inner = m[2], close = full.length - open - inner.length;
    const s = start + m[0].length - full.length;            // 整段标记在文档里的起点
    if (state.doc.rangeHasMark(s, end, M.code)) return null;
    const attrs = getAttrs ? getAttrs(m) : null;
    if (getAttrs && !attrs) return null;
    const tr = state.tr;
    tr.delete(s + open + inner.length, end);                   // 收尾记号（最后一个字符还没进文档）
    tr.delete(s, s + open);
    tr.addMark(s, s + inner.length, type.create(attrs));
    tr.removeStoredMark(type);
    return tr;
  }, { inCodeMark: false });
}
function taskRule() {
  return new InputRule(/^\[( |x|X)\]\s$/, (state, m, start, end) => {
    const $s = state.doc.resolve(start);
    if ($s.parent.type !== N.paragraph) return null;
    const tr = state.tr.delete(start, end), on = m[1] !== " ";
    for (let d = $s.depth - 1; d > 0; d--) {
      const n = $s.node(d);
      if (n.type === N.list_item) {
        if ($s.index(d) !== 0) break;
        tr.setNodeMarkup($s.before(d), null, { ...n.attrs, checked: on });
        return tr;
      }
    }
    const $f = tr.doc.resolve(start), range = $f.blockRange(), wrap = range && findWrapping(range, N.bullet_list);
    if (!wrap) return null;
    tr.wrap(range, wrap);
    tr.setNodeMarkup(range.start + 1, null, { checked: on });
    return tr;
  });
}
function hrRule() {
  return new InputRule(/^(---|\*\*\*|___)\s$/, (state, m, start, end) => {
    const $s = state.doc.resolve(start);
    if ($s.parent.type !== N.paragraph || $s.parentOffset !== 0) return null;
    const p = $s.before(), tr = state.tr;
    tr.replaceWith(p, $s.after(), [N.horizontal_rule.create({ markup: m[1] }), N.paragraph.create()]);
    tr.setSelection(TextSelection.create(tr.doc, p + 2));
    return tr;
  });
}
function rules() {
  return inputRules({ rules: [
    textblockTypeInputRule(/^(#{1,6})\s$/, N.heading, (m) => ({ level: m[1].length })),
    wrappingInputRule(/^\s*>\s$/, N.blockquote),
    wrappingInputRule(/^\s*([-+*])\s$/, N.bullet_list, (m) => ({ bullet: m[1] })),
    wrappingInputRule(/^(\d{1,9})([.)])\s$/, N.ordered_list, (m) => ({ order: +m[1], delim: m[2] }), (m, n) => n.childCount + n.attrs.order === +m[1]),
    taskRule(),
    textblockTypeInputRule(/^```([\w+#-]*)\s$/, N.code_block, (m) => ({ lang: m[1] || "" })),
    hrRule(),
    markRule(/(?:^|[^*\\])(\*\*([^*\s](?:[^*]*[^*\s])?)\*\*)$/, M.strong, 2),
    markRule(/(?:^|[^*\\])(\*([^*\s](?:[^*]*[^*\s])?)\*)$/, M.em, 1),
    markRule(/(?:^|[^~\\])(~~([^~\s](?:[^~]*[^~\s])?)~~)$/, M.strike, 2),
    markRule(/(?:^|[^`\\])(`([^`]+)`)$/, M.code, 1),
    markRule(/(?:^|[^$\\])(\$([^\s$](?:[^$\n]*[^\s$\\])?)\$)$/, M.math, 1),
    markRule(/(?:^|[^!\\])(\[([^\]\n]+)\]\(([^)\s]+)\))$/, M.link, 1, (m) => (URLRE.test(m[3]) ? { href: m[3] } : null)),
  ] });
}

// ---------- 命令 ----------
const textOf = ($f) => $f.parent.textBetween(0, $f.parentOffset, null, "￼");
function enterFence(state, dispatch) {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== N.paragraph || $from.parentOffset !== $from.parent.content.size) return false;
  const m = /^```([\w+#-]*)$/.exec($from.parent.textContent);
  if (!m) return false;
  if (dispatch) { const tr = state.tr.delete($from.start(), $from.end()); tr.setBlockType($from.start(), $from.start(), N.code_block, { lang: m[1] }); dispatch(tr.scrollIntoView()); }
  return true;
}
function enterMath(state, dispatch) {   // 段落里只有 $$ 时回车 → 公式块
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== N.paragraph || $from.parentOffset !== $from.parent.content.size || !/^\$\$$/.test($from.parent.textContent)) return false;
  if (dispatch) { const tr = state.tr.delete($from.start(), $from.end()); tr.setBlockType($from.start(), $from.start(), N.math_block); dispatch(tr.scrollIntoView()); }
  return true;
}
function insertMath(state, dispatch) {
  if (isInTable(state)) return false;
  if (dispatch) {
    const { $from } = state.selection, emptyPara = $from.depth === 1 && $from.parent.type === N.paragraph && !$from.parent.content.size, tr = state.tr;
    if (emptyPara) { tr.setBlockType($from.pos, $from.pos, N.math_block); }
    else { const pos = $from.after(1); tr.insert(pos, N.math_block.create()); tr.setSelection(TextSelection.create(tr.doc, pos + 1)); }
    dispatch(tr.scrollIntoView());
  }
  return true;
}
function enterHr(state, dispatch) {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== N.paragraph || $from.depth !== 1) return false;
  const m = /^(---|\*\*\*|___)$/.exec($from.parent.textContent);
  if (!m) return false;
  if (dispatch) { const p = $from.before(), tr = state.tr.replaceWith(p, $from.after(), [N.horizontal_rule.create({ markup: m[1] }), N.paragraph.create()]); tr.setSelection(TextSelection.create(tr.doc, p + 2)); dispatch(tr.scrollIntoView()); }
  return true;
}
function codeExit(state, dispatch) {   // 代码块最后连按两次回车（末尾两个空行）→ 跳出
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.type.spec.code || $from.parentOffset !== $from.parent.content.size || !/\n\n$/.test($from.parent.textContent)) return false;
  if (dispatch) { const tr = state.tr.delete($from.pos - 2, $from.pos); const after = tr.mapping.map($from.after()); tr.insert(after, N.paragraph.create()); tr.setSelection(TextSelection.create(tr.doc, after + 1)); dispatch(tr.scrollIntoView()); }
  return true;
}
function codeTab(state, dispatch) { const { $from } = state.selection; if (!$from.parent.type.spec.code) return false; if (dispatch) dispatch(state.tr.insertText("  ")); return true; }
function codeUntab(state, dispatch) {
  const { $from } = state.selection; if (!$from.parent.type.spec.code) return false;
  const txt = $from.parent.textContent, off = $from.parentOffset, ls = txt.lastIndexOf("\n", off - 1) + 1, m = /^ {1,2}|^\t/.exec(txt.slice(ls));
  if (m && dispatch) dispatch(state.tr.delete($from.start() + ls, $from.start() + ls + m[0].length));
  return true;
}
function hardBreak(state, dispatch) {
  if (isInTable(state)) return true;   // 表格单元格里不换行（GFM 表格一格只有一行）
  const { $from } = state.selection; if ($from.parent.type.spec.code) return false;
  if (dispatch) dispatch(state.tr.replaceSelectionWith(N.hard_break.create()).scrollIntoView());
  return true;
}
function nextCellOrRow(state, dispatch, view) {   // 表格里 Tab：到下一格；最后一格就加一行再过去
  if (!isInTable(state)) return false;
  if (goToNextCell(1)(state, dispatch)) return true;
  if (!dispatch) return true;
  addRowAfter(state, dispatch); if (view) goToNextCell(1)(view.state, view.dispatch);
  return true;
}
function setHeading(level) { return level ? setBlockType(N.heading, { level }) : setBlockType(N.paragraph); }
function markActive(state, type) { const { from, $from, to, empty } = state.selection; return empty ? !!type.isInSet(state.storedMarks || $from.marks()) : state.doc.rangeHasMark(from, to, type); }
function blockActive(state, type, attrs) {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) { const n = $from.node(d); if (n.type === type && (!attrs || Object.keys(attrs).every((k) => n.attrs[k] === attrs[k]))) return d; }
  return 0;
}
function listKind(state) {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type === N.list_item) { const l = $from.node(d - 1); return n.attrs.checked != null ? "task" : l.type === N.ordered_list ? "ol" : "ul"; }
  }
  return null;
}
// 列表切换：同类 → 取消；不同类 → 换类型；不在列表 → 包起来
function toggleList(kind) {
  return (state, dispatch) => {
    const cur = listKind(state), { $from } = state.selection;
    if (cur === kind) return liftListItem(N.list_item)(state, dispatch);
    if (cur) {
      if (!dispatch) return true;
      let d = $from.depth; while (d > 0 && $from.node(d).type !== N.list_item) d--;
      const listPos = $from.before(d - 1), list = $from.node(d - 1), tr = state.tr;
      const type = kind === "ol" ? N.ordered_list : N.bullet_list;
      tr.setNodeMarkup(listPos, type, kind === "ol" ? { order: 1, tight: list.attrs.tight, delim: "." } : { tight: list.attrs.tight, bullet: list.attrs.bullet || "-" });
      list.forEach((it, off) => { tr.setNodeMarkup(listPos + 1 + off, null, { ...it.attrs, checked: kind === "task" ? !!it.attrs.checked : null }); });
      dispatch(tr); return true;
    }
    const type = kind === "ol" ? N.ordered_list : N.bullet_list;
    return wrapInList(type)(state, dispatch && ((tr) => {
      if (kind === "task") { const $f = tr.selection.$from; for (let d = $f.depth; d > 0; d--) if ($f.node(d).type === N.list_item) { tr.setNodeMarkup($f.before(d), null, { checked: false }); break; } }
      dispatch(tr);
    }));
  };
}
function toggleQuote(state, dispatch) { return blockActive(state, N.blockquote) ? lift(state, dispatch) : wrapIn(N.blockquote)(state, dispatch); }
function toggleCode(state, dispatch) {
  const { $from } = state.selection;
  if ($from.parent.type === N.code_block) return setBlockType(N.paragraph)(state, dispatch);
  return setBlockType(N.code_block, { lang: "" })(state, dispatch);
}
function insertHr(state, dispatch) {
  if (dispatch) { const tr = state.tr.replaceSelectionWith(N.horizontal_rule.create()); dispatch(tr.scrollIntoView()); }
  return true;
}
function makeTable(rows, cols) {
  const row = (cell) => N.table_row.create(null, Array.from({ length: cols }, () => cell.createAndFill()));
  return N.table.create(null, [row(N.table_header)].concat(Array.from({ length: Math.max(0, rows - 1) }, () => row(N.table_cell))));
}
function insertTable(rows, cols) {
  return (state, dispatch) => {
    if (isInTable(state) || state.selection.$from.parent.type.spec.code) return false;
    if (dispatch) {
      const tr = state.tr, pos = state.selection.$from.depth > 0 ? state.selection.$from.after(1) : state.selection.from;
      const { $from } = state.selection, emptyPara = $from.depth === 1 && $from.parent.type === N.paragraph && !$from.parent.content.size;
      if (emptyPara) tr.replaceWith($from.before(1), $from.after(1), makeTable(rows, cols));
      else tr.insert(pos, makeTable(rows, cols));
      const at = (emptyPara ? $from.before(1) : pos) + 3;
      tr.setSelection(TextSelection.create(tr.doc, at));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}
function alignCol(align) {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    if (dispatch) {
      const r = selectedRect(state), tr = state.tr, seen = {};
      for (let row = 0; row < r.map.height; row++) for (let c = r.left; c < r.right; c++) {
        const p = r.map.map[row * r.map.width + c]; if (seen[p]) continue; seen[p] = 1;
        const cell = r.table.nodeAt(p); tr.setNodeMarkup(r.tableStart + p, null, { ...cell.attrs, align });
      }
      dispatch(tr);
    }
    return true;
  };
}
function curAlign(state) { if (!isInTable(state)) return null; const r = selectedRect(state), p = r.map.map[r.left], c = r.table.nodeAt(p); return c && c.attrs.align; }
function linkRange(state, pos) {
  const $p = state.doc.resolve(pos), parent = $p.parent, start = $p.start();
  let idx = $p.index(), off = $p.textOffset;
  let child = parent.maybeChild(idx); if ((!child || !M.link.isInSet(child.marks)) && off === 0 && idx > 0) { idx--; child = parent.child(idx); }
  const mk = child && M.link.isInSet(child.marks); if (!mk) return null;
  let s = idx, e = idx + 1;
  while (s > 0 && mk.isInSet(parent.child(s - 1).marks)) s--;
  while (e < parent.childCount && mk.isInSet(parent.child(e).marks)) e++;
  let from = start, to; for (let i = 0; i < s; i++) from += parent.child(i).nodeSize; to = from; for (let i = s; i < e; i++) to += parent.child(i).nodeSize;
  return { from, to, mark: mk };
}

// ---------- 节点视图 ----------
function liView(node, view, getPos) {
  const li = document.createElement("li"), content = document.createElement("div"); let cb = null;
  content.className = "pmli";
  const sync = (n) => {
    li.className = n.attrs.checked == null ? "" : "task";
    if (n.attrs.checked != null) {
      if (!cb) {
        cb = document.createElement("input"); cb.type = "checkbox"; cb.contentEditable = "false"; cb.className = "pmtk";
        cb.addEventListener("mousedown", (e) => e.preventDefault());
        cb.addEventListener("click", (e) => { e.preventDefault(); const p = getPos(), cur = view.state.doc.nodeAt(p); if (cur) view.dispatch(view.state.tr.setNodeMarkup(p, null, { ...cur.attrs, checked: !cur.attrs.checked })); });
        li.insertBefore(cb, content);
      }
      cb.checked = !!n.attrs.checked;
    } else if (cb) { cb.remove(); cb = null; }
  };
  li.appendChild(content); sync(node);
  return { dom: li, contentDOM: content, update(n) { if (n.type !== node.type) return false; node = n; sync(n); return true; }, stopEvent: (e) => !!cb && e.target === cb, ignoreMutation: (m) => (cb && m.target === cb) || (m.type === "attributes" && m.target === li) };
}
function codeView(o) {
  return (node, view, getPos) => {
    const dom = document.createElement("div"), head = document.createElement("div"), pre = document.createElement("pre"), code = document.createElement("code");
    dom.className = "mdcode pmcode"; head.className = "pmcodeh"; head.contentEditable = "false"; pre.className = "mdpre";
    const sel = document.createElement("select"); sel.setAttribute("aria-label", o.t("ed.code.lang"));
    const fill = (cur) => { const L = LANGS.indexOf(cur) < 0 ? LANGS.concat(cur) : LANGS; sel.innerHTML = L.map((l) => '<option value="' + esc(l) + '">' + (l ? esc(l) : esc(o.t("ed.code.plain"))) + "</option>").join(""); sel.value = cur; };
    fill(node.attrs.lang || "");
    sel.addEventListener("change", () => { const p = getPos(), cur = view.state.doc.nodeAt(p); view.dispatch(view.state.tr.setNodeMarkup(p, null, { ...cur.attrs, lang: sel.value })); view.focus(); });
    head.appendChild(sel); pre.appendChild(code); dom.appendChild(head); dom.appendChild(pre);
    const prev = previewer(o, dom, "mermaid", () => node.attrs.lang === "mermaid");
    prev.upd(node.textContent);
    return { dom, contentDOM: code, update(n) { if (n.type !== node.type) return false; if (n.attrs.lang !== node.attrs.lang) fill(n.attrs.lang || ""); node = n; prev.upd(n.textContent); return true; }, stopEvent: (e) => head.contains(e.target) || prev.el.contains(e.target), ignoreMutation: (m) => head.contains(m.target) || prev.el.contains(m.target) };
  };
}
// 「源码＋下方预览」：公式块、mermaid 代码块。预览由页面渲染（o.preview），停手 400ms 后刷新
function previewer(o, dom, kind, on) {
  const el = document.createElement("div"); el.className = "pmprev"; el.contentEditable = "false"; dom.appendChild(el);
  let tm = 0, last = null;
  return { el, upd(src) {
    const want = on() && !!o.preview; el.hidden = !want; if (!want) { last = null; return; }
    if (src === last) return; last = src; clearTimeout(tm);
    tm = setTimeout(() => { if (!src.trim()) { el.innerHTML = ""; return; } try { o.preview(kind, src, el); } catch (_) {} }, last === null ? 0 : 400);
  } };
}
function mathView(o) {
  return (node) => {
    const dom = document.createElement("div"), head = document.createElement("div"), pre = document.createElement("pre"), code = document.createElement("code");
    dom.className = "pmmathb"; head.className = "pmcodeh"; head.contentEditable = "false"; head.textContent = o.t("ed.math");
    pre.className = "mdpre"; pre.appendChild(code); dom.appendChild(head); dom.appendChild(pre);
    const prev = previewer(o, dom, "math", () => true); prev.upd(node.textContent);
    return { dom, contentDOM: code, update(n) { if (n.type !== node.type) return false; node = n; prev.upd(n.textContent); return true; }, stopEvent: (e) => prev.el.contains(e.target), ignoreMutation: (m) => head.contains(m.target) || prev.el.contains(m.target) };
  };
}
function rawView(o, api) {
  return (node) => {
    const dom = document.createElement("div"); dom.className = "pmraw"; dom.contentEditable = "false";
    dom.innerHTML = '<div class="pmrawh"><span>' + esc(o.t("ed.raw.note")) + '</span><button type="button" data-pmsrc="1">' + esc(o.t("ed.source")) + "</button></div><pre></pre>";
    dom.querySelector("pre").textContent = node.attrs.src;
    dom.querySelector("[data-pmsrc]").addEventListener("click", (e) => { e.preventDefault(); api.toggleSource(true); });
    return { dom, stopEvent: (e) => e.type === "click" || e.type === "mousedown", ignoreMutation: () => true };
  };
}

// ---------- #标签：高亮和联想 ----------
const TAGRE = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}\p{S}_\-\/&]+)/gu;
const tagKey = new PluginKey("pmtag");
function tagDeco(doc) {
  const out = [];
  doc.descendants((n, pos, parent) => {
    if (n.isText && !(parent && parent.type.spec.code) && !n.marks.some((m) => m.type.spec.code)) {
      let m; TAGRE.lastIndex = 0;
      while ((m = TAGRE.exec(n.text))) { const s = pos + m.index + m[1].length; out.push(Decoration.inline(s, s + 1 + m[2].length, { class: "mdtag" })); }
    }
  });
  return DecorationSet.create(doc, out);
}

// ---------- 浮层（菜单、链接气泡、标签联想、插入表格）：挂在 body 上，fixed 定位 ----------
function popUp(anchorRect, html, below, cls) {
  closePops();
  const el = document.createElement("div"); el.className = "pmpop glass" + (cls ? " " + cls : ""); el.innerHTML = html; document.body.appendChild(el);
  const w = el.offsetWidth, h = el.offsetHeight, vw = innerWidth, vv = window.visualViewport, vh = vv ? vv.height + vv.offsetTop : innerHeight;
  let x = Math.max(8, Math.min(vw - w - 8, anchorRect.left)), y = below ? anchorRect.bottom + 6 : anchorRect.top - h - 6;
  if (below && y + h > vh - 8) y = anchorRect.top - h - 6; if (!below && y < 8) y = anchorRect.bottom + 6;
  el.style.left = x + "px"; el.style.top = Math.max(8, y) + "px";
  setTimeout(() => document.addEventListener("pointerdown", outside, true), 0);
  return el;
}
function outside(e) { const p = document.querySelector(".pmpop"); if (p && !p.contains(e.target) && !(e.target.closest && e.target.closest(".pmbar"))) closePops(); }
function closePops() { document.querySelectorAll(".pmpop").forEach((p) => p.remove()); document.removeEventListener("pointerdown", outside, true); }

// ---------- 主体 ----------
export function create(o) {
  const t = o.t || ((k) => k), ic = o.ic || (() => "");
  let src = false, srcTa = null, tagList = null, sug = null;
  const api = {};
  const emit = (md) => { if (o.onChange) o.onChange(md); };

  const tagPlugin = new Plugin({
    key: tagKey,
    state: { init: (_, s) => tagDeco(s.doc), apply: (tr, d) => (tr.docChanged ? tagDeco(tr.doc) : d) },
    props: {
      decorations: (s) => tagKey.getState(s),
      handleKeyDown(view, e) {
        if (!sug || !sug.items.length) return false;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { sug.idx = (sug.idx + (e.key === "ArrowDown" ? 1 : -1) + sug.items.length) % sug.items.length; drawSug(view); return true; }
        if ((e.key === "Enter" || e.key === "Tab") && !e.isComposing) { pickTag(view, sug.items[sug.idx]); return true; }
        if (e.key === "Escape") { sug = null; closePops(); return true; }
        return false;
      },
    },
  });
  function sugUpdate(view) {
    const s = view.state, { $from, empty } = s.selection;
    if (!o.tags || !empty || $from.parent.type.spec.code || $from.marks().some((m) => m.type.spec.code)) { if (sug) { sug = null; closePops(); } return; }
    const m = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}\p{S}_\-\/&]*)$/u.exec(textOf($from));
    if (!m) { if (sug) { sug = null; closePops(); } return; }
    const q = m[2], from = $from.pos - q.length - 1;
    const go = (L) => {
      const ql = q.toLowerCase(), items = L.filter((x) => x.toLowerCase() !== ql && x.toLowerCase().indexOf(ql) >= 0).sort((a, b) => (a.toLowerCase().indexOf(ql) === 0 ? 0 : 1) - (b.toLowerCase().indexOf(ql) === 0 ? 0 : 1)).slice(0, 6);
      if (!items.length) { if (sug) { sug = null; closePops(); } return; }
      sug = { from, q, items, idx: 0 }; drawSug(view);
    };
    if (tagList) go(tagList); else { tagList = []; Promise.resolve(o.tags()).then((L) => { tagList = (L || []).slice(); if (view.hasFocus()) sugUpdate(view); }, () => {}); }
  }
  function drawSug(view) {
    const c = view.coordsAtPos(sug.from), el = popUp({ left: c.left, right: c.right, top: c.top, bottom: c.bottom },
      '<div role="listbox" aria-label="' + esc(t("ed.tags")) + '">' + sug.items.map((x, i) => '<button type="button" role="option" data-pmtag="' + i + '" aria-selected="' + (i === sug.idx) + '">#' + esc(x) + "</button>").join("") + "</div>", true, "pmsug");
    el.addEventListener("mousedown", (e) => e.preventDefault());
    el.addEventListener("click", (e) => { const b = e.target.closest("[data-pmtag]"); if (b) pickTag(view, sug.items[+b.dataset.pmtag]); });
  }
  function pickTag(view, tag) {
    const s = view.state, to = s.selection.from, tr = s.tr.insertText("#" + tag + " ", sug.from, to);
    sug = null; closePops(); view.dispatch(tr); view.focus();
  }

  const plugins = () => [
    rules(),
    keymap({
      "Mod-z": chainCommands(undoInputRule, undo), "Shift-Mod-z": redo, "Mod-y": redo,
      Backspace: undoInputRule,
      "Mod-b": toggleMark(M.strong), "Mod-i": toggleMark(M.em), "Mod-e": toggleMark(M.code), "Mod-Shift-x": toggleMark(M.strike),
      "Mod-k": (s, d, v) => { if (v) linkUI(v); return true; },
      "Mod-Enter": () => { if (o.onSubmit) o.onSubmit(); return true; },
      Enter: chainCommands(enterFence, enterMath, enterHr, codeExit, splitListItem(N.list_item)),
      "Shift-Enter": chainCommands(exitCode, hardBreak),
      Tab: chainCommands(nextCellOrRow, codeTab, sinkListItem(N.list_item), () => true),
      "Shift-Tab": chainCommands(goToNextCell(-1), codeUntab, liftListItem(N.list_item), () => true),
    }),
    keymap(baseKeymap),
    history(),
    gapCursor(), dropCursor(),
    tableEditing(),
    tagPlugin,
  ];

  // 光标放在文末（不要停在开头的「原样保留块」上：那样一打字就把整块换掉了）
  const mk = (md) => { const doc = parse(md, o.render); return EditorState.create({ doc, selection: Selection.atEnd(doc), plugins: plugins() }); };
  const host = document.createElement("div"); host.className = "pmhost"; o.mount.appendChild(host);
  const view = new EditorView(host, {
    state: mk(o.md || ""),
    attributes: (st) => {
      const d = st.doc, empty = d.childCount === 1 && d.firstChild.type === N.paragraph && !d.firstChild.content.size;
      return { class: "md pmed" + (empty ? " pmempty" : ""), role: "textbox", "aria-multiline": "true", "aria-label": t("posts.content"), "data-placeholder": o.placeholder || "", spellcheck: "true", lang: o.lang || "" };
    },
    nodeViews: { list_item: liVi, code_block: codeView(o), math_block: mathView(o), raw_block: rawView(o, api), table: (n, v, g) => new TableView(n, 25) },
    dispatchTransaction(tr) {
      const ns = view.state.apply(tr); view.updateState(ns);
      if (tr.docChanged) emit(serialize(ns.doc));
      refresh(); if (!view.composing) sugUpdate(view);
    },
    handleClickOn(v, pos, node, nodePos, e) {
      if (e.target.closest && e.target.closest("a[href]")) { e.preventDefault(); }
      return false;
    },
    handleClick(v, pos, e) {
      const r = linkRange(v.state, pos);
      if (r) { setTimeout(() => linkBubble(v, r), 0); }
      return false;
    },
    handleDOMEvents: { compositionend: (v) => { setTimeout(() => sugUpdate(v), 0); return false; }, blur: () => { setTimeout(() => { if (!document.activeElement || !document.activeElement.closest || !document.activeElement.closest(".pmpop")) { sug = null; const p = document.querySelector(".pmsug"); if (p) p.remove(); } }, 150); return false; } },
    handlePaste(v, e) {
      const cd = e.clipboardData; if (!cd) return false;
      if (cd.files && cd.files.length && o.onFiles) { o.onFiles(cd.files); return true; }
      const txt = (cd.getData("text/plain") || "").trim(), s = v.state;
      if (URLRE.test(txt) && !s.selection.empty && !s.selection.$from.parent.type.spec.code) { v.dispatch(s.tr.addMark(s.selection.from, s.selection.to, M.link.create({ href: txt }))); return true; }
      return false;
    },
    clipboardTextParser(text, $ctx) {
      if ($ctx.parent.type.spec.code) return null;
      let doc;
      if (looksLikeMarkdown(text)) doc = parse(text.replace(/\r\n?/g, "\n"), o.render);
      else {
        const paras = text.replace(/\r\n?/g, "\n").split(/\n\s*\n/).map((p) => {
          const L = p.split("\n"), inl = []; L.forEach((l, i) => { if (i) inl.push(N.hard_break.create()); if (l) inl.push(schema.text(l)); });
          return N.paragraph.create(null, inl);
        });
        doc = schema.topNodeType.create(null, paras.length ? paras : [N.paragraph.create()]);
      }
      // 粘进来的块不沿用来源的原文（它们是新内容），去掉 sep
      const frag = []; doc.forEach((n) => frag.push(n.attrs.sep != null ? n.type.create({ ...n.attrs, sep: null }, n.content, n.marks) : n));
      const f = Fragment.from(frag), open = frag.length && frag[0].isTextblock && frag[frag.length - 1].isTextblock ? 1 : 0;
      return new Slice(f, open, open);
    },
    transformPastedHTML: (h) => h.replace(/<img\b[^>]*>/gi, ""),
  });
  function liVi(n, v, g) { return liView(n, v, g); }
  view.dom.addEventListener("click", (e) => { const a = e.target.closest && e.target.closest("a[href]"); if (a) e.preventDefault(); });

  // ---------- 链接 ----------
  function linkBubble(v, r) {
    const c = v.coordsAtPos(r.from), href = r.mark.attrs.href;
    const el = popUp({ left: c.left, right: c.right, top: c.top, bottom: c.bottom },
      '<div class="pmlb"><span class="pmlbu">' + esc(href) + '</span><button type="button" data-a="open">' + ic("external-link") + "<span>" + esc(t("ed.link.open")) + '</span></button><button type="button" data-a="edit">' + ic("pencil") + "<span>" + esc(t("ed.link.edit")) + '</span></button><button type="button" data-a="rm">' + ic("unlink") + "<span>" + esc(t("ed.link.remove")) + "</span></button></div>", true);
    el.addEventListener("mousedown", (e) => { if (e.target.tagName !== "INPUT") e.preventDefault(); });
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-a]"); if (!b) return;
      if (b.dataset.a === "open") { window.open(href, "_blank", "noopener"); closePops(); }
      else if (b.dataset.a === "rm") { closePops(); v.dispatch(v.state.tr.removeMark(r.from, r.to, M.link)); v.focus(); }
      else if (b.dataset.a === "edit") linkForm(v, r);
    });
  }
  function linkForm(v, r) {
    const s = v.state, sel = s.selection, has = r || !sel.empty;
    const rect = (() => { const c = v.coordsAtPos(r ? r.from : sel.from); return { left: c.left, right: c.right, top: c.top, bottom: c.bottom }; })();
    const el = popUp(rect, '<form class="pmlf" novalidate>' + (has ? "" : '<input data-f="t" placeholder="' + esc(t("ed.link.text")) + '" aria-label="' + esc(t("ed.link.text")) + '">') +
      '<input data-f="u" type="url" inputmode="url" placeholder="https://" aria-label="' + esc(t("ed.link.url")) + '" value="' + esc(r ? r.mark.attrs.href : "") + '"><button type="submit">' + esc(t("common.done")) + "</button></form>", true);
    const u = el.querySelector('[data-f="u"]'), tx = el.querySelector('[data-f="t"]');
    (tx || u).focus();
    el.querySelector("form").addEventListener("submit", (e) => {
      e.preventDefault(); let href = u.value.trim(); if (href && !/^(https?:|mailto:)/i.test(href)) href = "https://" + href;
      closePops(); if (!href) { v.focus(); return; }
      let tr = v.state.tr;
      if (r) { tr.removeMark(r.from, r.to, M.link).addMark(r.from, r.to, M.link.create({ href })); }
      else if (!sel.empty) tr.addMark(sel.from, sel.to, M.link.create({ href }));
      else { const label = (tx && tx.value.trim()) || href; tr.insert(sel.from, schema.text(label, [M.link.create({ href })])); }
      v.dispatch(tr); v.focus();
    });
  }
  function linkUI(v) { const r = linkRange(v.state, v.state.selection.from); linkForm(v, r); }

  // ---------- 工具条 ----------
  const B = [
    { id: "h", i: "heading", k: "ed.heading", menu: true, on: (s) => blockActive(s, N.heading) > 0 },
    { id: "b", i: "bold", k: "ed.bold", run: toggleMark(M.strong), on: (s) => markActive(s, M.strong) },
    { id: "i", i: "italic", k: "ed.italic", run: toggleMark(M.em), on: (s) => markActive(s, M.em) },
    { id: "s", i: "strikethrough", k: "ed.strike", run: toggleMark(M.strike), on: (s) => markActive(s, M.strike) },
    { id: "c", i: "code", k: "ed.code", run: toggleMark(M.code), on: (s) => markActive(s, M.code) },
    { id: "a", i: "link", k: "ed.link", ui: (v) => linkUI(v), on: (s) => markActive(s, M.link) },
    { sep: 1 },
    { id: "ul", i: "list", k: "ed.ul", run: toggleList("ul"), on: (s) => listKind(s) === "ul" },
    { id: "ol", i: "list-ordered", k: "ed.ol", run: toggleList("ol"), on: (s) => listKind(s) === "ol" },
    { id: "task", i: "list-todo", k: "ed.task", run: toggleList("task"), on: (s) => listKind(s) === "task" },
    { id: "q", i: "text-quote", k: "ed.quote", run: toggleQuote, on: (s) => blockActive(s, N.blockquote) > 0 },
    { id: "cb", i: "square-code", k: "ed.codeBlock", run: toggleCode, on: (s) => s.selection.$from.parent.type === N.code_block },
    { id: "tb", i: "table", k: "ed.table", menu: true, on: (s) => isInTable(s) },
    { id: "mb", i: "sigma", k: "ed.math", run: insertMath, on: (s) => s.selection.$from.parent.type === N.math_block },
    { id: "hr", i: "minus", k: "ed.hr", run: insertHr },
    { sep: 1 },
    { id: "un", i: "undo-2", k: "ed.undo", run: undo, dis: (s) => undoDepth(s) === 0 },
    { id: "re", i: "redo-2", k: "ed.redo", run: redo, dis: (s) => redoDepth(s) === 0 },
    { sep: 1 },
    { id: "src", i: "file-code", k: "ed.source", src: true },
  ];
  const bar = o.bar || document.createElement("div");
  bar.classList.add("pmbar", o.barMode === "bottom" ? "pmbot" : "pmtop");
  bar.setAttribute("role", "toolbar"); bar.setAttribute("aria-label", t("ed.toolbar"));
  bar.innerHTML = '<div class="pmbm">' + B.map((b) => (b.sep ? '<i class="pmsep" aria-hidden="true"></i>' : '<button type="button" tabindex="-1" data-pmb="' + b.id + '" aria-label="' + esc(t(b.k)) + '" title="' + esc(t(b.k)) + '"' + (b.menu ? ' aria-haspopup="true"' : "") + ">" + ic(b.i) + "</button>")).join("") + '</div><div class="pmbc" hidden></div>';
  const bm = bar.querySelector(".pmbm"), bc = bar.querySelector(".pmbc");
  bar.addEventListener("mousedown", (e) => { if (e.target.tagName !== "SELECT") e.preventDefault(); });
  bar.addEventListener("click", (e) => {
    const el = e.target.closest("[data-pmb],[data-pmc]"); if (!el || el.disabled) return;
    if (el.dataset.pmc) { ctxRun(el.dataset.pmc); return; }
    const b = B.find((x) => x.id === el.dataset.pmb); if (!b) return;
    if (b.src) { api.toggleSource(!src); return; }
    if (src) return;
    if (b.id === "h") return headingMenu(el);
    if (b.id === "tb") return tableMenu(el);
    if (b.ui) { b.ui(view); return; }
    b.run(view.state, view.dispatch, view); view.focus();
  });
  function headingMenu(btn) {
    const cur = (() => { const d = blockActive(view.state, N.heading); return d ? view.state.selection.$from.node(d).attrs.level : 0; })();
    const el = popUp(btn.getBoundingClientRect(), '<div class="pmmenu" role="menu">' + [0, 1, 2, 3, 4, 5, 6].map((l) => '<button type="button" role="menuitemradio" aria-checked="' + (l === cur) + '" data-l="' + l + '" class="pmh' + l + '">' + esc(l ? t("ed.h", { n: l }) : t("ed.paragraph")) + "</button>").join("") + "</div>", o.barMode !== "bottom");
    el.addEventListener("mousedown", (e) => e.preventDefault());
    el.addEventListener("click", (e) => { const b = e.target.closest("[data-l]"); if (!b) return; closePops(); setHeading(+b.dataset.l)(view.state, view.dispatch); view.focus(); });
  }
  function tableMenu(btn) {
    if (isInTable(view.state)) return;
    const n = 6; let h = '<div class="pmtp"><div class="pmtpg" role="grid">';
    for (let r = 1; r <= n; r++) for (let c = 1; c <= n; c++) h += '<button type="button" data-r="' + r + '" data-c="' + c + '" aria-label="' + esc(t("ed.table.size", { r, c })) + '"></button>';
    h += '</div><div class="pmtpl">' + esc(t("ed.table.size", { r: 3, c: 3 })) + "</div></div>";
    const el = popUp(btn.getBoundingClientRect(), h, o.barMode !== "bottom"), lab = el.querySelector(".pmtpl");
    const hi = (R, C) => { el.querySelectorAll("[data-r]").forEach((b) => b.classList.toggle("on", +b.dataset.r <= R && +b.dataset.c <= C)); lab.textContent = t("ed.table.size", { r: R, c: C }); };
    hi(3, 3);
    el.addEventListener("mousedown", (e) => e.preventDefault());
    el.addEventListener("pointerover", (e) => { const b = e.target.closest("[data-r]"); if (b) hi(+b.dataset.r, +b.dataset.c); });
    el.addEventListener("click", (e) => { const b = e.target.closest("[data-r]"); if (!b) return; closePops(); insertTable(+b.dataset.r, +b.dataset.c)(view.state, view.dispatch); view.focus(); });
  }
  const CTX = {
    rowAdd: addRowAfter, rowDel: deleteRow, colAdd: addColumnAfter, colDel: deleteColumn,
    alL: alignCol("left"), alC: alignCol("center"), alR: alignCol("right"), tblDel: deleteTable,
    codeOut: (s, d) => { const { $from } = s.selection; if ($from.parent.type !== N.code_block) return false; if (d) { const after = $from.after(), tr = s.tr; const nx = tr.doc.resolve(after).nodeAfter; if (!nx || !nx.isTextblock) tr.insert(after, N.paragraph.create()); tr.setSelection(TextSelection.create(tr.doc, after + 1)); d(tr.scrollIntoView()); } return true; },
  };
  function ctxRun(k) { const f = CTX[k]; if (f && f(view.state, view.dispatch)) view.focus(); }
  let ctxKind = null;
  function ctxDraw(s) {
    const kind = src ? null : isInTable(s) ? "table" : s.selection.$from.parent.type === N.code_block ? "code" : null;
    if (kind !== ctxKind) {
      ctxKind = kind; bc.hidden = !kind;
      const btn = (k, icn, lab) => '<button type="button" tabindex="-1" data-pmc="' + k + '" title="' + esc(t(lab)) + '" aria-label="' + esc(t(lab)) + '">' + (icn ? ic(icn) : "") + "<span>" + esc(t(lab)) + "</span></button>";
      bc.innerHTML = kind === "table" ? btn("rowAdd", "between-horizontal-end", "ed.t.rowAdd") + btn("rowDel", "", "ed.t.rowDel") + btn("colAdd", "between-vertical-end", "ed.t.colAdd") + btn("colDel", "", "ed.t.colDel") + '<i class="pmsep"></i>' +
        '<button type="button" tabindex="-1" data-pmc="alL" data-al="left" aria-label="' + esc(t("ed.t.alL")) + '" title="' + esc(t("ed.t.alL")) + '">' + ic("text-align-start") + '</button><button type="button" tabindex="-1" data-pmc="alC" data-al="center" aria-label="' + esc(t("ed.t.alC")) + '" title="' + esc(t("ed.t.alC")) + '">' + ic("text-align-center") + '</button><button type="button" tabindex="-1" data-pmc="alR" data-al="right" aria-label="' + esc(t("ed.t.alR")) + '" title="' + esc(t("ed.t.alR")) + '">' + ic("text-align-end") + "</button>" + '<i class="pmsep"></i>' + btn("tblDel", "trash-2", "ed.t.del")
        : kind === "code" ? btn("codeOut", "corner-down-left", "ed.code.exit") : "";
    }
    if (kind === "table") { const a = curAlign(s); bc.querySelectorAll("[data-al]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.al === a))); }
  }
  function refresh() {
    const s = view.state;
    B.forEach((b) => {
      if (b.sep) return; const el = bm.querySelector('[data-pmb="' + b.id + '"]'); if (!el) return;
      if (b.src) { el.setAttribute("aria-pressed", String(src)); return; }
      el.disabled = src || (b.dis ? b.dis(s) : b.run ? !b.run(s) : false);
      if (b.on) el.setAttribute("aria-pressed", String(!src && !!b.on(s)));
    });
    ctxDraw(s);
    if (o.onState) o.onState({ src });
  }

  // ---------- Markdown 源码 ----------
  api.toggleSource = (on) => {
    if (on === src) return; closePops();
    if (on) {
      const md = serialize(view.state.doc);
      srcTa = document.createElement("textarea"); srcTa.className = "pmsrc"; srcTa.value = md; srcTa.setAttribute("aria-label", t("ed.source")); srcTa.spellcheck = false;
      srcTa.addEventListener("input", () => emit(srcTa.value));
      srcTa.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && o.onSubmit) { e.preventDefault(); o.onSubmit(); } });
      host.hidden = true; o.mount.appendChild(srcTa); src = true; refresh(); srcTa.focus();
      const grow = () => { srcTa.style.height = "auto"; srcTa.style.height = Math.max(160, srcTa.scrollHeight + 2) + "px"; }; srcTa.addEventListener("input", grow); grow();
    } else {
      const md = srcTa.value; srcTa.remove(); srcTa = null; host.hidden = false; src = false;
      view.updateState(mk(md)); emit(serialize(view.state.doc)); refresh(); view.focus();
    }
  };
  api.view = view;
  api.bar = bar;
  api.isSource = () => src;
  api.getMarkdown = () => (src ? srcTa.value : serialize(view.state.doc));
  api.setMarkdown = (md, notify) => { if (src) srcTa.value = md; else { view.updateState(mk(md)); refresh(); } if (notify) emit(api.getMarkdown()); };
  api.focus = () => { if (src) srcTa.focus(); else view.focus(); };
  api.destroy = () => { closePops(); view.destroy(); host.remove(); if (srcTa) srcTa.remove(); };
  api.state = () => view.state;
  api.cmd = { insertMath, toggleList, toggleQuote, toggleCode, insertTable, alignCol, insertHr, setHeading, undo, redo, addRowAfter, deleteRow, addColumnAfter, deleteColumn, deleteTable, toggleMark: (n) => toggleMark(M[n]) };
  refresh();
  return api;
}

// 测试用：不建编辑器，只做 Markdown → 文档 → Markdown
export function roundtrip(md, render) { return serialize(parse(md, render)); }
export function inspect(md, render) {
  const d = parse(md, render), out = [];
  d.forEach((n) => out.push(n.type.name)); return out;
}
export { parse, serialize, schema, serializeBlock };
