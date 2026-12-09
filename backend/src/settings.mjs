// 每用户设置。统一设置页的所有项都走这里，存在 nweb_user_setting（SQL 在 store/user-settings.mjs）。
//
// 登记表 REGISTRY：每个键一行，写明默认值和校验函数。以后加设置项只需在这里加一行。
//   default(config)  返回默认值（可以取环境变量，例如 NWEB_POST_VISIBILITY）
//   check(value)     合法返回 null，不合法返回一句能直接给用户看的中文说明
// 库里只存用户改过的键（JSON 文本）；读的时候和默认值合并。登记表里删掉的键，库里残留的行会被忽略。

import { writeTx } from './db.mjs';
import { VISIBILITIES } from './store/codec.mjs';
import { LANGS } from './config.mjs';
import { createUserSettingStore } from './store/user-settings.mjs';
import { PUSH_SETTING_KEYS } from './push-kinds.mjs';
import { CHAT_SETTINGS } from './chat/settings.mjs';

const EDITOR_MODES = ['family', 'me', 'custom'];
const REGISTRY = {
  post_editors: {
    default: () => 'me',
    check: (v) => EDITOR_MODES.includes(v) ? null : '默认编辑范围只能是 family、me 或 custom',
  },
  post_editors_custom: {
    default: () => [],
    check: (v) => Array.isArray(v) && v.length <= 100 && v.every((id) => Number.isSafeInteger(id) && id > 0)
      && new Set(v).size === v.length ? null : '指定的人必须是 0–100 个不重复的正整数用户 id',
  },
  'video.autoplay_next': {
    default: () => true,
    check: (v) => (typeof v === 'boolean' ? null : '自动播放下一集只能是开或关'),
  },
  post_visibility: {
    default: (config) => config.postVisibility,
    check: (v) => (VISIBILITIES.includes(v) ? null : '默认可见范围只能是 private、workspace 或 public'),
  },
  // 动态列表的布局和时间方向（第二批）。0.26.2 存在浏览器本地（MemoDisplaySettingMenu：LIST / MASONRY、时间正序 / 倒序），
  // NWeb 按「以 NWeb 为准」放进用户设置，换设备也跟着走。post_sort 对应列表接口的 sort=desc|asc。
  post_layout: {
    default: () => 'list',
    check: (v) => (['list', 'masonry'].includes(v) ? null : '动态布局只能是 list 或 masonry'),
  },
  post_sort: {
    default: () => 'desc',
    check: (v) => (['desc', 'asc'].includes(v) ? null : '动态排序只能是 desc（新的在前）或 asc（旧的在前）'),
  },
  // 动态定位（06-定位.md §8.1）：写动态时建议附近地点（默认关：打开后发布面板会在后台定位一次，只提示、不自动附上）；
  // 「在地图应用中打开」排第一的地图应用：auto（苹果设备 Apple 地图，其他 Google 地图）| apple | google。
  location_suggest: {
    default: () => false,
    check: (v) => (typeof v === 'boolean' ? null : '「建议附近地点」只能是开（true）或关（false）'),
  },
  location_map_app: {
    default: () => 'auto',
    check: (v) => (['auto', 'apple', 'google'].includes(v) ? null : '地图应用只能是 auto、apple 或 google'),
  },
  // 外观（第三批）：auto（跟随系统）| light | dark。0.26.2 的 user_setting GENERAL.theme（default / default-dark / midnight / paper / whitewall）
  // 按 02 §2d 以 NWeb 为准；放进用户设置后换设备也跟着走（以前只在前端本地）。迁移时 default-dark → dark，其他 → auto。
  theme: {
    default: () => 'auto',
    check: (v) => (['auto', 'light', 'dark'].includes(v) ? null : '外观只能是 auto、light 或 dark'),
  },
  // 界面语言。没设时取 NWEB_DEFAULT_LANG（再没有是 en）。管理员建用户时也写这个键。
  lang: {
    default: (config) => config.defaultLang,
    check: (v) => (LANGS.includes(v) ? null : `界面语言只能是 ${LANGS.join('、')}`),
  },
  // 推送项目（01-架构.md「推送」，键见 push-kinds.mjs）：每用户、布尔、默认全开。
  // 「这台设备接收推送」不是设置，由该设备有没有订阅决定（nweb_push_sub）。
  ...Object.fromEntries(PUSH_SETTING_KEYS.map((key) => [key, {
    default: () => true,
    check: (v) => (typeof v === 'boolean' ? null : '推送开关只能是开（true）或关（false）'),
  }])),
  // 聊天（05-聊天.md §10.2）：自动转文字、连续播放、回车键、通知会话静音。
  ...CHAT_SETTINGS,
};

