// 实例级设置的登记表（第三批）：0.26.2 的 system_setting 三组 GENERAL / STORAGE / MEMO_RELATED（proto/store/instance_setting.proto），
// 每一项的类型、取值校验、默认值、是否密钥、在 NWeb 里是否生效（不生效的写明原因）。管理员接口 GET/PUT /api/admin/instance/<group>
// 与元数据接口 GET /api/admin/instance/schema 都从这里生成；存取照 0.26.2：system_setting(name = GENERAL | STORAGE | MEMO_RELATED)，
// value = protojson（store/codec.mjs；字段小驼峰、int64 写字符串、零值省略），迁移来的旧数据能直接读懂。
//
// 组名（URL 里的 <group>）：general = GENERAL、storage = STORAGE、memo = MEMO_RELATED。BASIC（schemaVersion、secretKey）不对外、不可改。
// 第四批加了 nweb 组：NWeb 自己的实例开关（RSS、搜索引擎收录、webhook / SSO 能否指向内网），0.26.2 没有，存在 nweb_instance_setting
// (key = 'instance.nweb')，见 store/nweb-instance.mjs。SSO 提供方（idp 表，每个提供方 13 项）不在这里：一个提供方一条记录，
// 走 /api/admin/idps（表单元数据 GET /api/admin/idps/schema）。
// 密钥项（s3Config.accessKeySecret）第四批起加密存（secret-box.mjs，aad = instance:STORAGE:s3Config.accessKeySecret）；读到 0.26.2 的明文旧值照常认作「已设置」，
// 下次保存 storage 组时转成密文。
// 键：扁平写法，嵌套消息用点号（customProfile.title、s3Config.bucket）。
// 文案不在这里：labelKey / helpKey / 原因的字典键由 schemaOf() 按固定规则生成（见文件末尾），三语文案在 i18n-settings-batch3.json。

import { DEFAULT_REACTIONS } from './db.mjs';
import { GLOBAL_FIELDS, GLOBAL_GROUPS } from './global-fields.mjs';
import { DEFAULT_CONTENT_LENGTH_LIMIT, DEFAULT_UPLOAD_LIMIT_MB, DEFAULT_FILEPATH_TEMPLATE, CONTENT_LIMIT_MIN, CONTENT_LIMIT_MAX, MAX_REACTIONS, MAX_REACTION_CHARS } from './store/instance.mjs';

export const INSTANCE_GROUPS = Object.freeze({ general: 'GENERAL', storage: 'STORAGE', memo: 'MEMO_RELATED' });
// 全部分组（含不存在 system_setting 里的 nweb 组），顺序就是元数据接口里的顺序。
export const ALL_INSTANCE_GROUPS = Object.freeze([...Object.keys(INSTANCE_GROUPS), 'nweb', ...GLOBAL_GROUPS]);
// 存在 nweb_instance_setting（key = instance.<组>）里的组：第四批的 nweb 组，加上 0.6.6 的全局变量各组（有「来源」和「恢复」，密钥加密存）。
export const isNwebGroup = (g) => g === 'nweb' || GLOBAL_GROUPS.includes(g);
export const storedAsOf = (g) => (isNwebGroup(g) ? `nweb_instance_setting:instance.${g}` : `system_setting:${INSTANCE_GROUPS[g]}`);
export const S3_SECRET_AAD = 'instance:STORAGE:s3Config.accessKeySecret';

// 不生效的原因（稳定的代码；文案键 settings.reason.<代码>）。
export const REASONS = Object.freeze({
  no_self_signup: 'NWeb 没有自助注册（用户只能由管理员添加；SSO 也只登录已绑定的本地用户、不自动建号），这一项只存不用',
  unsafe_injection: '往所有人的页面注入脚本 / 样式有 XSS 风险，NWeb 不支持（02 §8-Q10）；迁移来的值保留但不生效',
  overridden_by_service_names: '实例名以 NWeb 的服务名（NWEB_SVC_POSTS 等）为准（02 §2d）',
  s3_not_implemented: 'S3 存储这一批没实现：选 S3 时新附件仍存本地文件；S3 的配置只存不用',
});

