// 成员的 Immich 绑定（13-Immich接入-架构与接口约定.md §1.2–1.4），和 Emby 绑定同一个模样：
//   成员填一次 Immich 邮箱密码 → 后端登录 → 替他建一把名叫「NWEB」的 API Key → Key 用 NWEB_SECRET_KEY 加密存库
//   （AES-256-GCM，aad = 'immich:<user_id>'，同 Emby 绑定的 crypto.mjs；密文拷到别人名下解不开）→ 登出临时会话 → 密码、临时令牌丢弃。
//   只开了第三方登录的服务器：成员自己在 Immich 里建一把 Key 贴进来，后端查它的权限，缺了必需的就拒绝并列出缺哪些。
// 绑定按 NWeb 的 user.id 存，和设备无关：换设备登录不用重绑。
// Key、密码、临时令牌不进任何返回值、日志、错误信息；本文件里它们只在局部变量里经过。

import { encrypt, decrypt } from '../crypto.mjs';
import { MediaError } from './service.mjs';
import { SourceError } from './source.mjs';
import {
  KEY_NAME, KEY_PERMISSIONS_REQUIRED, KEY_PERMISSIONS_OPTIONAL, KEY_PERMISSIONS_LATER, PROFILE_IMAGE_PERMISSION, PHOTO_EDIT_PERMISSIONS, missingPermissions, versionGate, IMMICH_MIN_VERSION_TEXT,
} from './immich.mjs';

const aad = (userId) => `immich:${userId}`;
export const BINDING_ERR = {
  notConfigured: () => new MediaError(503, 'media_not_configured', '管理员还没有设置 Immich'),
  notBound: () => new MediaError(403, 'immich_not_bound', '请先在设置里绑定你的 Immich 账号'),
  invalid: () => new MediaError(403, 'immich_not_bound', 'Immich 的密钥已失效，请在设置里重新绑定 Immich 账号'),
  badCredentials: () => new MediaError(400, 'immich_bad_credentials', 'Immich 邮箱或密码不对'),
  badKey: () => new MediaError(400, 'immich_bad_credentials', '这把 API 密钥无效，或已被删除'),
  insufficient: (missing) => new MediaError(400, 'immich_key_insufficient', `这把 API 密钥的权限不够，还缺：${missing.join('、')}`, undefined, { missing }),
  accountChanged: () => new MediaError(409, 'account_changed', '重新连接必须使用原来的 Immich 账号和服务器'),
  passwordDisabled: () => new MediaError(400, 'immich_password_login_disabled', '这台 Immich 关闭了密码登录，请在 Immich 里建一把 API 密钥贴进来'),
  unreachable: () => new MediaError(502, 'immich_unreachable', '连不上 Immich，请稍后再试'),
  tooOld: (v) => new MediaError(400, 'immich_too_old', `这台 Immich 的版本是 ${v}，NWeb 需要 ${IMMICH_MIN_VERSION_TEXT} 或更新，请先升级 Immich`),
  rotateUnavailable: () => new MediaError(409, 'feature_unavailable', '这把密钥不能在这里更新，请解绑后重新绑定'),
  error: () => new MediaError(502, 'immich_error', 'Immich 出错了，请稍后再试'),
};

/**
 * @param {object} o
 * @param {object} o.store         用 immichBindings
 * @param {object} o.config        用 secretKey
 * @param {Function} o.getConfig   () → 当前的 Immich 连接配置（media.immich）| null
 * @param {Function} o.sourceFor   (url) → 适配器
 * @param {Function} [o.onChange]  (userId) 绑定变了（清这个人的缓存）
 * @param {Function} [o.onProbe]   (info) 绑定前探测到的服务器现状（版本、功能、密码登录开没开），让调用方更新存着的那份
 */
