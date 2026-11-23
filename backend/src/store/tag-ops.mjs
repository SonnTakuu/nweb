// 标签的重命名与删除（第三批，NWeb 扩展：0.26.2 只有没被调用的 plugin/markdown RenameTag，没有接口，02 §8-Q9）。
//
// 只改**当前用户自己的动态**（不改评论；含已归档的，免得恢复后又冒出旧标签）；管理员也不代改别人的。
// 改写正文里的标签记号，然后在同一个事务里重算 payload.tags / property（rebuildPayload，location 保留）并重写全文索引。
//   - 重命名 from → to：`#from` → `#to`，层级子标签一起改：`#from/x` → `#to/x`；只认**真正被解析成标签**的那几处
//     （代码块、行内代码、链接地址、裸 URL 里的 `#from` 不动：逐处换成探针标签、用 payload.mjs 的同一套解析确认）。
//     精确匹配、区分大小写（和标签列表的计数一致）；`#fromage` 这种前缀相同但不是层级的不动。
//   - 删除 tag：mode = unmark（默认）只去掉 `#`，文字留下（`#家/菜谱` → `家/菜谱`）；mode = remove 连词去掉（子标签也去掉），
//     顺带把因此多出来的连续空格并成一个、行尾空格去掉。
//   - updated_ts **不改**（这是批量的机械改写，不算「编辑」；否则「按修改时间显示」时所有动态都会跳到最前）。
// 批量、可中断续做：任务记在 nweb_tag_job（迁移 v42），按 memo.id 升序每批 BATCH 条一个短写事务，事务里同时推进 cursor_memo_id；
// 进程中途退出时，已提交的批次留下、cursor 指着下一批，POST …/jobs/:id/resume 从那里接着做（重做一批是幂等的：已经改过的找不到旧标签了）。

import { writeTx } from '../db.mjs';
import { encodeProto, decodeProto, newUid, nowSec, isValidUid, isoFromSec } from './codec.mjs';
import { derive, rebuildPayload, MAX_TAG_RUNES } from './payload.mjs';
import { AppError } from '../errors.mjs';

export const TAG_BATCH = 200;
// 操作名（routes 里不直接写这两个字面量：「SQL 只在 store 层」的单测按字符串开头的 SQL 关键字扫代码）。
export const TAG_OP_DELETE = 'delete';
export const TAG_OPS = Object.freeze(['rename', TAG_OP_DELETE]);
const TAG_RUNE = /^[\p{L}\p{N}\p{S}_\-/&]$/u;
const PJ = `(CASE WHEN json_valid(m.payload) THEN m.payload ELSE '{}' END)`;
const NOT_COMMENT = `NOT EXISTS (SELECT 1 FROM memo_relation r WHERE r.memo_id = m.id AND r.type = 'COMMENT')`;

