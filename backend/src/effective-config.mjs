// 0.6.6「有效配置」读取层：项目级全局变量 = 库里的值（实例设置，管理员界面改）> 环境变量 > 默认值。
//
// - createApp 把 loadConfig 的结果（环境变量那一层，已解析）交给这里，得到一份「活的」config 对象：所有模块拿着同一个对象，
//   管理员改了设置后 refresh() 把新值写回这个对象的对应属性（services / slugs / chat / geo / push / …），读的地方每次从对象上取，所以不用重启。
//   需要重建的对象（定位服务、聊天的桥、静态页面头）通过 onChange 订阅，在设置变更时重建。
// - 解析规则只有一份：把「有效值」序列化成环境变量的形状，再交给 config.mjs 的 parseDynamicSections（同一套校验）。
//   没有任何覆盖的那一块直接沿用环境变量那一层的解析结果，不重新解析。
// - 密钥项（令牌、API Key、VAPID 私钥）加密存库（secret-box，NWEB_SECRET_KEY；aad = instance:<组>:<键>），只写不读：
//   界面只给「已设置 / 未设置」和来源，任何接口都不回显。库里的密文解不开（NWEB_SECRET_KEY 换过）时按「没设」处理并标出 unusable。
// - 每一项的来源：settings（库里有值）/ env（环境变量给了、且和默认值不同）/ default。恢复 = 删掉库里的值（DELETE）。

import { LANGS, SERVICES, parseDynamicSections, ConfigError, deriveSlug, DEFAULT_PUSH_HOSTS } from './config.mjs';
import { DEFAULT_SLUGS } from './app-url.mjs';
import { DEFAULT_CHAT_CONFIG } from './chat/config.mjs';
import { parseGeoConfig, DEFAULT_URLS } from './geo/config.mjs';
import { INSTANCE_FIELDS, fieldsOf, isNwebGroup } from './instance-schema.mjs';
import { GLOBAL_GROUPS } from './global-fields.mjs';
import { seal, open, SecretUnavailable } from './secret-box.mjs';

// 设置组 → 它影响的 config 属性（解析块的名字见 config.mjs parseDynamicSections 的 only）。
const SECTION_OF_GROUP = { services: 'services', nav: 'nav', assistant: 'assistant', stt: 'assistant', geo: 'geo', push: 'push', security: 'security', photoai: 'photoai', defaults: 'defaults' };

export class SettingInvalid extends Error {}