const url = (v) => v === '' || /^https:\/\/[^\s]{1,2040}$/i.test(v) || /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(v);
const templateOk = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 256 && !v.includes('\0') && !v.startsWith('/') && !/^[A-Za-z]:/.test(v)
  && !v.split(/[\\/]/).includes('..') && !/\{(?!(filename|timestamp|year|month|day|hour|minute|second|uuid)\})[^}]*\}/.test(v);

// 每一项：key、type（bool | string | int | enum | stringList）、default、校验参数、secret、effective、reason、scope（谁读它：backend | frontend）。
// publicRead：在免登录的 /api/config 里给前端（0.26.2 的 GENERAL / MEMO_RELATED 读是公开的；NWeb 只放前端要用的那几项）。
export const INSTANCE_FIELDS = Object.freeze([
  // ---- GENERAL（0.26.2 读：公开；写：管理员）----
  { group: 'general', key: 'disallowUserRegistration', type: 'bool', default: true, effective: false, reason: 'no_self_signup' },
  // 第四批起生效：只挡普通用户（同 0.26.2），并且只在至少有一个可用的身份提供方时生效；打开时要求有可用的提供方和能经 SSO 登录的管理员（见 routes/admin.mjs）。
  { group: 'general', key: 'disallowPasswordAuth', type: 'bool', default: false, effective: true, scope: 'backend' },
  { group: 'general', key: 'additionalScript', type: 'string', default: '', maxLength: 65536, effective: false, reason: 'unsafe_injection' },
  { group: 'general', key: 'additionalStyle', type: 'string', default: '', maxLength: 65536, effective: false, reason: 'unsafe_injection' },
  { group: 'general', key: 'customProfile.title', type: 'string', default: '', maxLength: 64, effective: false, reason: 'overridden_by_service_names' },
  { group: 'general', key: 'customProfile.description', type: 'string', default: '', maxLength: 500, effective: true, scope: 'frontend', publicRead: true },
  { group: 'general', key: 'customProfile.logoUrl', type: 'string', default: '', maxLength: 512 * 1024, check: url, checkHint: 'https 地址或 data:image/(png|jpeg|gif|webp);base64', effective: true, scope: 'frontend', publicRead: true },
  { group: 'general', key: 'weekStartDayOffset', type: 'int', default: 0, min: 0, max: 6, effective: true, scope: 'frontend', publicRead: true },
  { group: 'general', key: 'disallowChangeUsername', type: 'bool', default: false, effective: true, scope: 'backend', publicRead: true },
  { group: 'general', key: 'disallowChangeNickname', type: 'bool', default: false, effective: true, scope: 'backend', publicRead: true },
  // ---- STORAGE（0.26.2 读写都只限管理员）----
  { group: 'storage', key: 'storageType', type: 'enum', default: 'LOCAL', options: [
    { value: 'DATABASE', effective: true }, { value: 'LOCAL', effective: true }, { value: 'S3', effective: false, reason: 's3_not_implemented' },
  ], effective: true, scope: 'backend' },
  { group: 'storage', key: 'filepathTemplate', type: 'string', default: DEFAULT_FILEPATH_TEMPLATE, check: templateOk,
    checkHint: '相对数据目录的路径，1–256 字，不能是绝对路径、不能有 ..，占位符只认 {filename}{timestamp}{year}{month}{day}{hour}{minute}{second}{uuid}', effective: true, scope: 'backend' },
  { group: 'storage', key: 'uploadSizeLimitMb', type: 'int', default: DEFAULT_UPLOAD_LIMIT_MB, min: 1, max: 100, effective: true, scope: 'backend' },
  { group: 'storage', key: 's3Config.accessKeyId', type: 'string', default: '', maxLength: 256, effective: false, reason: 's3_not_implemented' },
  { group: 'storage', key: 's3Config.accessKeySecret', type: 'string', default: '', maxLength: 512, secret: true, effective: false, reason: 's3_not_implemented' },
  { group: 'storage', key: 's3Config.endpoint', type: 'string', default: '', maxLength: 512, effective: false, reason: 's3_not_implemented' },
  { group: 'storage', key: 's3Config.region', type: 'string', default: '', maxLength: 64, effective: false, reason: 's3_not_implemented' },
  { group: 'storage', key: 's3Config.bucket', type: 'string', default: '', maxLength: 256, effective: false, reason: 's3_not_implemented' },
  { group: 'storage', key: 's3Config.usePathStyle', type: 'bool', default: false, effective: false, reason: 's3_not_implemented' },
  // ---- MEMO_RELATED（0.26.2 读：公开；写：管理员）——校验沿用第二批的 checkMemoRelated ----
  { group: 'memo', key: 'disallowPublicVisibility', type: 'bool', default: false, effective: true, scope: 'backend', publicRead: true },
  { group: 'memo', key: 'displayWithUpdateTime', type: 'bool', default: false, effective: true, scope: 'backend', publicRead: true },
  { group: 'memo', key: 'contentLengthLimit', type: 'int', default: DEFAULT_CONTENT_LENGTH_LIMIT, min: CONTENT_LIMIT_MIN, max: CONTENT_LIMIT_MAX, effective: true, scope: 'backend', publicRead: true },
  { group: 'memo', key: 'enableDoubleClickEdit', type: 'bool', default: false, effective: true, scope: 'frontend', publicRead: true },
  { group: 'memo', key: 'reactions', type: 'stringList', default: [...DEFAULT_REACTIONS], maxItems: MAX_REACTIONS, maxLength: MAX_REACTION_CHARS, effective: true, scope: 'backend', publicRead: true },
  // ---- nweb（第四批；NWeb 自己的开关，只有管理员能读写）----
  { group: 'nweb', key: 'rssEnabled', type: 'bool', default: false, effective: true, scope: 'backend' },
  { group: 'nweb', key: 'allowSearchIndexing', type: 'bool', default: false, effective: true, scope: 'backend' },
  { group: 'nweb', key: 'webhookAllowPrivateNetwork', type: 'bool', default: false, effective: true, scope: 'backend' },
  { group: 'nweb', key: 'ssoAllowPrivateNetwork', type: 'bool', default: false, effective: true, scope: 'backend' },
  // 0.6.5：聊天的实时定位共享（05-聊天.md §25）。默认开；关掉后 /api/chat/conversations/:id/live-location* 404、/api/config.chat.liveLocation = false，进行中的共享立即结束。
  { group: 'nweb', key: 'chatLiveLocation', type: 'bool', default: true, effective: true, scope: 'backend' },
  // T-119：播放小组（剧集 / 电影共用进度）。缺省取品牌的 features.playGroups（TYDD 开，NWEB、MINI 关）；关掉后入口隐藏、进度不再同步，小组和记录都留着。
  { group: 'nweb', key: 'playGroups', type: 'bool', default: false, effective: true, scope: 'backend' },
  // T-086：默认全员参与的作者（用户名，空 = 不启用）。TYDD 填 Sora 的用户名，其他实例留空。
  { group: 'nweb', key: 'autoParticipantsAuthor', type: 'string', default: '', maxLength: 32, effective: true, scope: 'backend' },
  { group: 'nweb', key: 'photos.phoneSync.largeBatchThreshold', type: 'int', default: 100, min: 1, max: 1000, effective: true, scope: 'backend' },
  // ---- 0.6.6：项目级全局变量（services / assistant / geo / stt / push / security / appearance / defaults），见 global-fields.mjs ----
  ...GLOBAL_FIELDS,
]);