export function checkTagName(t, what = '标签') {
  if (typeof t !== 'string') throw new AppError(400, 'bad_tag', `请给${what}`);
  const v = t.trim().replace(/^#/, '');
  const runes = [...v];
  if (runes.length === 0 || runes.length > MAX_TAG_RUNES || !runes.every((ch) => TAG_RUNE.test(ch)) || v.startsWith('/') || v.endsWith('/') || v.includes('//')) {
    throw new AppError(400, 'bad_tag', `${what}只能用文字、数字、符号和 _ - / &，1 到 ${MAX_TAG_RUNES} 个字，不能以 / 开头或结尾`);
  }
  return v;
}

// 正文里「真正是 from 或 from/… 这个标签」的那几处：[{ start, end（不含）, tag }]，start 指向 #。
export function findTagSpans(content, from) {
  const spans = [];
  const needle = `#${from}`;
  let i = content.indexOf(needle);
  const probe = 'nwebprobe7q3z';
  while (i >= 0) {
    let end = i + needle.length;
    const nextCh = content.codePointAt(end);
    const next = nextCh === undefined ? '' : String.fromCodePoint(nextCh);
    let ok = next === '' || !TAG_RUNE.test(next) || next === '/';
    if (ok && next === '/') {
      // 层级：吃掉后面的合法字符
      while (end < content.length) {
        const ch = String.fromCodePoint(content.codePointAt(end));
        if (!TAG_RUNE.test(ch)) break;
        end += ch.length;
      }
    }
    if (ok) {
      // 用同一套解析确认这一处真的被当成了标签（代码、链接地址、URL 里的不算）。
      const variant = `${content.slice(0, i)}#${probe}${content.slice(i + needle.length)}`;
      ok = derive(variant).tags.some((t) => t === probe || t.startsWith(`${probe}/`));
    }
    if (ok) spans.push({ start: i, end, tag: content.slice(i + 1, end) });
    i = content.indexOf(needle, ok ? end : i + 1);
  }
  return spans;
}

// 改写一段正文 → 新正文（没有可改的返回 null）。
export function rewrite(content, { op, from, to = null, mode = 'unmark' }) {
  const spans = findTagSpans(content, from);
  if (spans.length === 0) return null;
  let out = '';
  let pos = 0;
  for (const s of spans) {
    out += content.slice(pos, s.start);
    const rest = s.tag.slice(from.length); // '' 或 '/子标签'
    if (op === 'rename') out += `#${to}${rest}`;
    else if (mode === 'unmark') out += s.tag;
    pos = s.end;
    if (op === 'delete' && mode === 'remove') {
      // 连词去掉：只处理紧挨着的那一个空格（行首的标签吃掉后面的空格；前后都是空格时吃掉一个），不动别处的空白（代码块里的缩进等）。
      const before = s.start === 0 ? '\n' : content[s.start - 1];
      if (content[pos] === ' ' && (before === '\n' || before === ' ')) pos++;
      else if ((content[pos] === '\n' || pos === content.length) && before === ' ') out = out.slice(0, -1);
    }
  }
  out += content.slice(pos);
  return out;
}

export function createTagOps({ db, search }) {
  // 候选：自己的动态（不是评论）里，payload.tags 有 from 或 from/… 的；按 id 升序，从 afterId 之后取 limit 条。
  const candidates = (userId, from, afterId, limit) => db.prepare(`SELECT m.id, m.uid, m.content, m.payload FROM memo m
      WHERE m.creator_id = ? AND m.id > ? AND ${NOT_COMMENT}
        AND EXISTS (SELECT 1 FROM json_each(${PJ}, '$.tags') j WHERE typeof(j.value) = 'text' AND (j.value = ? OR substr(j.value, 1, ?) = ?))
      ORDER BY m.id LIMIT ?`).all(userId, afterId, from, [...from].length + 1, `${from}/`, limit);

  // 预览：会改多少条（不动数据），外加最多 5 条的前后对照。
  function preview(userId, spec) {
    let affected = 0;
    const samples = [];
    let after = 0;
    for (;;) {
      const rows = candidates(userId, spec.from, after, 1000);
      if (rows.length === 0) break;
      for (const r of rows) {
        const next = rewrite(r.content, spec);
        if (next === null || next === r.content) continue;
        affected++;
        if (samples.length < 5) samples.push({ id: r.uid, before: r.content.slice(0, 200), after: next.slice(0, 200) });
      }
      after = rows.at(-1).id;
    }
    return { affected, samples };
  }

  const jobView = (j) => ({
    id: j.uid, op: j.op, from: j.from_tag, to: j.to_tag, mode: j.mode, state: j.state,
    scanned: j.scanned, changed: j.changed, createdAt: isoFromSec(j.created_ts), updatedAt: isoFromSec(j.updated_ts),
  });
  const jobRow = (userId, uid) => (isValidUid(uid) ? db.prepare('SELECT * FROM nweb_tag_job WHERE user_id = ? AND uid = ?').get(userId, uid) : null) ?? null;

  function start(userId, spec) {
    if (db.prepare(`SELECT 1 FROM nweb_tag_job WHERE user_id = ? AND state = 'running'`).get(userId)) {
      throw new AppError(409, 'tag_job_running', '还有一个标签改写没做完，请先让它做完（resume）');
    }
    const uid = newUid();
    const t = nowSec();
    writeTx(db, () => db.prepare(`INSERT INTO nweb_tag_job (uid, user_id, op, from_tag, to_tag, mode, state, created_ts, updated_ts)
                                  VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`).run(uid, userId, spec.op, spec.from, spec.to ?? null, spec.mode ?? null, t, t));
    return uid;
  }

  // 跑一批：一个写事务里改 ≤ TAG_BATCH 条并推进游标。→ { done }。failAfter：单测用（这一批提交前抛错，模拟中途失败）。
  function runBatch(job, { failAfter = null } = {}) {
    return writeTx(db, () => {
      const j = db.prepare('SELECT * FROM nweb_tag_job WHERE id = ?').get(job.id);
      if (j.state !== 'running') return { done: true };
      const spec = { op: j.op, from: j.from_tag, to: j.to_tag, mode: j.mode ?? 'unmark' };
      const rows = candidates(j.user_id, j.from_tag, j.cursor_memo_id, TAG_BATCH);
      let changed = 0;
      const touched = [];
      for (const r of rows) {
        const next = rewrite(r.content, spec);
        if (next === null || next === r.content) continue;
        const payload = rebuildPayload(decodeProto('MemoPayload', r.payload), next);
        db.prepare('UPDATE memo SET content = ?, payload = ? WHERE id = ?').run(next, encodeProto('MemoPayload', payload), r.id);
        touched.push(r.id);
        changed++;
        if (failAfter !== null && changed >= failAfter) throw new Error('模拟中途失败');
      }
      search.syncInTx(touched);
      const done = rows.length < TAG_BATCH;
      db.prepare(`UPDATE nweb_tag_job SET cursor_memo_id = ?, scanned = scanned + ?, changed = changed + ?, state = ?, updated_ts = ? WHERE id = ?`)
        .run(rows.at(-1)?.id ?? j.cursor_memo_id, rows.length, changed, done ? 'done' : 'running', nowSec(), j.id);
      return { done };
    });
  }

  // 一直跑到做完（或 maxBatches 批之后停下，留着 running 等 resume）。
  function run(userId, uid, { maxBatches = Infinity, failAfter = null } = {}) {
    const j = jobRow(userId, uid);
    if (!j) throw new AppError(404, 'not_found', '没有这个任务');
    for (let n = 0; n < maxBatches; n++) {
      const r = runBatch(j, { failAfter });
      if (r.done) break;
    }
    return jobView(jobRow(userId, uid));
  }

  function get(userId, uid) {
    const j = jobRow(userId, uid);
    if (!j) throw new AppError(404, 'not_found', '没有这个任务');
    return jobView(j);
  }
  const listRunning = (userId) => db.prepare(`SELECT * FROM nweb_tag_job WHERE user_id = ? AND state = 'running' ORDER BY id`).all(userId).map(jobView);

  return { preview, start, run, get, listRunning };
}