const getPath = (obj, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
function setPath(obj, key, value) {
  const parts = key.split('.');
  let o = obj;
  for (const p of parts.slice(0, -1)) { o[p] = o[p] && typeof o[p] === 'object' && !Array.isArray(o[p]) ? { ...o[p] } : {}; o = o[p]; }
  o[parts.at(-1)] = value;
}
function delPath(obj, key) {
  const parts = key.split('.');
  const chain = [obj];
  for (const p of parts.slice(0, -1)) { if (!chain.at(-1)?.[p] || typeof chain.at(-1)[p] !== 'object') return; chain.push(chain.at(-1)[p]); }
  delete chain.at(-1)[parts.at(-1)];
  for (let i = chain.length - 1; i > 0; i--) if (Object.keys(chain[i]).length === 0) delete chain[i - 1][parts[i - 1]];
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const aadOf = (f) => `instance:${f.group}:${f.key}`;

// 环境变量那一层的值（从 loadConfig 已解析的结果倒推）。undefined = 环境变量没有给 / 就是默认值。
function baseValue(f, b) {
  const k = f.key;
  let m;
  if ((m = /^(\w+)\.name\.(en|zh|ja)$/.exec(k))) return b.services?.[m[1]]?.[m[2]] ?? '';
  if ((m = /^(\w+)\.slug$/.exec(k))) {
    const slug = b.slugs?.[m[1]];
    return !slug || slug === deriveSlug(b.services?.[m[1]]?.en, DEFAULT_SLUGS[m[1]]) ? '' : slug;
  }
  const c = b.chat ?? DEFAULT_CHAT_CONFIG;
  const g = b.geo ?? parseGeoConfig({});
  const p = b.push ?? {};
  switch (k) {
    case 'assistantBridge': return c.assistant.bridge;
    case 'assistantAgent': return b.assistantAgent ?? '';
    case 'assistantUrl': return c.assistant.url ?? '';
    case 'assistantToken': return c.assistant.token ?? '';
    case 'agentToken': return (c.agentTokens ?? []).join(',');
    case 'assistantMaxConversations': return c.assistant.maxConversations;
    case 'assistantTimeoutSec': return Math.round(c.assistant.timeoutMs / 1000);
    case 'notifyToken': return c.notifyToken ?? '';
    case 'chatLiveTimeoutSec': return Math.round((c.liveLocation?.timeoutMs ?? 300_000) / 1000);
    case 'sttUrl': return c.stt.url ?? '';
    case 'sttToken': return c.stt.token ?? '';
    case 'sttModel': return c.stt.model;
    case 'sttTimeoutMs': return c.stt.timeoutMs;
    case 'sttMaxSeconds': return c.stt.maxSeconds;
    case 'ttsBridge': return c.tts.bridge;
    case 'ttsUrl': return c.tts.url ?? '';
    case 'ttsToken': return c.tts.token ?? '';
    case 'geoProvider': return g.provider;
    case 'geoFallback': return g.provider === 'geoapify' ? g.fallback : undefined; // 解析时主提供方不是 geoapify 一律当 off，不是环境变量写的
    case 'geoapifyKey': return g.geoapifyKey ?? '';
    case 'geoDailyCreditCap': return g.dailyCreditCap;
    case 'geoContact': return g.contact ?? '';
    case 'geoOverpassUrl': return g.urls.overpass === DEFAULT_URLS.overpass ? '' : g.urls.overpass;
    case 'geoPhotonUrl': return g.urls.photon === DEFAULT_URLS.photon ? '' : g.urls.photon;
    case 'geoGeoapifyApiUrl': return g.urls.geoapifyApi === DEFAULT_URLS.geoapifyApi ? '' : g.urls.geoapifyApi;
    case 'geoGeoapifyTileUrl': return g.urls.geoapifyTiles === DEFAULT_URLS.geoapifyTiles ? '' : g.urls.geoapifyTiles;
    case 'geoCache': return g.cache;
    case 'vapidPublic': return p.publicKey ?? '';
    case 'vapidPrivate': return p.privateKey ?? '';
    case 'vapidSubject': return p.subject ?? '';
    case 'pushAllowHosts': return (p.allowHosts ?? []).filter((h) => !DEFAULT_PUSH_HOSTS.includes(h));
    case 'outboundHttp': return b.outboundHttp === true;
    case 'patAdminScope': return b.patAdminScope === true;
    case 'corsOrigins': return [...(b.corsOrigins ?? [])];
    case 'nviewFrameSrc': return b.nviewFrameSrc ? [...b.nviewFrameSrc] : undefined;
    case 'imgProxy': return b.imgProxy?.enabled !== false;
    case 'macAnalyzeEnabled': return b.photoai?.macAnalyzeEnabled === true;
    case 'macAnalyzeUrl': return b.photoai?.macAnalyzeUrl ?? '';
    case 'macAnalyzeConcurrency': return b.photoai?.macAnalyzeConcurrency ?? 1;
    case 'macAnalyzeHourlyLimit': return b.photoai?.macAnalyzeHourlyLimit ?? 60;
    case 'defaultLang': return b.defaultLang;
    case 'postVisibility': return b.postVisibility;
    case 'readState': return b.media?.readState;
    case 'theme': return b.brandTheme;
    case 'playGroups': return b.playGroups;
    case 'order': return b.nav?.order;
    default: return undefined; // 没有环境变量的项（助手头像与简介…）；appearance.theme 由品牌初始值单独提供
  }
}

const onOff = (v) => (v ? 'on' : 'off');
function namesEnv(flat, prefix) {
  return LANGS.filter((l) => flat[`${prefix}.${l}`]).map((l) => `${l}:${flat[`${prefix}.${l}`]}`).join('|');
}

// 有效值 → 环境变量形状（交给 parseDynamicSections）。
function flatToEnv(flat, embyUrlDefault) {
  const env = {};
  for (const svc of SERVICES) {
    env[`NWEB_SVC_${svc.toUpperCase()}`] = namesEnv(flat, `${svc}.name`);
    env[`NWEB_SVC_${svc.toUpperCase()}_SLUG`] = flat[`${svc}.slug`];
  }
  env.NWEB_ASSISTANT_NAME = namesEnv(flat, 'assistantName');
  for (const f of INSTANCE_FIELDS) {
    if (!f.env || !GLOBAL_GROUPS.includes(f.group) || env[f.env] !== undefined) continue;
    const v = flat[f.key];
    env[f.env] = f.type === 'bool' ? onOff(v) : f.type === 'stringList' ? v.join(',') : String(v ?? '');
  }
  if (embyUrlDefault) env.NWEB_EMBY_URL = embyUrlDefault;
  return env;
}

// 解析失败的报错里把环境变量名换成设置项名（界面上的人看不懂 NWEB_*）。
const ENV_TO_KEY = (() => {
  const m = new Map();
  for (const f of INSTANCE_FIELDS) if (f.env && !m.has(f.env)) m.set(f.env, f.key);
  return m;
})();
function translate(msg) {
  return String(msg).replace(/环境变量\s*/g, '').replace(/NWEB_[A-Z0-9_]+/g, (e) => (ENV_TO_KEY.has(e) ? `「${ENV_TO_KEY.get(e)}」` : e));
}

// 同一个（没冻结的）config 对象被重复装配时（单测里的 reopen），环境变量那一层沿用第一次拍的快照，不被 refresh 写回的值污染。
const BASES = new WeakMap();

export function createLiveConfig({ config, store, log = () => {} }) {
  const live = Object.isFrozen(config) ? { ...config } : config;
  // 环境变量那一层（拍快照；config 里这些属性之后会被 refresh 覆盖）
  const base = BASES.get(config) ?? {
    postVisibility: config.postVisibility, defaultLang: config.defaultLang, services: config.services, slugs: config.slugs, nav: config.nav, assistantAgent: config.assistantAgent,
    chat: config.chat, push: config.push, media: config.media, geo: config.geo, imgProxy: config.imgProxy, outboundHttp: config.outboundHttp,
    patAdminScope: config.patAdminScope, corsOrigins: config.corsOrigins, nviewFrameSrc: config.nviewFrameSrc, brandTheme: config.brandTheme,
    photoai: config.photoai, playGroups: config.features?.playGroups === true,
  };
  BASES.set(config, base);
  const listeners = [];
  const unusable = new Set(); // 解不开的密钥项（组:键）

  const readRaw = () => Object.fromEntries(['nweb', ...GLOBAL_GROUPS].map((g) => [g, store.nwebInstance.raw(g)]));

  // 一项的 { value, source }。secretOpen：密钥项解密。
  function resolve(f, raw) {
    const stored = getPath(raw[f.group], f.key);
    if (stored !== undefined) {
      if (f.secret) {
        try { return { value: open(live.secretKey, stored, aadOf(f)), source: 'settings' }; } catch (err) {
          if (!(err instanceof SecretUnavailable)) throw err;
          unusable.add(`${f.group}:${f.key}`);
          return { value: '', source: 'settings', unusable: true };
        }
      }
      return { value: stored, source: 'settings' };
    }
    const bv = baseValue(f, base);
    const dflt = Array.isArray(f.default) ? [...f.default] : f.default;
    if (bv !== undefined && !same(bv, dflt)) return { value: bv, source: f.key === 'theme' ? 'default' : 'env' };
    return { value: dflt, source: 'default' };
  }

  // 全部有效值（扁平键）+ 来源。
  function flatten(raw) {
    unusable.clear();
    const flat = {}; const sources = {};
    for (const f of INSTANCE_FIELDS) {
      if (!isNwebGroup(f.group)) continue;
      const r = resolve(f, raw);
      flat[f.key] = r.value; sources[`${f.group}:${f.key}`] = { source: r.source, ...(r.unusable ? { unusable: true } : {}) };
    }
    return { flat, sources };
  }

  // raw → 要写回 config 的属性。只重解析有覆盖的那几块，其余沿用环境变量那一层。
  function build(raw) {
    const { flat } = flatten(raw);
    const overridden = new Set();
    for (const g of GLOBAL_GROUPS) if (SECTION_OF_GROUP[g] && Object.keys(raw[g]).length > 0) overridden.add(SECTION_OF_GROUP[g]);
    let parsed = {};
    if (overridden.size) {
      try {
        parsed = parseDynamicSections(flatToEnv(flat, base.media?.embyUrlDefault ?? null), [...overridden]);
      } catch (err) {
        if (err instanceof ConfigError) throw new SettingInvalid(translate(err.message));
        throw err;
      }
    }
    // 苹果地图只由环境变量配置（设置里没有这几项）：设置覆盖了定位后重新解析出的 geo 里没有它，从环境变量那一层带回来。
    if (parsed.geo) parsed.geo = Object.freeze({ ...parsed.geo, apple: base.geo?.apple ?? null });
    const pickBase = (...keys) => Object.fromEntries(keys.filter((k) => !(k in parsed) && base[k] !== undefined).map((k) => [k, base[k]]));
    const sections = {
      ...pickBase('postVisibility', 'defaultLang', 'media', 'services', 'slugs', 'nav', 'assistantAgent', 'chat', 'geo', 'push', 'photoai', 'imgProxy', 'outboundHttp', 'patAdminScope', 'corsOrigins', 'nviewFrameSrc'),
      ...parsed,
    };
    // 助手的头像与简介、主题：主题没有环境变量时使用品牌初始值，再由库里的设置覆盖
    const assistantProfile = Object.freeze({ avatarUrl: flat.assistantAvatarUrl || '', intro: Object.freeze(Object.fromEntries(LANGS.map((l) => [l, flat[`assistantIntro.${l}`] || '']))) });
    const theme = Object.freeze({ name: flat.theme, glass: flat.glass });
    const workspace = Object.freeze({ name: Object.freeze(Object.fromEntries(LANGS.map((l) => [l, flat[`name.${l}`]]))) });
    const nav = Object.freeze({ order: Object.freeze([...flat.order]) });
    const video = Object.freeze({ clipMode: flat.clipMode, clipCodec: flat.clipCodec }); // 0.6.11
    const reco = Object.freeze({ enabled: flat.recoEnabled, retentionDays: flat.recoRetentionDays, timeZone: flat.recoTimeZone, soraAccess: flat.recoSoraAccess,
      soraWritingEnabled: flat.soraWritingEnabled, soraWritingDailyLimit: flat.soraWritingDailyLimit }); // R1 + Sora 写作
    return { ...sections, assistantProfile, theme, workspace, nav, video, reco, soraAutoDrafts: flat.soraAutoDrafts };
  }

  function refresh() {
    let next;
    try { next = build(readRaw()); } catch (err) {
      if (!(err instanceof SettingInvalid)) throw err;
      log(JSON.stringify({ time: new Date().toISOString(), event: 'settings_invalid', message: err.message }));
      return false; // 库里的组合不合法（手工改过库）：沿用上一份有效配置，不让进程起不来
    }
    Object.assign(live, next);
    for (const fn of listeners) fn(live);
    return true;
  }

  // 管理员写之前先验：把 changes 合进 group 的原值，整体试解析。通过返回 { raw }（要写库的 JSON），不通过抛 SettingInvalid。
  function stage(group, changes, { remove = [] } = {}) {
    const next = JSON.parse(JSON.stringify(store.nwebInstance.raw(group)));
    for (const [k, v] of Object.entries(changes)) {
      const f = fieldsOf(group).find((x) => x.key === k);
      setPath(next, k, f?.secret ? seal(live.secretKey, v, aadOf(f)) : (Array.isArray(v) ? [...v] : v));
    }
    for (const k of remove) delPath(next, k);
    if (group !== 'nweb') {
      const raw = readRaw();
      raw[group] = next;
      build(raw); // 抛 SettingInvalid 即不通过
    }
    return { raw: next };
  }

  // 一组的读出形状：values（密钥项不含）、secrets（{ set, source }）、defaults、sources（每项来自 settings / env / default）。
  function view(group) {
    const raw = readRaw();
    const values = {}; const secrets = {}; const defaults = {}; const sources = {};
    for (const f of fieldsOf(group)) {
      const r = resolve(f, raw);
      sources[f.key] = r.source;
      if (f.secret) { secrets[f.key] = { set: Boolean(r.value), source: r.source, ...(r.unusable ? { unusable: true } : {}) }; continue; }
      values[f.key] = r.value;
      defaults[f.key] = f.key === 'theme' && base.brandTheme ? base.brandTheme : Array.isArray(f.default) ? [...f.default] : f.default;
    }
    return { group, values, secrets, defaults, sources };
  }

  const onChange = (fn) => { listeners.push(fn); };
  refresh();
  return { config: live, refresh, stage, view, onChange };
}