export const fieldsOf = (group) => INSTANCE_FIELDS.filter((f) => f.group === group);

// 嵌套取值 / 写值（点号路径）。
const getPath = (obj, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
function setPath(obj, key, value) {
  const parts = key.split('.');
  let o = obj;
  for (const p of parts.slice(0, -1)) { o[p] = o[p] && typeof o[p] === 'object' ? { ...o[p] } : {}; o = o[p]; }
  o[parts.at(-1)] = value;
}

// 读出来的 protojson 对象（codec 已补零值）→ 有效值（零值按 0.26.2 / NWeb 的读取规则换成默认值）。
export function effectiveValue(f, raw) {
  const v = getPath(raw, f.key);
  if (isNwebGroup(f.group)) return typeof v === typeof f.default ? v : f.default; // 没写过 = 默认值（不是零值）
  if (f.key === 'contentLengthLimit') return v > 0 ? v : DEFAULT_CONTENT_LENGTH_LIMIT;
  if (f.key === 'uploadSizeLimitMb') return v > 0 ? v : DEFAULT_UPLOAD_LIMIT_MB;
  if (f.key === 'filepathTemplate') return v || DEFAULT_FILEPATH_TEMPLATE;
  if (f.key === 'reactions') return Array.isArray(v) && v.length ? v : [...DEFAULT_REACTIONS];
  // 0.26.2 的 storageType 零值是 STORAGE_TYPE_UNSPECIFIED，读的时候当 DATABASE（defaultInstanceStorageType）。
  if (f.key === 'storageType') return v === 'STORAGE_TYPE_UNSPECIFIED' || !v ? 'DATABASE' : v;
  if (f.key === 'disallowUserRegistration') return v === true; // 库里没写 = false（0.26.2 的零值）；NWeb 建库时写 true
  if (f.type === 'bool') return v === true;
  if (f.type === 'int') return Number.isInteger(v) ? v : 0;
  if (f.type === 'stringList') return Array.isArray(v) ? v : [];
  return typeof v === 'string' ? v : '';
}

// 校验一项提交的值 → null（合格）或一句中文说明。
export function checkField(f, v) {
  const name = `「${f.key}」`;
  if (f.type === 'bool') return typeof v === 'boolean' ? null : `${name}只能是 true 或 false`;
  if (f.type === 'int') return Number.isInteger(v) && v >= f.min && v <= f.max ? null : `${name}要是 ${f.min} 到 ${f.max} 之间的整数`;
  if (f.type === 'enum') return f.options.some((o) => o.value === v) ? null : `${name}只能是 ${f.options.map((o) => o.value).join('、')}`;
  if (f.kind === 'order') {
    return Array.isArray(v) && v.length === f.options.length && new Set(v).size === v.length
      && v.every((value) => f.options.some((o) => o.value === value))
      ? null : `${name}必须恰好包含 ${f.options.map((o) => o.value).join('、')} 各一次`;
  }
  if (f.type === 'stringList') {
    if (!Array.isArray(v) || v.length > f.maxItems) return `${name}要是数组，最多 ${f.maxItems} 个`;
    const seen = new Set();
    for (const e of v) {
      if (typeof e !== 'string' || !e || e !== e.trim() || e.length > f.maxLength || /[\u0000-\u001f\u007f\s]/.test(e)) return `${name}的每一项都要是 1 到 ${f.maxLength} 个字符、不含空白和控制字符的文字`;
      if (seen.has(e)) return `${name}里有重复的`;
      seen.add(e);
    }
    return null;
  }
  if (typeof v !== 'string') return `${name}要是文字`;
  if (f.maxLength && v.length > f.maxLength) return `${name}太长了（最多 ${f.maxLength} 个字符）`;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return `${name}里有控制字符`;
  if (f.check && !f.check(v)) return `${name}格式不对：${f.checkHint}`;
  return null;
}

// 管理员提交的一组改动 → { changes } 或 { error: {code, message} }。不认识的键、类型不对一律拒绝，整体不改。
export function checkGroupChanges(group, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0) return { error: { code: 'bad_request', message: '请提交要修改的设置' } };
  const fields = fieldsOf(group);
  const changes = {};
  for (const [k, v] of Object.entries(body)) {
    const f = fields.find((x) => x.key === k);
    if (!f) return { error: { code: 'bad_setting', message: `没有「${String(k).slice(0, 60)}」这个设置项` } };
    const problem = checkField(f, v);
    if (problem) return { error: { code: 'bad_setting', message: problem } };
    changes[k] = v;
  }
  return { changes };
}

