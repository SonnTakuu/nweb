// 动态的派生数据：payload.tags 与 payload.property（02 规格 §5.4），纯函数。
//
// 目标是和 Memos 0.26.2 的结果一致。Memos 用 goldmark v1.7.13 + GFM + 自写的 #tag 行内解析器
// （plugin/markdown/parser/tag.go、markdown.go ExtractAll）；这里用 markdown-it 15（CommonMark + GFM 表格/删除线），
// 加一条自写的 #tag 行内规则，规则逐条照 tag.go：
//   - `#` 后面紧跟 `#` 或空格 → 不是标签（标题、单独的 #）；
//   - 之后逐个码点收集合法字符：Unicode 字母(L)、数字(N)、符号(S，含 emoji)，以及 _ - / &；
//   - 最多 100 个码点（第 101 个起当普通文字），至少 1 个；
//   - 只在行内文字里生效：代码块、行内代码、HTML 块、行内 HTML、自动链接 <...> 里的 # 不算；
//     链接文字和图片 alt 里的 # 算（goldmark 会进到 Link/Image 的子节点里，ExtractAll 的 Walk 也会走进去）；
//   - `\#` 转义后不算；
//   - 去重保留大小写和首次出现的顺序（uniquePreserveCase）。
// property（照 ExtractAll）：
//   - hasLink：只有 Link 节点算（[a](b)、引用式链接）；自动链接 <https://…>、裸 URL 都不算（goldmark 里是 AutoLink 节点）；图片不算；
//   - hasCode：缩进代码块、围栏代码块、行内代码；
//   - hasTaskList / hasIncompleteTasks：列表项的第一个段落以 `[ ]`/`[x]`/`[X]` 开头（goldmark 的 ^\[([\sxX])\]\s*）。
// 和 goldmark 的已知差异见 04-直连库实现说明.md「Markdown 派生」。

import MarkdownIt from 'markdown-it';

export const MAX_TAG_RUNES = 100;
const TAG_RUNE = /^[\p{L}\p{N}\p{S}_\-/&]$/u;
// goldmark 的 GFM Linkify 会把裸 URL（http://、https://、ftp://、www. 开头）整个吃成 AutoLink，里面的 # 不是标签。
// markdown-it 这里不开 linkify（它的规则和 goldmark 不同），改成：# 所在的「词」是 URL 开头就不当标签。
// 「词」的起点照 goldmark linkify 的触发点：行首、空白、* _ ~ (。
const URL_START = /^(?:https?:\/\/|ftp:\/\/|www\.)/i;
const WORD_BOUNDARY = /[\s*_~(]/u;

function tagRule(state, silent) {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x23 /* # */) return false;
  const next = src[pos + 1];
  if (next === undefined || next === '#' || next === ' ') return false;

  // # 是不是在一个裸 URL 里
  let start = pos;
  while (start > 0 && !WORD_BOUNDARY.test(src[start - 1])) start--;
  if (URL_START.test(src.slice(start, pos))) return false;

  let end = pos + 1;
  let runes = 0;
  while (end < state.posMax) {
    const cp = src.codePointAt(end);
    const ch = String.fromCodePoint(cp);
    if (!TAG_RUNE.test(ch)) break;
    if (runes + 1 > MAX_TAG_RUNES) break;
    runes++;
    end += ch.length;
  }
  if (runes === 0) return false;
  if (!silent) {
    const token = state.push('nweb_tag', '', 0);
    token.content = src.slice(pos + 1, end);
  }
  state.pos = end;
  return true;
}

const md = new MarkdownIt('default', { html: true, linkify: false, typographer: false });
// 放在最前：# 是 markdown-it 的终止字符，text 规则停在它前面，这条规则就会在每个未转义的 # 处被尝试。
md.inline.ruler.before('text', 'nweb_tag', tagRule);
// goldmark 没有处理 & 的行内解析器（实体在渲染时才解析），所以 `&#35;x` 里的 # 在 goldmark 里会触发标签解析；
// markdown-it 的 entity 规则会先把 `&#35;` 整个吃掉。派生字段不需要实体，关掉它和 goldmark 对齐。
md.inline.ruler.disable('entity');

const TASK = /^\[([\t\n\f\r xX])\]/;

// content → { tags: string[], property: { hasLink, hasTaskList, hasCode, hasIncompleteTasks } }
export function derive(content) {
  const tokens = md.parse(String(content ?? ''), {});
  const tags = [];
  const seen = new Set();
  const property = { hasLink: false, hasTaskList: false, hasCode: false, hasIncompleteTasks: false };

  const walkInline = (children) => {
    for (const t of children || []) {
      if (t.type === 'nweb_tag') {
        if (!seen.has(t.content)) { seen.add(t.content); tags.push(t.content); }
      } else if (t.type === 'link_open' && t.markup !== 'autolink' && t.markup !== 'linkify') {
        property.hasLink = true;
      } else if (t.type === 'code_inline') {
        property.hasCode = true;
      } else if (t.type === 'image') {
        walkInline(t.children);
      }
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'fence' || t.type === 'code_block') property.hasCode = true;
    if (t.type === 'list_item_open' && tokens[i + 1]?.type === 'paragraph_open' && tokens[i + 2]?.type === 'inline') {
      const m = tokens[i + 2].content.match(TASK);
      if (m) {
        property.hasTaskList = true;
        if (m[1] !== 'x' && m[1] !== 'X') property.hasIncompleteTasks = true;
      }
    }
    if (t.type === 'inline') walkInline(t.children);
  }
  return { tags, property };
}

// 发帖 / 改正文时重算 payload：tags、property 换成新算的，其余字段（location 等）原样保留（RebuildMemoPayload 的语义）。
export function rebuildPayload(oldPayload, content) {
  const { tags, property } = derive(content);
  return { ...(oldPayload || {}), tags, property };
}
