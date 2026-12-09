// protojson 编解码、枚举映射、uid 生成（02 规格 §5.1、§5.2）。
//
// Memos 0.26.2 的 payload / 设置值等列存的是 Go protojson.Marshal 的输出。规则：
//   - 字段名 lowerCamelCase，按 .proto 里的字段顺序输出；
//   - 枚举写名字字符串；int64 写成字符串，int32 / double 写成数字；
//   - 标量的零值（false、0、''、空数组、枚举 0）省略；**消息类型字段只要不是 null 就输出，哪怕是空的 {}**
//     （proto3 的消息字段有「是否设置」，Go 的 RebuildMemoPayload 总会设一个 property，所以纯文字动态是 {"property":{}}）。
// 读的时候：JSON.parse；字段名小驼峰和原始下划线名都认（protojson 也都认）；不认识的字段丢掉（Go 读时 DiscardUnknown）；
// int64 字符串转数字；缺的标量按零值。解析失败当作空消息（不让一行坏数据拖垮整个列表）。

import { randomBytes } from 'node:crypto';

// 字段描述：[名字, 类型]，按 .proto 字段号顺序。类型：bool string int32 int64 double enum:<枚举> msg:<消息> []<元素类型>
export const MESSAGES = {
  // proto/store/memo.proto
  MemoPayload: [['property', 'msg:MemoPayloadProperty'], ['location', 'msg:MemoPayloadLocation'], ['tags', '[]string']],
  MemoPayloadProperty: [['hasLink', 'bool'], ['hasTaskList', 'bool'], ['hasCode', 'bool'], ['hasIncompleteTasks', 'bool']],
  MemoPayloadLocation: [['placeholder', 'string'], ['latitude', 'double'], ['longitude', 'double']],
  // proto/store/attachment.proto 的 AttachmentPayload 只有 s3Object（S3 不做）；LOCAL / 数据库存储一律 {}。
  AttachmentPayload: [],
  // proto/store/instance_setting.proto
  InstanceBasicSetting: [['secretKey', 'string'], ['schemaVersion', 'string']],
  InstanceGeneralSetting: [
    ['disallowUserRegistration', 'bool'], ['disallowPasswordAuth', 'bool'], ['additionalScript', 'string'], ['additionalStyle', 'string'],
    ['customProfile', 'msg:InstanceCustomProfile'], ['weekStartDayOffset', 'int32'], ['disallowChangeUsername', 'bool'], ['disallowChangeNickname', 'bool'],
  ],
  InstanceCustomProfile: [['title', 'string'], ['description', 'string'], ['logoUrl', 'string']],
  InstanceStorageSetting: [['storageType', 'enum:StorageType'], ['filepathTemplate', 'string'], ['uploadSizeLimitMb', 'int64'], ['s3Config', 'msg:StorageS3Config']],
  StorageS3Config: [['accessKeyId', 'string'], ['accessKeySecret', 'string'], ['endpoint', 'string'], ['region', 'string'], ['bucket', 'string'], ['usePathStyle', 'bool']],
  InstanceMemoRelatedSetting: [
    ['disallowPublicVisibility', 'bool'], ['displayWithUpdateTime', 'bool'], ['contentLengthLimit', 'int32'], ['enableDoubleClickEdit', 'bool'], ['reactions', '[]string'],
  ],
  // proto/store/inbox.proto：InboxMessage{ type = 1; optional int32 activity_id = 2 }。
  InboxMessage: [['type', 'enum:InboxMessageType'], ['activityId', 'int32']],
  // proto/store/activity.proto：ActivityPayload{ ActivityMemoCommentPayload memo_comment = 1 }。
  // memoMention 是 NWeb 的扩展（0.26.2 没有「@ 提醒」）：Go 读的时候 DiscardUnknown 会丢掉它，不影响 Memos 系工具读 memoComment。
  ActivityPayload: [['memoComment', 'msg:ActivityMemoCommentPayload'], ['memoMention', 'msg:ActivityMemoMentionPayload'], ['nwebSystem', 'msg:ActivityNwebSystemPayload'], ['memoCoedit', 'msg:ActivityMemoCoeditPayload']],
  ActivityMemoCoeditPayload: [['memoId', 'int32'], ['summary', 'string']],
  ActivityMemoCommentPayload: [['memoId', 'int32'], ['relatedMemoId', 'int32']],
  // NWeb 扩展：memoId = 含有 @ 的那条（动态或评论），relatedMemoId = 评论所属的动态（@ 写在动态正文里时为 0、省略）。
  ActivityMemoMentionPayload: [['memoId', 'int32'], ['relatedMemoId', 'int32']],
  // ---- 第四批（0.6.0）----
  // proto/store/user_setting.proto PersonalAccessTokensUserSetting：tokenHash 是令牌的 SHA-256 十六进制（0.26.2 本来就只存哈希）；
  // 时间是 google.protobuf.Timestamp（protojson 写 RFC 3339 字符串）。nweb* 是 NWeb 扩展字段（字段号在 0.26.2 之后），
  // 0.26.2 读的时候 DiscardUnknown 会丢掉，不影响它读懂前六个字段。
  PersonalAccessTokensUserSetting: [['tokens', '[]msg:PersonalAccessToken']],
  PersonalAccessToken: [
    ['tokenId', 'string'], ['tokenHash', 'string'], ['description', 'string'], ['expiresAt', 'ts'], ['createdAt', 'ts'], ['lastUsedAt', 'ts'],
    ['nwebScopes', '[]string'], ['nwebLastUsedAddr', 'string'],
  ],
  // WebhooksUserSetting：0.26.2 只有 id / title / url。NWeb 扩展的零值 = 0.26.2 的行为（启用、全部事件、含评论、不签名）。
  // nwebSecret：签名密钥的密文（secret-box.mjs，nweb:v1.…）。
  WebhooksUserSetting: [['webhooks', '[]msg:UserWebhook']],
  UserWebhook: [
    ['id', 'string'], ['title', 'string'], ['url', 'string'],
    ['nwebSecret', 'string'], ['nwebEvents', '[]string'], ['nwebExcludeComments', 'bool'], ['nwebDisabled', 'bool'], ['nwebDisabledReason', 'string'],
    ['nwebFailStreak', 'int32'], ['nwebCreatedAt', 'ts'], ['nwebUpdatedAt', 'ts'],
  ],
  // proto/store/idp.proto OAuth2Config（idp.config 列就是它的 protojson）。clientSecret：NWeb 写密文（nweb:v1.…），读到明文旧值照常用、下次保存时转成密文。
  OAuth2Config: [
    ['clientId', 'string'], ['clientSecret', 'string'], ['authUrl', 'string'], ['tokenUrl', 'string'], ['userInfoUrl', 'string'],
    ['scopes', '[]string'], ['fieldMapping', 'msg:FieldMapping'], ['nweb', 'msg:NwebIdpExtension'],
  ],
  FieldMapping: [['identifier', 'string'], ['displayName', 'string'], ['email', 'string'], ['avatarUrl', 'string']],
  // NWeb 扩展（0.26.2 读时丢掉）：停用、OIDC issuer / JWKS（校验 id_token 用）、关掉 PKCE（极少数老 IdP 不认 code_challenge）。
  NwebIdpExtension: [['disabled', 'bool'], ['issuer', 'string'], ['jwksUrl', 'string'], ['verifyIdToken', 'bool'], ['disablePkce', 'bool'], ['updatedAt', 'ts']],
  // 收件箱的系统通知（NWeb 扩展，例如 webhook 连续失败被自动停用）。
  ActivityNwebSystemPayload: [['kind', 'string'], ['ref', 'string'], ['title', 'string']],
};

