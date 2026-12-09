// 管理员接口，全部要求登录且是管理员（角色每次从 user 表读）：
//   GET   /api/admin/users                 → { items: [user...], nextCursor: null }（包括停用的；不分页）
//   POST  /api/admin/users                 {username, displayName, password, animal, birthday?, role?, lang?} → 201 { user }（T-368：animal 必填）
//   PATCH /api/admin/users/:id             {displayName?, lang?, role?, disabled?, animal?, birthday?} → { user }（birthday: null 清空）
//   PUT   /api/admin/family/mascot         {name, animal} | null → { mascot }（T-368：家庭固定形象，如猫 Sora）
//   POST  /api/admin/users/:id/password    {password} → { ok: true }（管理员重置，不需要旧密码）
// user = { id, username, displayName, role: 'admin'|'user', disabled, lang, animal, birthday }（animal / birthday 契约见 vendor/digitaq-core/src/festive/README.md）
//
// 规则：
//   - 用户名照 Memos 规则（字母数字开头结尾、中间可有连字符、1–32 位），查重不区分大小写（修 §4.1-14）；
//   - 新密码 8–72 字节；
//   - 不能停用自己；不能让「启用的管理员」变成 0 个（降级或停用最后一个都拒绝）；
//   - 停用、重置密码：该用户的全部会话立即失效；
//   - 不做删除用户（§4.1-13：0.26.2 删用户会留下孤儿数据）。
// 实例设置（第二批起 memo 组；第三批补齐 general、storage 两组和元数据接口，见下文 /instance/*）：
//   存在 system_setting(name = GENERAL | STORAGE | MEMO_RELATED)，protojson 编码，和 0.26.2 一致；
//   MEMO_RELATED 读的时候补默认值：contentLengthLimit 没设 → 8192，reactions 空 → 默认 8 个。

import { Hono } from 'hono';
import { LANGS } from '../config.mjs';
import { writeTx } from '../db.mjs';
import { ROLES, isValidUsername } from '../store/codec.mjs';
import { apiError } from '../errors.mjs';
import { hashPassword, checkNewPassword } from '../password.mjs';
import { INSTANCE_GROUPS, ALL_INSTANCE_GROUPS, S3_SECRET_AAD, checkGroupChanges, groupView, mergeChanges, instanceSchema, isNwebGroup, fieldsOf } from '../instance-schema.mjs';
import { SettingInvalid } from '../effective-config.mjs';
import * as webPush from 'web-push';
import { seal, resealIfPlain } from '../secret-box.mjs';
import { requireLogin, requireAdmin, passwordError } from './auth.mjs';
import { isAnimal, parseBirthday } from '#digitaq-core/festive/index.mjs';
import { MASCOT_KEY } from '../store/member-profile.mjs';

const BAD_ANIMAL = '请选一个动物形象';
const BAD_BIRTHDAY = '生日要写成 月-日（MM-DD）或 年-月-日';

export const MAX_DISPLAY_NAME = 64;
export const USERNAME_RULE = '用户名只能用字母、数字和连字符（不能以连字符开头或结尾），最多 32 位';
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 显示名：去掉首尾空白后 1–64 个字，不能有控制字符。
export function cleanDisplayName(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || [...t].length > MAX_DISPLAY_NAME || /[\u0000-\u001f\u007f]/.test(t)) return null;
  return t;
}

const parseId = (text) => (/^[1-9]\d{0,9}$/.test(text) ? Number(text) : null);