export class SettingsError extends Error {}

// 动态候选与照片备份共用的通知偏好。它们单独走 notifications 接口，
// 不混进旧的 push.* 设置，给后台推送 worker 一个稳定、平面的读取形状。
export const NOTIFICATION_DEFAULTS = Object.freeze({
  health: true,
  sora: true,
  upload: true,
  startMinute: 1200,
  endMinute: 1440,
});
const NOTIFICATION_KEYS = Object.freeze(Object.keys(NOTIFICATION_DEFAULTS));
const NOTIFICATION_STORE_KEYS = Object.freeze(Object.fromEntries(NOTIFICATION_KEYS.map((key) => [key, `notifications.${key}`])));

function validMinute(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1440;
}

// ---- 设置元数据（第三批，GET /api/settings/schema）----
// 每个登记的键：{ key, group, type: bool | enum, options?, default, secret: false, effective: true, labelKey, helpKey, via: 'settings' }。
// 另外列出不走 /api/settings、但属于「用户级设置」的项（资料、改密码、快捷筛选、已登录设备；第四批起 webhook、访问令牌、SSO 绑定）。
// 字典键规则：settings.user.<key>.label / .help；枚举选项 settings.user.<key>.option.<value>；分组 settings.user.group.<group>.title。
const ENUM_OPTIONS = {
  post_editors: EDITOR_MODES,
  post_visibility: [...VISIBILITIES], post_layout: ['list', 'masonry'], post_sort: ['desc', 'asc'], location_map_app: ['auto', 'apple', 'google'],
  lang: [...LANGS], theme: ['auto', 'light', 'dark'], 'chat.enter_send': ['send', 'newline'],
};
const groupOfKey = (k) => (k.startsWith('push.') ? 'push' : k.startsWith('chat.') ? 'chat' : k.startsWith('location_') ? 'location'
  : k.startsWith('post_') ? 'posts' : k.startsWith('video.') ? 'video' : 'general');
// 不在设置登记表里、由专门接口管的用户级项（02 §2b 的 13 项里剩下的那些）。
export const USER_EXTRA_ITEMS = Object.freeze([
  { key: 'profile.username', group: 'account', type: 'string', via: 'profile', effective: true },
  { key: 'profile.displayName', group: 'account', type: 'string', via: 'profile', effective: true },
  { key: 'profile.email', group: 'account', type: 'string', via: 'profile', effective: true },
  { key: 'profile.avatarUrl', group: 'account', type: 'image', via: 'profile', effective: true },
  { key: 'profile.description', group: 'account', type: 'text', via: 'profile', effective: true },
  { key: 'password', group: 'account', type: 'password', via: 'password', secret: true, effective: true },
  { key: 'sessions', group: 'account', type: 'list', via: 'sessions', effective: true },
  { key: 'shortcuts', group: 'posts', type: 'list', via: 'shortcuts', effective: true },
  // 第四批：0.26.2 user_setting 的 WEBHOOKS / PERSONAL_ACCESS_TOKENS 生效；SSO 绑定是 NWeb 的（0.26.2 没有绑定的概念）。
  { key: 'webhooks', group: 'posts', type: 'list', via: 'webhooks', secret: true, effective: true },
  { key: 'accessTokens', group: 'account', type: 'list', via: 'tokens', secret: true, effective: true },
  { key: 'ssoBindings', group: 'account', type: 'list', via: 'sso', effective: true },
]);
const VIA_PATHS = { settings: '/api/settings', profile: '/api/auth/profile', password: '/api/auth/password', sessions: '/api/auth/sessions', shortcuts: '/api/posts/shortcuts',
  webhooks: '/api/webhooks', tokens: '/api/tokens', sso: '/api/auth/sso/bindings' };