export const ENUMS = {
  StorageType: ['STORAGE_TYPE_UNSPECIFIED', 'DATABASE', 'LOCAL', 'S3'],
  // 0.26.2 只有 TYPE_UNSPECIFIED / MEMO_COMMENT。MEMO_MENTION 是 NWeb 扩展：库里存的是名字字符串，
  // 0.26.2 列收件箱时按 JSON_EXTRACT(message,'$.type') = 'MEMO_COMMENT' 过滤（sq/inbox.go），不会读到它。
  InboxMessageType: ['TYPE_UNSPECIFIED', 'MEMO_COMMENT', 'MEMO_MENTION', 'NWEB_SYSTEM', 'MEMO_COEDIT'],
};

const snake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

function fieldsOf(type) {
  const f = MESSAGES[type];
  if (!f) throw new Error(`未登记的 protojson 消息：${type}`);
  return f;
}

function zeroOf(kind) {
  if (kind.startsWith('[]')) return [];
  if (kind.startsWith('msg:')) return null;
  if (kind.startsWith('enum:')) return ENUMS[kind.slice(5)][0];
  if (kind === 'ts') return 0;
  if (kind === 'bool') return false;
  if (kind === 'string') return '';
  return 0;
}

function isZero(kind, v) {
  if (v === undefined || v === null) return true;
  if (kind.startsWith('[]')) return !Array.isArray(v) || v.length === 0;
  if (kind.startsWith('msg:')) return false; // 消息字段：非 null 就输出
  if (kind.startsWith('enum:')) return v === ENUMS[kind.slice(5)][0] || v === 0;
  if (kind === 'ts') return !Number.isFinite(Number(v)) || Number(v) <= 0;
  if (kind === 'bool') return v !== true;
  if (kind === 'string') return v === '';
  return Number(v) === 0;
}