export function adminRoutes({ store, sessions, settings, config, sso, live, media, push }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  r.use('*', requireAdmin());
  // T-422：家庭系总开关（features.family，缺省关）。关着时建号、改资料都不要求也不写动物／生日；库里已有的资料不动。
  const familyOn = config?.features?.family === true;

  // push.apnsConfigError() is an optional runtime signal from the delivery layer.
  r.get('/diagnostics', (c) => {
    const invalid = Boolean(config.apns?.configError) || push?.apnsConfigError?.() === true;
    return c.json({ items: invalid ? [{ code: 'apns_config_invalid', message: '苹果推送：配置无效' }] : [] });
  });

  const present = (u) => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role, disabled: u.disabled, lang: settings.getAll(u.id).lang, ...store.memberProfiles.get(u.id) });
  const userNotFound = (c) => apiError(c, 404, 'user_not_found', '没有这个用户');

  r.get('/users', (c) => c.json({ items: store.users.list().map(present), nextCursor: null }));

  r.post('/users', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) return apiError(c, 400, 'bad_request', '请提交要新建的用户信息');
    const { username, password } = body;
    if (!isValidUsername(username)) return apiError(c, 400, 'bad_username', USERNAME_RULE);
    const displayName = cleanDisplayName(body.displayName);
    if (!displayName) return apiError(c, 400, 'bad_display_name', `显示名不能是空的，最多 ${MAX_DISPLAY_NAME} 个字`);
    const problem = checkNewPassword(password);
    if (problem) throw passwordError(problem);
    const role = body.role === undefined ? 'user' : body.role;
    if (!ROLES.includes(role)) return apiError(c, 400, 'bad_role', '角色只能是 admin 或 user');
    const lang = body.lang === undefined || body.lang === null || body.lang === '' ? config.defaultLang : body.lang;
    if (!LANGS.includes(lang)) return apiError(c, 400, 'bad_lang', `界面语言只能是 ${LANGS.join('、')}`);
    if (familyOn && !isAnimal(body.animal)) return apiError(c, 400, 'bad_animal', BAD_ANIMAL);
    const birthday = familyOn ? (body.birthday ?? null) : null;
    if (birthday !== null && !parseBirthday(birthday)) return apiError(c, 400, 'bad_birthday', BAD_BIRTHDAY);

    const passwordHash = await hashPassword(password);
    // 用户行和 lang 在同一个事务里写：不会出现「用户建好了、语言没写上」。
    const id = writeTx(store.db, () => {
      const uid = store.users.insertInTx({ username, displayName, passwordHash, role });
      settings.update(uid, { lang }, { inTx: true });
      if (familyOn) store.memberProfiles.set(uid, { animal: body.animal, birthday }, c.get('userId'));
      store.coedit.joinedFamily(uid);
      return uid;
    });
    return c.json({ user: present(store.users.getById(id)) }, 201);
  });

  r.patch('/users/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return userNotFound(c);
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) return apiError(c, 400, 'bad_request', '请提交要修改的内容');
    const allowed = ['displayName', 'lang', 'role', 'disabled', 'animal', 'birthday'];
    const keys = Object.keys(body);
    if (keys.length === 0) return apiError(c, 400, 'bad_request', '请提交要修改的内容');
    const unknown = keys.find((k) => !allowed.includes(k));
    if (unknown) return apiError(c, 400, 'bad_request', `不能修改「${String(unknown).slice(0, 40)}」`);

    // 先全部校验，再动手：一个不对就什么都不改。
    const changes = {};
    if (Object.hasOwn(body, 'displayName')) {
      changes.displayName = cleanDisplayName(body.displayName);
      if (!changes.displayName) return apiError(c, 400, 'bad_display_name', `显示名不能是空的，最多 ${MAX_DISPLAY_NAME} 个字`);
    }
    if (Object.hasOwn(body, 'lang') && !LANGS.includes(body.lang)) return apiError(c, 400, 'bad_lang', `界面语言只能是 ${LANGS.join('、')}`);
    if (Object.hasOwn(body, 'role')) {
      if (!ROLES.includes(body.role)) return apiError(c, 400, 'bad_role', '角色只能是 admin 或 user');
      changes.role = body.role;
    }
    if (Object.hasOwn(body, 'disabled')) {
      if (typeof body.disabled !== 'boolean') return apiError(c, 400, 'bad_request', '请说明是停用还是启用');
      changes.disabled = body.disabled;
    }
    if (familyOn && Object.hasOwn(body, 'animal') && !isAnimal(body.animal)) return apiError(c, 400, 'bad_animal', BAD_ANIMAL);
    if (familyOn && Object.hasOwn(body, 'birthday') && body.birthday !== null && !parseBirthday(body.birthday)) return apiError(c, 400, 'bad_birthday', BAD_BIRTHDAY);
    if (!store.users.getById(id)) return userNotFound(c);

    const wasFamily = store.users.isFamily(id);
    const { user, disabledChanged } = store.users.update(id, changes, { actorId: c.get('userId') });
    if (familyOn && (Object.hasOwn(body, 'animal') || Object.hasOwn(body, 'birthday'))) store.memberProfiles.set(id, { animal: body.animal, birthday: body.birthday }, c.get('userId'));
    if (!wasFamily) store.coedit.joinedFamily(id); // 之前不是家人、现在是（访客升家人、停用恢复）：自动进「默认全员参与的作者」的动态名单；成员↔管理员改角色不算
    if (Object.hasOwn(body, 'lang')) settings.update(id, { lang: body.lang });
    // 停用：已有会话立即失效（修 §4.1-8；requireLogin 每次也会查状态，这里是把行删干净）。
    if (disabledChanged && user.disabled) {
      sessions.endAllForUser(id);
      await media.backup.invalidateUploads(id);
    }
    return c.json({ user: present(user) });
  });

  // T-368：家庭固定形象（不是账号的家庭成员，如猫 Sora）。null ＝清除。
  r.put('/family/mascot', async (c) => {
    const body = await c.req.json().catch(() => undefined);
    if (body === null) { store.instanceSettings.remove(MASCOT_KEY); return c.json({ mascot: null }); }
    const name = cleanDisplayName(body?.name);
    if (!name) return apiError(c, 400, 'bad_display_name', `名字不能是空的，最多 ${MAX_DISPLAY_NAME} 个字`);
    if (!isAnimal(body.animal)) return apiError(c, 400, 'bad_animal', BAD_ANIMAL);
    const mascot = { name, animal: body.animal };
    store.instanceSettings.set(MASCOT_KEY, mascot, c.get('userId'));
    return c.json({ mascot });
  });

  // ---- 实例设置（第三批：全部分组；登记表、校验、生效情况在 src/instance-schema.mjs）----
  //   GET /api/admin/instance/schema        → { groups: [{ group, items: [...] }] }（每项的类型、可选值、默认值、是否密钥、是否生效、字典键）
  //   GET /api/admin/instance/<group>       → { group, values, secrets: { <密钥键>: { set } }, defaults }（memo 组另带旧形状 memo）
  //   PUT /api/admin/instance/<group>       扁平键（customProfile.title、s3Config.bucket…）的任意几项 → 同 GET（只改给出的；立即生效）
  //   密钥项（s3Config.accessKeySecret）只写不回显：读的时候只有 secrets.<键>.set；写 '' = 清除。
  const groupBody = (g) => {
    if (isNwebGroup(g)) return live.view(g); // 0.6.6：带 sources（每项来自 settings / env / default）
    const view = groupView(g, store.instance.raw(INSTANCE_GROUPS[g]));
    return g === 'memo' ? { ...view, memo: view.values } : view; // 第二批的 { memo, defaults } 形状保留（defaults 是超集）
  };
  // 0.6.6：存在 nweb_instance_setting 的组（nweb 与全局变量各组）的写入与恢复：先把改动合进原值整体试解析（通过才写库），写完立即生效
  //（live.refresh 把新值写进活配置并通知订阅者重建定位 / 聊天的桥等，不用重启）。密钥项加密存、只写不读。
  function writeNwebGroup(c, g, changes, remove) {
    let staged;
    try { staged = live.stage(g, changes, { remove }); } catch (err) {
      if (err instanceof SettingInvalid) return apiError(c, 400, 'bad_setting', err.message);
      throw err;
    }
    store.nwebInstance.putGroup(g, staged.raw, c.get('userId'));
    live.refresh();
    return c.json(groupBody(g));
  }
  const known = (g) => ALL_INSTANCE_GROUPS.includes(g);
  r.get('/instance/schema', (c) => c.json(instanceSchema()));
  r.get('/instance/:group', (c) => {
    const g = c.req.param('group');
    if (!known(g)) return apiError(c, 404, 'not_found', '没有这组设置');
    return c.json(groupBody(g));
  });
  r.put('/instance/:group', async (c) => {
    const g = c.req.param('group');
    if (!known(g)) return apiError(c, 404, 'not_found', '没有这组设置');
    const body = await c.req.json().catch(() => null);
    const { changes, error } = checkGroupChanges(g, body);
    if (error) return apiError(c, 400, error.code, error.message);
    // 打开「禁止密码登录」（第四批）：必须有可用的身份提供方、并且至少一个启用的管理员绑定了其中之一，否则拒绝（免得把人锁在外面）。
    // 离线工具 scripts/reset-password.mjs 仍是最后手段（它只改密码；管理员本来就不受这一项限制）。
    if (g === 'general' && changes.disallowPasswordAuth === true && store.instance.general().disallowPasswordAuth !== true) {
      const usable = sso ? sso.usable() : [];
      if (usable.length === 0) return apiError(c, 409, 'cannot_disallow_password_auth', '还没有可用的单点登录方式，不能关闭密码登录', undefined, { reason: 'no_idp' });
      if (store.idps.adminsBoundTo(usable.map((i) => i.id)) === 0) {
        return apiError(c, 409, 'cannot_disallow_password_auth', '还没有任何管理员绑定单点登录，不能关闭密码登录', undefined, { reason: 'no_sso_admin' });
      }
    }
    if (isNwebGroup(g)) return writeNwebGroup(c, g, changes, []);
    // S3 密钥加密存（第四批）：新写的值加密；库里原有的明文旧值（迁移来的）在这次保存时也转成密文。
    if (g === 'storage') {
      const secretKey = 's3Config.accessKeySecret';
      if (Object.hasOwn(changes, secretKey)) changes[secretKey] = seal(config.secretKey, changes[secretKey], S3_SECRET_AAD);
    }
    const merged = mergeChanges(store.instance.raw(INSTANCE_GROUPS[g]), changes);
    if (g === 'storage' && merged.s3Config) merged.s3Config.accessKeySecret = resealIfPlain(config.secretKey, merged.s3Config.accessKeySecret, S3_SECRET_AAD);
    store.instance.putGroup(INSTANCE_GROUPS[g], merged);
    return c.json(groupBody(g));
  });

  // 恢复：删掉库里这一项的值，回到环境变量给的值（没给就是默认值）。只有存在 nweb_instance_setting 的组有。
  r.delete('/instance/:group/:key', (c) => {
    const g = c.req.param('group');
    if (!known(g)) return apiError(c, 404, 'not_found', '没有这组设置');
    if (!isNwebGroup(g)) return apiError(c, 400, 'not_resettable', '这组设置没有环境变量值，不能恢复');
    const key = c.req.param('key');
    if (!fieldsOf(g).some((f) => f.key === key)) return apiError(c, 404, 'bad_setting', `没有「${key.slice(0, 60)}」这个设置项`);
    return writeNwebGroup(c, g, {}, [key]);
  });

  // 生成一对新的 VAPID 密钥并写入（私钥加密存、不回显；响应只带公钥）。换了密钥对，所有设备的推送订阅失效，要重新打开推送，所以必须带 { confirm: true }。
  r.post('/instance/push/generate-vapid', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || body.confirm !== true) return apiError(c, 400, 'bad_request', '换密钥对会让所有设备的推送订阅失效，请带上 { "confirm": true } 确认');
    const keys = webPush.generateVAPIDKeys();
    // 三个推送键要么都有要么都没有：联系地址（subject）已经设过就沿用，没设过要在这次请求里一起给。
    return writeNwebGroup(c, 'push', { vapidPublic: keys.publicKey, vapidPrivate: keys.privateKey, ...(typeof body.subject === 'string' ? { vapidSubject: body.subject } : {}) }, []);
  });

  r.post('/users/:id/password', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null || !store.users.getById(id)) return userNotFound(c);
    const body = await c.req.json().catch(() => null);
    const problem = checkNewPassword(body?.password);
    if (problem) throw passwordError(problem);
    store.users.setPasswordHash(id, await hashPassword(body.password));
    // 被重置的人要用新密码重新登录；管理员给自己重置时保留当前这台设备。
    const viewer = c.get('viewer');
    sessions.endAllForUser(id, id === viewer.userId ? { except: viewer.sessionHash } : {});
    return c.json({ ok: true });
  });

  return r;
}