// 一组的读出形状：values（扁平键，不含密钥）、secrets（密钥项只给 set）、defaults（扁平键，不含密钥）。
export function groupView(group, raw) {
  const values = {};
  const secrets = {};
  const defaults = {};
  for (const f of fieldsOf(group)) {
    if (f.secret) { secrets[f.key] = { set: Boolean(getPath(raw, f.key)) }; continue; }
    values[f.key] = effectiveValue(f, raw);
    defaults[f.key] = Array.isArray(f.default) ? [...f.default] : f.default;
  }
  return { group, values, secrets, defaults };
}

// 把改动合进库里的原值（保留不认识的字段之外的一切；codec 编码时只输出登记的字段）。密钥给 '' = 清除。
// MEMO_RELATED 的 reactions 给空数组 = 恢复默认（0.26.2 读时空列表就用默认）；storageType 直接写名字。
export function mergeChanges(raw, changes) {
  const next = JSON.parse(JSON.stringify(raw ?? {}));
  for (const [k, v] of Object.entries(changes)) setPath(next, k, Array.isArray(v) ? [...v] : v);
  return next;
}

// 前端 /api/config 里要的那几项（publicRead）。
export function publicInstance(rawByGroup) {
  const out = {};
  for (const f of INSTANCE_FIELDS) if (f.publicRead && f.group === 'general') out[f.key.replace('customProfile.', '')] = effectiveValue(f, rawByGroup.general);
  return out;
}

