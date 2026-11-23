// 编辑器的文档结构：只收前端渲染支持的格式（kit/nweb.tpl.html 的 md()）。
// 顶层块都带 sep（这一块前面的原文分隔，序列化时沿用），doc 带 trail（文末的原文）。
import { Schema } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";

const sep = { sep: { default: null } };
const hLv = (l) => "h" + Math.min(6, l + 2);   // 正文里的标题从 h3 起（和渲染一致）

const tn = tableNodes({
  tableGroup: "block",
  cellContent: "inline*",
  cellAttributes: {
    align: {
      default: null,
      getFromDOM: (dom) => { const a = dom.style.textAlign || dom.getAttribute("align"); return /^(left|center|right)$/.test(a || "") ? a : null; },
      setDOMAttr: (v, attrs) => { if (v) attrs.style = (attrs.style || "") + "text-align:" + v + ";"; },
    },
  },
});
tn.table.attrs = { ...(tn.table.attrs || {}), ...sep };

export const schema = new Schema({
  nodes: {
    doc: { content: "block+", attrs: { trail: { default: "" } } },
    paragraph: { content: "inline*", group: "block", attrs: { ...sep }, parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
    blockquote: { content: "block+", group: "block", defining: true, attrs: { ...sep }, parseDOM: [{ tag: "blockquote" }], toDOM: () => ["blockquote", 0] },
    horizontal_rule: { group: "block", attrs: { markup: { default: "---" }, ...sep }, parseDOM: [{ tag: "hr" }], toDOM: () => ["div", { class: "pmhr" }, ["hr"]] },
    heading: {
      attrs: { level: { default: 1 }, ...sep }, content: "inline*", group: "block", defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((l) => ({ tag: "h" + l, getAttrs: (d) => ({ level: +d.getAttribute("data-l") || l }) })),
      toDOM: (n) => [hLv(n.attrs.level), { class: "mdh", "data-l": n.attrs.level }, 0],
    },
    code_block: {
      content: "text*", group: "block", code: true, defining: true, marks: "",
      attrs: { lang: { default: "" }, fence: { default: "```" }, ...sep },
      parseDOM: [{ tag: "pre", preserveWhitespace: "full", getAttrs: (d) => ({ lang: d.getAttribute("data-lang") || "" }) }],
      toDOM: (n) => ["div", { class: "mdcode" }, ["pre", { class: "mdpre", "data-lang": n.attrs.lang }, ["code", 0]]],
    },
    ordered_list: {
      content: "list_item+", group: "block", attrs: { order: { default: 1 }, tight: { default: true }, delim: { default: "." }, ...sep },
      parseDOM: [{ tag: "ol", getAttrs: (d) => ({ order: d.hasAttribute("start") ? +d.getAttribute("start") : 1 }) }],
      toDOM: (n) => ["ol", n.attrs.order === 1 ? {} : { start: n.attrs.order }, 0],
    },
    bullet_list: {
      content: "list_item+", group: "block", attrs: { tight: { default: true }, bullet: { default: "-" }, ...sep },
      parseDOM: [{ tag: "ul" }], toDOM: () => ["ul", 0],
    },
    list_item: {
      content: "paragraph block*", defining: true, attrs: { checked: { default: null }, xmark: { default: null } },
      parseDOM: [{ tag: "li", getAttrs: (d) => { const c = d.querySelector(":scope > input[type=checkbox]"); return { checked: c ? c.checked : d.hasAttribute("data-checked") ? d.getAttribute("data-checked") === "true" : null }; } }],
      toDOM: (n) => ["li", n.attrs.checked == null ? {} : { class: "task", "data-checked": String(n.attrs.checked) }, 0],
    },
    ...tn,
    math_block: {
      content: "text*", group: "block", code: true, defining: true, marks: "", attrs: { ...sep },
      parseDOM: [{ tag: "div.pmmathb", preserveWhitespace: "full", contentElement: "code" }],
      toDOM: () => ["div", { class: "pmmathb" }, ["pre", ["code", 0]]],
    },
    raw_block: {
      group: "block", atom: true, selectable: true, attrs: { src: { default: "" }, ...sep },
      parseDOM: [{ tag: "div.pmraw", preserveWhitespace: "full", getAttrs: (d) => ({ src: d.getAttribute("data-src") || d.textContent }) }],
      toDOM: (n) => ["div", { class: "pmraw", "data-src": n.attrs.src }, ["pre", n.attrs.src]],
    },
    text: { group: "inline" },
    image: {
      inline: true, group: "inline", draggable: true, attrs: { src: {}, alt: { default: "" }, title: { default: null } },
      // 外部粘贴进来的图片不收（附件走附件条）；只认编辑器自己复制出去的
      parseDOM: [{ tag: "img[data-md][src]", getAttrs: (d) => ({ src: d.getAttribute("src"), alt: d.getAttribute("alt") || "", title: d.getAttribute("title") }) }],
      toDOM: (n) => ["img", { "data-md": "1", class: "mdimg", src: n.attrs.src, alt: n.attrs.alt, title: n.attrs.title }],
    },
    hard_break: { inline: true, group: "inline", selectable: false, parseDOM: [{ tag: "br" }], toDOM: () => ["br"] },
  },
  marks: {
    link: {
      attrs: { href: {}, title: { default: null }, auto: { default: false } }, inclusive: false,
      parseDOM: [{ tag: "a[href]", getAttrs: (d) => { const h = d.getAttribute("href") || ""; return /^(https?:|mailto:)/i.test(h) ? { href: h, title: d.getAttribute("title") } : false; } }],
      toDOM: (m) => ["a", { href: m.attrs.href, title: m.attrs.title, rel: "noopener noreferrer", target: "_blank" }],
    },
    em: { parseDOM: [{ tag: "i" }, { tag: "em" }, { style: "font-style=italic" }], toDOM: () => ["em"] },
    strong: { parseDOM: [{ tag: "strong" }, { tag: "b", getAttrs: (n) => n.style.fontWeight !== "normal" && null }, { style: "font-weight", getAttrs: (v) => /^(bold(er)?|[5-9]\d{2,})$/.test(v) && null }], toDOM: () => ["strong"] },
    strike: { parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }, { style: "text-decoration=line-through" }], toDOM: () => ["del"] },
    mark: { parseDOM: [{ tag: "mark" }], toDOM: () => ["mark"] },
    math: { code: true, excludes: "_", parseDOM: [{ tag: "span.pmmath" }], toDOM: () => ["span", { class: "pmmath" }] },
    code: { code: true, parseDOM: [{ tag: "code" }], toDOM: () => ["code"] },
  },
});