export function userSettingsSchema(config) {
  const items = Object.entries(REGISTRY).map(([key, def]) => {
    const d = def.default(config);
    const options = ENUM_OPTIONS[key];
    return {
      key, group: groupOfKey(key), type: options ? 'enum' : Array.isArray(d) ? 'list' : typeof d === 'boolean' ? 'bool' : 'string',
      ...(options ? { options: options.map((v) => ({ value: v, labelKey: `settings.user.${key}.option.${v}` })) } : {}),
      default: d, secret: false, effective: true, via: 'settings', path: VIA_PATHS.settings,
      labelKey: `settings.user.${key}.label`, helpKey: `settings.user.${key}.help`,
    };
  });
  for (const x of USER_EXTRA_ITEMS) {
    items.push({
      key: x.key, group: x.group, type: x.type, default: null, secret: Boolean(x.secret), effective: x.effective, via: x.via, path: x.via ? VIA_PATHS[x.via] : null,
      ...(x.effective ? {} : { reason: x.reason, reasonKey: `settings.reason.${x.reason}` }),
      labelKey: `settings.user.${x.key}.label`, helpKey: `settings.user.${x.key}.help`,
    });
  }
  const groups = [...new Set(items.map((i) => i.group))].map((g) => ({ group: g, titleKey: `settings.user.group.${g}.title` }));
  return { groups, items };
}

export function createSettings({ db, config, autoAuthorId = () => null }) {
  const store = createUserSettingStore(db);

  // 该用户的全部设置，已合并默认值。
  function getAll(userId) {
    const out = {};
    for (const [key, def] of Object.entries(REGISTRY)) out[key] = def.default(config);
    const rows = store.rows(userId);
    const personal = rows.some(({ key }) => key === 'post_editors');
    const legacy = !personal && userId === autoAuthorId();
    out.post_editors_source = personal ? 'personal' : legacy ? 'legacy' : 'default';
    if (legacy) out.post_editors = 'family';
    for (const { key, value } of rows) {
      if (!(key in REGISTRY)) continue;
      try { out[key] = JSON.parse(value); } catch {}
    }
    return out;
  }

  // 先全部校验，有一个不对就整体不改（抛 SettingsError，message 是给用户看的中文）。
  function validate(changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new SettingsError('请提交要修改的设置');
    for (const [key, value] of Object.entries(changes)) {
      const def = Object.hasOwn(REGISTRY, key) ? REGISTRY[key] : null;
      if (!def) throw new SettingsError(`没有「${String(key).slice(0, 40)}」这个设置项`);
      const problem = def.check(value);
      if (problem) throw new SettingsError(problem);
    }
    return Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, JSON.stringify(v)]));
  }

  // 改若干键。opts.inTx：调用方已开写事务（建用户时和 user 行一起写）。
  function update(userId, changes, opts = {}) {
    store.put(userId, validate(changes), opts);
    return opts.inTx ? null : getAll(userId);
  }

  function readNotifications(userId, { explicitOnly = false } = {}) {
    const out = explicitOnly ? {} : { ...NOTIFICATION_DEFAULTS };
    for (const { key, value } of store.rows(userId)) {
      if (!key.startsWith('notifications.')) continue;
      const name = key.slice('notifications.'.length);
      if (Object.hasOwn(NOTIFICATION_DEFAULTS, name)) out[name] = JSON.parse(value);
    }
    return out;
  }

  function validateNotifications(userId, changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) || Object.keys(changes).length === 0) {
      throw new SettingsError('请提交要修改的通知设置');
    }
    for (const key of Object.keys(changes)) {
      if (!NOTIFICATION_KEYS.includes(key)) throw new SettingsError(`没有「${String(key).slice(0, 40)}」这个通知设置项`);
      const value = changes[key];
      if (['health', 'sora', 'upload'].includes(key)) {
        if (typeof value !== 'boolean') throw new SettingsError('通知开关只能是开（true）或关（false）');
      } else if (!validMinute(value)) {
        throw new SettingsError('提醒时间要是 0 到 1440 之间的整数');
      }
    }
    const next = { ...readNotifications(userId), ...changes };
    if (next.startMinute >= next.endMinute) throw new SettingsError('提醒开始时间要早于结束时间');
    return next;
  }

  function updateNotifications(userId, changes) {
    return writeTx(db, () => {
      const next = validateNotifications(userId, changes);
      const encoded = Object.fromEntries(Object.entries(changes).map(([key, value]) => [NOTIFICATION_STORE_KEYS[key], JSON.stringify(value)]));
      store.put(userId, encoded, { inTx: true });
      return next;
    });
  }

  return {
    getAll,
    update,
    readNotifications,
    updateNotifications,
  };
}