export function createImmichBinding({ store, config, getConfig, sourceFor, onChange = () => {}, onProbe = () => {} }) {
  const rows = store.immichBindings;

  // 有效的绑定行：服务器和当前配置一致。
  function row(userId) {
    const cfg = getConfig();
    const r = rows.get(userId);
    return cfg && r && r.serverId === cfg.serverId ? r : null;
  }

  // 给适配器的凭据。→ { apiKey, userId, keyId } | null（没绑定、已失效、密文解不开）
  function cred(userId) {
    const r = row(userId);
    if (!r || r.status !== 'ok') return null;
    try {
      return { apiKey: decrypt(config.secretKey, r.keyEnc, aad(userId)), userId: r.immichUserId, keyId: r.keyId };
    } catch {
      return null;
    }
  }

  function summary(userId) {
    const cfg = getConfig();
    const r = row(userId);
    return {
      configured: !!cfg, bound: !!r, status: r ? r.status : null, userName: r?.immichUserName ?? null, email: r?.immichEmail ?? null,
      source: r?.source ?? null, passwordLogin: cfg ? cfg.passwordLogin !== false : true,
      boundAt: r ? new Date(r.createdAt * 1000).toISOString() : null, immichUserId: r?.immichUserId ?? null,
    };
  }

  // 绑定状态（给 GET /api/immich/binding）。live：顺便问一次配额（问不到就 null，不算错；Key 失效会把绑定标成 invalid）。
  async function status(userId, { live = false } = {}) {
    let quota = null;
    if (live) {
      const c = cred(userId);
      const cfg = getConfig();
      if (c && cfg) {
        try { quota = (await sourceFor(cfg.url).me(c)).quota; } catch (err) { if (err instanceof SourceError && err.kind === 'unauthorized') markInvalid(userId); }
      }
    }
    const { immichUserId, ...rest } = summary(userId);
    return { ...rest, quota };
  }

  function markInvalid(userId) {
    if (rows.setStatus(userId, 'invalid')) onChange(userId);
  }

  const mapError = (err) => {
    if (!(err instanceof SourceError)) return err;
    if (err.kind === 'unavailable' || err.kind === 'url_rejected' || err.kind === 'busy') return BINDING_ERR.unreachable();
    return BINDING_ERR.error();
  };

  // 绑定前先看一眼服务器：版本够不够、密码登录开没开。
  async function precheck(src) {
    let info;
    try { info = await src.probe(); } catch (err) { throw mapError(err); }
    if (versionGate(info) < 0) throw BINDING_ERR.tooOld(info.version);
    onProbe(info);
    return info;
  }

  // 旧绑定里 NWeb 自己建的那把 Key：换了新的之后尽力吊销（成员自己贴进来的不碰）。
  async function revokeOld(src, old) {
    if (!old || old.source !== 'login' || !old.keyId) return;
    try { await src.deleteKey({ apiKey: old.apiKey }, old.keyId); } catch {}
  }
  // A login reconnect can create a key before the binding write is accepted.
  // If that key is not suitable, or the original row changed while we waited,
  // collect it without touching the binding that won the race.
  async function discardCreated(src, key) {
    if (!key?.secret || !key.id) return;
    try { await src.deleteKey({ apiKey: key.secret }, key.id); } catch {}
  }
  function oldKey(userId) {
    const r = rows.get(userId);
    const c = cred(userId);
    return r && c ? { source: r.source, keyId: r.keyId, apiKey: c.apiKey } : null;
  }
  // Editor recovery is deliberately narrower than an ordinary rebind. The
  // existing row is the anchor for the photo-edit identity tables, so a
  // reconnect may only replace its key on the same configured server and for
  // the same Immich account. It never clears the row first.
  function reconnectRow(userId, cfg) {
    const previous = rows.get(userId);
    if (!previous) throw BINDING_ERR.notBound();
    if (previous.serverId !== cfg.serverId) throw BINDING_ERR.accountChanged();
    return previous;
  }
  function bindingStillMatches(userId, expected, serverId, serverUrl) {
    const cfg = getConfig();
    const current = rows.get(userId);
    return !!cfg && cfg.serverId === serverId && cfg.url === serverUrl && !!current && current.userId === expected.userId &&
      current.serverId === expected.serverId && current.immichUserId === expected.immichUserId &&
      current.keyId === expected.keyId && current.keyEnc === expected.keyEnc &&
      current.status === expected.status && current.updatedAt === expected.updatedAt;
  }

  // 入口一：邮箱 + 密码。密码只透传给 Immich 的登录接口这一次。
  async function bindWithPassword(userId, email, password, { reconnect = false } = {}) {
    const cfg = getConfig();
    if (!cfg) throw BINDING_ERR.notConfigured();
    const previous = reconnect ? reconnectRow(userId, cfg) : null;
    const src = sourceFor(cfg.url);
    const info = await precheck(src);
    if (!info.passwordLogin) throw BINDING_ERR.passwordDisabled();
    let session;
    let key;
    try {
      session = await src.login(email, password);
      if (previous && session.userId !== previous.immichUserId) throw BINDING_ERR.accountChanged();
      const wanted = [...KEY_PERMISSIONS_REQUIRED, ...KEY_PERMISSIONS_OPTIONAL];
      try {
        key = await src.createApiKey({ accessToken: session.accessToken }, { name: KEY_NAME, permissions: [...wanted, ...KEY_PERMISSIONS_LATER] });
      } catch (err) {
        // A server can reject one unrelated future permission while already
        // supporting profile-image updates. Keep that permission on the
        // compatibility retry; only fall all the way back to the original
        // basic set when the server rejects this reduced request too.
        if (!(err instanceof SourceError) || err.kind !== 'bad_request') throw err;
        try {
          key = await src.createApiKey({ accessToken: session.accessToken }, { name: KEY_NAME, permissions: [...wanted, PROFILE_IMAGE_PERMISSION] });
        } catch (reducedErr) {
          if (!(reducedErr instanceof SourceError) || reducedErr.kind !== 'bad_request') throw reducedErr;
          key = await src.createApiKey({ accessToken: session.accessToken }, { name: KEY_NAME, permissions: wanted, allowBasicFallback: true });
        }
      }
      if (reconnect) {
        const missing = missingPermissions(key.permissions, PHOTO_EDIT_PERMISSIONS);
        if (missing.length) {
          await discardCreated(src, key);
          throw BINDING_ERR.insufficient(missing);
        }
      }
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'bad_credentials') throw BINDING_ERR.badCredentials();
      throw mapError(err);
    } finally {
      // 不在 Immich 的「已登录设备」里留尾巴；登出失败不影响绑定。
      if (session?.accessToken) try { await src.logout(session.accessToken); } catch {}
    }
    // Logout is itself awaited. Recheck after it so a concurrent unbind or
    // rebind cannot be overwritten by this reconnect's stale key.
    if (reconnect && !bindingStillMatches(userId, previous, cfg.serverId, cfg.url)) {
      await discardCreated(src, key);
      throw BINDING_ERR.accountChanged();
    }
    const old = oldKey(userId);
    rows.put(userId, {
      serverId: previous?.serverId ?? cfg.serverId, immichUserId: session.userId, immichUserName: session.name, immichEmail: session.email || email,
      keyId: key.id, keyEnc: encrypt(config.secretKey, key.secret, aad(userId)), keyPerms: key.permissions ?? [], source: 'login',
    });
    onChange(userId);
    await revokeOld(src, old);
    return summary(userId);
  }

  // 入口二：成员自己建的 Key。
  async function bindWithKey(userId, apiKey, { reconnect = false } = {}) {
    const cfg = getConfig();
    if (!cfg) throw BINDING_ERR.notConfigured();
    const previous = reconnect ? reconnectRow(userId, cfg) : null;
    const src = sourceFor(cfg.url);
    await precheck(src);
    const c = { apiKey };
    let info, me;
    try {
      info = await src.keyInfo(c);
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'unauthorized') throw BINDING_ERR.badKey();
      // 连「看自己」的权限都没有。
      if (err instanceof SourceError && err.kind === 'forbidden') throw BINDING_ERR.insufficient(missingPermissions([]));
      throw mapError(err);
    }
    const missing = missingPermissions(info.permissions);
    if (missing.length) throw BINDING_ERR.insufficient(missing);
    try { me = await src.me(c); } catch (err) { throw mapError(err); }
    if (previous && me.id !== previous.immichUserId) throw BINDING_ERR.accountChanged();
    if (reconnect) {
      if (!bindingStillMatches(userId, previous, cfg.serverId, cfg.url)) throw BINDING_ERR.accountChanged();
      const editorMissing = missingPermissions(info.permissions, PHOTO_EDIT_PERMISSIONS);
      if (editorMissing.length) throw BINDING_ERR.insufficient(editorMissing);
    }
    const old = oldKey(userId);
    rows.put(userId, {
      serverId: previous?.serverId ?? cfg.serverId, immichUserId: me.id, immichUserName: me.name, immichEmail: me.email,
      keyId: info.id, keyEnc: encrypt(config.secretKey, apiKey, aad(userId)), keyPerms: info.permissions, source: 'pasted',
    });
    onChange(userId);
    if (old && old.keyId !== info.id) await revokeOld(src, old);
    return summary(userId);
  }

  // 更新密钥：让 Immich 换一把新的，旧的立刻作废。做不了（没有轮换权限、接口不在）→ 409，请成员重新绑定。
  async function rotate(userId) {
    const cfg = getConfig();
    if (!cfg) throw BINDING_ERR.notConfigured();
    const r = row(userId);
    const c = cred(userId);
    if (!r || !c) throw r ? BINDING_ERR.invalid() : BINDING_ERR.notBound();
    let next;
    try {
      next = await sourceFor(cfg.url).rotateKey(c, r.keyId);
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'unauthorized') { markInvalid(userId); throw BINDING_ERR.invalid(); }
      if (err instanceof SourceError && ['forbidden', 'not_found', 'bad_request', 'upstream'].includes(err.kind)) throw BINDING_ERR.rotateUnavailable();
      throw mapError(err);
    }
    rows.put(userId, {
      serverId: r.serverId, immichUserId: r.immichUserId, immichUserName: r.immichUserName, immichEmail: r.immichEmail,
      keyId: next.id, keyEnc: encrypt(config.secretKey, next.secret, aad(userId)), keyPerms: next.permissions ?? r.keyPerms, source: r.source,
    });
    onChange(userId);
    return summary(userId);
  }

  // 解绑：NWeb 建的 Key 去 Immich 吊销（尽力而为，连不上也照样清本地）；删绑定行。已读记录和套图不删。
  async function unbind(userId) {
    const cfg = getConfig();
    const old = oldKey(userId);
    if (cfg && old) await revokeOld(sourceFor(cfg.url), old);
    if (rows.remove(userId)) onChange(userId);
    return summary(userId);
  }

  // 管理员强制解绑（成员离开）：同上。
  const forceUnbind = unbind;

  // 管理员断开 Immich / 换了服务器：全部清掉（不逐个去吊销，服务器可能已经不在了）。
  function removeAll() {
    const n = rows.removeAll();
    onChange(null);
    return n;
  }

  // 管理员看的成员绑定情况：只有是否绑定和绑的是哪个名字（没有邮箱、没有 Key）。users：[{ id, name }]
  function members(users) {
    const cfg = getConfig();
    const byUser = new Map(rows.all().filter((r) => cfg && r.serverId === cfg.serverId).map((r) => [r.userId, r]));
    return users.map((u) => {
      const r = byUser.get(u.id);
      return { userId: u.id, name: u.name, bound: !!r, status: r ? r.status : null, immichUserName: r?.immichUserName ?? null, boundAt: r ? new Date(r.createdAt * 1000).toISOString() : null };
    });
  }

  return { row, cred, summary, status, markInvalid, bindWithPassword, bindWithKey, rotate, unbind, forceUnbind, removeAll, members };
}
