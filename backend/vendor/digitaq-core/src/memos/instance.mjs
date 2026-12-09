// 实例设置：system_setting 的 BASIC / GENERAL / STORAGE / MEMO_RELATED（02 规格 §2a）。
// value 是 protojson；读的时候补默认值，规则照 store/instance_setting.go 的 getter，NWeb 有意不同处在注释里写明。

import { writeTx } from '../db.mjs';
import { encodeProto, decodeProto } from './codec.mjs';
import { DEFAULT_REACTIONS } from './schema.mjs';

const TYPES = {
  BASIC: 'InstanceBasicSetting',
  GENERAL: 'InstanceGeneralSetting',
  STORAGE: 'InstanceStorageSetting',
  MEMO_RELATED: 'InstanceMemoRelatedSetting',
};

export const DEFAULT_CONTENT_LENGTH_LIMIT = 8192;
export const DEFAULT_UPLOAD_LIMIT_MB = 30;
export const DEFAULT_FILEPATH_TEMPLATE = 'assets/{timestamp}_{filename}';

// MEMO_RELATED 的五个键（0.26.2 proto/store/instance_setting.proto 里只有这五个；没有「允许评论 / 回应」「位置」「NSFW」开关）。
export const MEMO_RELATED_KEYS = Object.freeze(['disallowPublicVisibility', 'displayWithUpdateTime', 'contentLengthLimit', 'enableDoubleClickEdit', 'reactions']);
export const CONTENT_LIMIT_MIN = 1;
export const CONTENT_LIMIT_MAX = 1024 * 1024;
export const MAX_REACTIONS = 50;
export const MAX_REACTION_CHARS = 32;

// 校验管理员提交的 MEMO_RELATED 改动（严格：不认识的键、类型不对、越界一律拒绝，整体不改）。
// 返回 { changes } 或 { error: { code, message } }。reactions 给空数组 = 恢复默认的 8 个（0.26.2 读的时候空列表就用默认值）。
export function checkMemoRelated(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0) {
    return { error: { code: 'bad_request', message: '请提交要修改的设置' } };
  }
  const bad = (message) => ({ error: { code: 'bad_setting', message } });
  const changes = {};
  for (const [k, v] of Object.entries(body)) {
    if (!MEMO_RELATED_KEYS.includes(k)) return bad(`没有「${String(k).slice(0, 40)}」这个设置项`);
    if (k === 'contentLengthLimit') {
      if (!Number.isInteger(v) || v < CONTENT_LIMIT_MIN || v > CONTENT_LIMIT_MAX) return bad(`正文长度上限要是 ${CONTENT_LIMIT_MIN} 到 ${CONTENT_LIMIT_MAX} 之间的整数（字节）`);
    } else if (k === 'reactions') {
      if (!Array.isArray(v) || v.length > MAX_REACTIONS) return bad(`表情列表要是数组，最多 ${MAX_REACTIONS} 个`);
      const seen = new Set();
      for (const e of v) {
        if (typeof e !== 'string' || !e || e !== e.trim() || e.length > MAX_REACTION_CHARS || /[\u0000-\u001f\u007f\s]/.test(e)) {
          return bad(`每个表情都要是 1 到 ${MAX_REACTION_CHARS} 个字符、不含空白和控制字符的文字`);
        }
        if (seen.has(e)) return bad('表情列表里有重复的');
        seen.add(e);
      }
    } else if (typeof v !== 'boolean') {
      return bad(`「${k}」只能是 true 或 false`);
    }
    changes[k] = v;
  }
  return { changes };
}

export function createInstance(db) {
  function raw(key) {
    const row = db.prepare('SELECT value FROM system_setting WHERE name = ?').get(key);
    return decodeProto(TYPES[key], row?.value ?? '{}');
  }

  function putInTx(key, value) {
    db.prepare(`INSERT INTO system_setting (name, value) VALUES (?, ?)
                ON CONFLICT (name) DO UPDATE SET value = excluded.value`).run(key, encodeProto(TYPES[key], value));
  }
  const put = (key, value) => writeTx(db, () => putInTx(key, value));

  // 引导页建管理员的同一个事务里确认「禁止自助注册」打开着（§6.3）。
  function closeRegistrationInTx() {
    const g = raw('GENERAL');
    if (!g.disallowUserRegistration) putInTx('GENERAL', { ...g, disallowUserRegistration: true });
  }

  const general = () => raw('GENERAL');

  // contentLengthLimit：0（没设）→ 8192。Memos 会把 < 8192 的值抬到 8192（§4.1-10）；NWeb 照管理员设的值执行（可以更小）。
  function memoRelated() {
    const s = raw('MEMO_RELATED');
    return {
      ...s,
      contentLengthLimit: s.contentLengthLimit > 0 ? s.contentLengthLimit : DEFAULT_CONTENT_LENGTH_LIMIT,
      reactions: s.reactions.length ? s.reactions : [...DEFAULT_REACTIONS],
    };
  }

  // storageType（第三批起生效）：DATABASE → 新附件存进 attachment.blob；LOCAL → 本地文件；S3 还没实现 → 按 LOCAL 存。
  // 库里没写（STORAGE_TYPE_UNSPECIFIED）时照 0.26.2 当 DATABASE（defaultInstanceStorageType）；NWeb 建库时写的是 LOCAL。
  function storage() {
    const s = raw('STORAGE');
    return {
      ...s,
      storageType: s.storageType === 'STORAGE_TYPE_UNSPECIFIED' ? 'DATABASE' : s.storageType,
      filepathTemplate: s.filepathTemplate || DEFAULT_FILEPATH_TEMPLATE,
      uploadSizeLimitMb: s.uploadSizeLimitMb > 0 ? s.uploadSizeLimitMb : DEFAULT_UPLOAD_LIMIT_MB,
    };
  }

  // 管理员改 MEMO_RELATED（第二批）：changes 已经过 checkMemoRelated 校验；只改给出的键，其余保留库里原值，
  // 整组按 protojson 写回 system_setting（0.26.2 的 UpdateInstanceSetting 是整组替换，NWeb 先合并再整组写，效果相同）。
  // 改完立即生效：读的地方每次都从库里读（没有进程内缓存）。
  function updateMemoRelated(changes) {
    writeTx(db, () => putInTx('MEMO_RELATED', { ...raw('MEMO_RELATED'), ...changes }));
    return memoRelated();
  }

  // 第三批：按组整组写回（changes 已经 instance-schema.mjs checkGroupChanges 校验并 mergeChanges 合并好）。立即生效（读的地方每次现读）。
  function putGroup(key, value) {
    writeTx(db, () => putInTx(key, value));
  }

  return { raw, put, putGroup, general, memoRelated, storage, closeRegistrationInTx, updateMemoRelated };
}