// 字典键的命名规则（稳定）：
//   项的名称 settings.instance.<group>.<key>.label、说明 settings.instance.<group>.<key>.help、填写格式 .hint（只有带格式校验的项，0.6.7）（key 里的点号原样保留）；
//   枚举选项 settings.instance.<group>.<key>.option.<value>；不生效的原因 settings.reason.<reason>；分组 settings.instance.<group>.title。
export const instanceLabelKey = (group, key) => `settings.instance.${group}.${key}.label`;
export const instanceHintKey = (group, key) => `settings.instance.${group}.${key}.hint`;
export const instanceHelpKey = (group, key) => `settings.instance.${group}.${key}.help`;

export function instanceSchema() {
  return {
    groups: ALL_INSTANCE_GROUPS.map((g) => ({
      group: g, storedAs: storedAsOf(g), titleKey: `settings.instance.${g}.title`,
      read: g === 'storage' || isNwebGroup(g) ? 'admin' : 'public', write: 'admin',
      items: fieldsOf(g).map((f) => ({
        key: f.key, group: g, type: f.type,
        // order：固定选项的全排列，前端按 options 标签画拖动排序。
        ...(f.kind === 'order' ? { kind: 'order' } : {}),
        ...(f.options ? { options: f.options.map((o) => ({ value: o.value, labelKey: `settings.instance.${g}.${f.key}.option.${o.value}`, effective: o.effective, ...(o.reason ? { reason: o.reason, reasonKey: `settings.reason.${o.reason}` } : {}) })) } : {}),
        ...(f.min !== undefined ? { min: f.min, max: f.max } : {}),
        // 0.6.8：kind: 'range' = 滑块（整数，min / max / step）；连续范围只给两端文案，
        // 中间值由前端按百分比显示，不生成 101 个重复的词条键。
        ...(f.kind === 'range' ? {
          kind: 'range',
          step: f.step ?? 1,
          stops: (f.continuous ? [f.min, f.max] : Array.from({ length: Math.floor((f.max - f.min) / (f.step ?? 1)) + 1 }, (_, i) => f.min + i * (f.step ?? 1)))
            .map((value) => ({ value, labelKey: `settings.instance.${g}.${f.key}.stop.${value}` })),
        } : {}),
        ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}),
        ...(f.maxItems !== undefined ? { maxItems: f.maxItems } : {}),
        default: f.secret ? null : (Array.isArray(f.default) ? [...f.default] : f.default),
        secret: Boolean(f.secret), effective: f.effective,
        ...(f.effective ? { scope: f.scope } : { reason: f.reason, reasonKey: `settings.reason.${f.reason}` }),
        labelKey: instanceLabelKey(g, f.key), helpKey: instanceHelpKey(g, f.key),
        // 0.6.6（存在 nweb_instance_setting 的组）：env = 对应的环境变量（没有 = 只能在设置里改；值来自哪一层见 GET 的 sources）；
        // resettable = 可以「恢复为环境变量值 / 默认值」（DELETE /api/admin/instance/<组>/<键>）；danger = 改错会影响所有人访问或使已有数据失效，前端二次确认
        // （确认文案的字典键 dangerKey）；generatable = 密钥项，前端可以随机生成一个新值再用 PUT 写入（后端从不回显密钥）。
        ...(isNwebGroup(g) ? { resettable: true } : {}),
        ...(f.env ? { env: f.env } : {}),
        ...(f.danger ? { danger: true, dangerKey: `settings.instance.${g}.${f.key}.danger` } : {}),
        ...(f.generatable ? { generatable: true } : {}),
        // hint = 中文原文（兜底）；hintKey = 三语字典键 settings.instance.<组>.<键>.hint（0.6.7，前端用它显示填写格式的说明）
        ...(f.checkHint ? { hint: f.checkHint, hintKey: instanceHintKey(g, f.key) } : {}),
      })),
    })),
  };
}