function encodeScalar(kind, v) {
  if (kind.startsWith('msg:')) return toObject(kind.slice(4), v);
  if (kind.startsWith('enum:')) {
    const names = ENUMS[kind.slice(5)];
    if (typeof v === 'number') return names[v] ?? names[0];
    if (!names.includes(v)) throw new Error(`枚举 ${kind.slice(5)} 没有 ${v}`);
    return v;
  }
  if (kind === 'bool') return v === true;
  if (kind === 'string') return String(v);
  // google.protobuf.Timestamp：值是 Unix 秒，写成 RFC 3339（protojson 的写法，秒以下为 0 时不带小数）。
  if (kind === 'ts') return new Date(Math.trunc(Number(v)) * 1000).toISOString().replace('.000Z', 'Z');
  if (kind === 'int64') {
    const n = typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v)));
    return n.toString();
  }
  if (kind === 'int32') return Math.trunc(Number(v)) | 0;
  // double：protojson 对非有限数写字符串
  const n = Number(v);
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  return n;
}

function toObject(type, value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [name, kind] of fieldsOf(type)) {
    const v = value[name];
    if (isZero(kind, v)) continue;
    out[name] = kind.startsWith('[]') ? v.map((x) => encodeScalar(kind.slice(2), x)) : encodeScalar(kind, v);
  }
  return out;
}

// 编码成 protojson 文本（紧凑写法，无空白）。
export function encodeProto(type, value) {
  return JSON.stringify(toObject(type, value));
}

function decodeScalar(kind, v) {
  if (kind.startsWith('msg:')) return fromObject(kind.slice(4), v);
  if (kind.startsWith('enum:')) {
    const names = ENUMS[kind.slice(5)];
    if (typeof v === 'number') return names[v] ?? names[0];
    return names.includes(v) ? v : names[0];
  }
  if (kind === 'bool') return v === true;
  if (kind === 'string') return typeof v === 'string' ? v : '';
  // Timestamp：RFC 3339 字符串（可能带纳秒，Go 的 timestamppb.Now() 会写）→ Unix 秒；坏值 → 0。
  if (kind === 'ts') { const ms = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0; }
  if (kind === 'double') return v === 'NaN' ? NaN : v === 'Infinity' ? Infinity : v === '-Infinity' ? -Infinity : Number(v) || 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function fromObject(type, obj) {
  const out = {};
  const src = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  for (const [name, kind] of fieldsOf(type)) {
    const raw = Object.hasOwn(src, name) ? src[name] : Object.hasOwn(src, snake(name)) ? src[snake(name)] : undefined;
    if (raw === undefined || raw === null) { out[name] = zeroOf(kind); continue; }
    if (kind.startsWith('[]')) out[name] = Array.isArray(raw) ? raw.map((x) => decodeScalar(kind.slice(2), x)) : [];
    else out[name] = decodeScalar(kind, raw);
  }
  return out;
}

// 解码 protojson 文本。坏 JSON 当空消息。
export function decodeProto(type, text) {
  let obj = {};
  try { obj = JSON.parse(String(text ?? '')); } catch {}
  return fromObject(type, obj);
}

// ---- 枚举映射（库里的大写名字 ↔ NWeb 的值）----

export const VISIBILITY_TO_DB = Object.freeze({ private: 'PRIVATE', workspace: 'PROTECTED', public: 'PUBLIC' });
export const VISIBILITY_FROM_DB = Object.freeze({ PRIVATE: 'private', PROTECTED: 'workspace', PUBLIC: 'public' });
export const VISIBILITIES = Object.freeze(Object.keys(VISIBILITY_TO_DB));

export const ROLE_TO_DB = Object.freeze({ admin: 'ADMIN', user: 'USER' });
export const ROLES = Object.freeze(Object.keys(ROLE_TO_DB));
// 0.26 之前的管理员叫 HOST（0.26/04 迁成 ADMIN）；读的时候也当管理员。
export const isAdminRole = (dbRole) => dbRole === 'ADMIN' || dbRole === 'HOST';
export const roleFromDb = (dbRole) => (isAdminRole(dbRole) ? 'admin' : 'user');

// ---- 标识符 ----

// uid：22 位，字母表照 shortuuid v4（base57，去掉了易混的 0 1 I O l），是 [A-Za-z0-9] 的子集。约 128 位随机。
const UID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function newUid(len = 22) {
  let out = '';
  while (out.length < len) {
    for (const b of randomBytes(len * 2)) {
      if (b < 57 * 4) out += UID_ALPHABET[b % 57]; // 拒绝采样，避免取模偏差
      if (out.length === len) break;
    }
  }
  return out;
}

// 动态 / 附件 ID 拼进 SQL 参数或 URL 之前都先过这个（Memos 自定义 memo_id 规则的超集，含 shortuuid）。
export const isValidUid = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);

// Memos 的用户名规则（internal/base/resource_name.go UIDMatcher）：字母数字开头结尾，中间可有连字符，1–32 位。
export const isValidUsername = (name) => typeof name === 'string' && /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,30}[a-zA-Z0-9])?$/.test(name);

// Unix 秒 ↔ ISO 字符串
export const nowSec = () => Math.floor(Date.now() / 1000);
export const isoFromSec = (s) => new Date(Number(s) * 1000).toISOString();
