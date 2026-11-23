// Only this adapter reads the selected brand directory. The same normalized
// configuration is used by startup, the preflight command and the web client.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from './config.mjs';
import { BRAND_FIELDS, BRAND_FEATURES, DEPLOY_ENV_KEYS, RUNTIME_ENV_FIELDS, validateEnvironment } from './deployment-config.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; // 版本只来自 package.json（release 命令维护），brand.json 不再带 version
const exampleFile = fileURLToPath(new URL('../../brands/example/brand.json', import.meta.url));

export function validateBrand(raw, {brandDir = null} = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {errors: ['brand.json：顶层必须是 JSON 对象']};
  const errors = [];
  const brand = {};
  for (const field of BRAND_FIELDS) {
    if (field.key === 'features') continue; // Validated below against the feature definitions.
    const value = raw[field.key] ?? field.default;
    if (value === undefined || value === null) {
      if (field.required) errors.push(`brand.${field.key}：请填写${field.descriptionZh}`);
      continue;
    }
    if (typeof value !== 'string' || (field.required && !value.trim()) || /[\u0000-\u001f\u007f]/.test(value)) {
      errors.push(`brand.${field.key}：请填写不含控制字符的字符串`);
      continue;
    }
    brand[field.key] = value.trim();
  }
  brand.shortName ||= brand.name;
  brand.loginText ||= '';
  if (brand.urlScheme && !/^[A-Za-z][A-Za-z0-9+.-]*$/.test(brand.urlScheme)) errors.push('brand.urlScheme：请填写有效的 URI scheme，例如 exampleapp');
  if (!/^#[\da-f]{6}$/i.test(brand.themeColor ?? '')) errors.push('brand.themeColor：请填写 #RRGGBB，例如 #185FA3');
  const themeField = BRAND_FIELDS.find((field) => field.key === 'theme');
  if (themeField?.options && !themeField.options.includes(brand.theme)) {
    errors.push(`brand.theme：请填写 ${themeField.options.join('、')} 之一`);
  }
  if (brand.serverUrl) {
    try {
      const url = new URL(brand.serverUrl);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.origin !== brand.serverUrl.replace(/\/$/, '')) throw new Error();
    } catch { errors.push('brand.serverUrl：请填写完整的 HTTP(S) 来源，例如 https://app.example.org'); }
  }
  for (const field of ['bundleId', 'pushTopic']) {
    if (brand[field] && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(brand[field])) errors.push(`brand.${field}：请使用反向域名格式，例如 org.example.app`);
  }
  brand.features = {};
  if (!raw.features || typeof raw.features !== 'object' || Array.isArray(raw.features)) {
    errors.push('brand.features：请填写由功能名和 true / false 组成的 JSON 对象');
  } else {
    for (const {name, default: fallback} of BRAND_FEATURES) brand.features[name] = raw.features[name] ?? fallback;
    for (const [key, value] of Object.entries(raw.features)) {
      if (!Object.hasOwn(brand.features, key) || typeof value !== 'boolean') errors.push(`brand.features.${key}：请使用配置表列出的功能名和布尔值 true / false`);
    }
  }
  let assets = null;
  if (brand.icon) {
    if (isAbsolute(brand.icon) || brand.icon.includes('\\') || brand.icon.split('/').includes('..') || extname(brand.icon).toLowerCase() !== '.png') {
      errors.push('brand.icon：请填写品牌目录内的相对 PNG 路径，例如 icon.png');
    } else if (brandDir) {
      try {
        const dir = realpathSync(brandDir);
        const iconPath = realpathSync(resolve(dir, brand.icon));
        const inside = relative(dir, iconPath);
        if (inside.startsWith('..' + sep) || inside === '..' || isAbsolute(inside) || !statSync(iconPath).isFile()) throw new Error();
        assets = {dir, iconPath};
      } catch { errors.push('brand.icon：请放入可读的 PNG 文件，并确保它位于品牌目录内'); }
    }
  }
  return errors.length ? {errors} : {brand, assets};
}

export function readBrand(env = process.env) {
  const path = env.NWEB_BRAND || exampleFile;
  const file = basename(path) === 'brand.json' ? path : join(path, 'brand.json');
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new ConfigError('brand.json：请在 NWEB_BRAND 指定的目录内放入有效的 UTF-8 JSON 文件'); }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const field of RUNTIME_ENV_FIELDS) {
      if (field.brandField && env[field.key]?.trim()) raw[field.brandField] = env[field.key].trim();
    }
  }
  const result = validateBrand(raw, {brandDir: dirname(file)});
  if (result.errors) throw new ConfigError(result.errors.join('\n'));
  return result;
}

export function loadBrandedConfig(env = process.env) {
  const compose = Boolean(env.COMPOSE_PROJECT_NAME);
  const checked = validateEnvironment(env, {includeCompose: compose});
  const errors = checked.errors.map(issue => issue.message);
  if (compose) {
    for (const key of Object.keys(env)) {
      if (key.startsWith('NWEB_') && !DEPLOY_ENV_KEYS.includes(key)) errors.push(`${key}：未知配置项，请核对 deploy/.env.example 中的键名`);
    }
  }
  let info;
  try { info = readBrand(env); } catch (err) { errors.push(err.message); }
  if (errors.length) throw new ConfigError(errors.join('\n'));
  const {brand, assets} = info;
  // Empty optional env_file entries mean "unset". In particular project
  // modules and APNs signing must not become active just by copying the example.
  const settings = Object.fromEntries(Object.entries(env).filter(([, value]) => String(value ?? '').trim()));
  Object.assign(settings, checked.values);
  settings.NWEB_PUBLIC_ORIGIN ||= brand.serverUrl;
  settings.NWEB_PHONE_SYNC ||= brand.features.phoneSync ? 'on' : 'off';
  settings.NWEB_PHOTO_EDIT ||= brand.features.photoEdit ? 'on' : 'off';
  if (settings.NWEB_APNS_KEY_ID || settings.NWEB_APNS_TEAM_ID) settings.NWEB_APNS_TOPICS ||= brand.pushTopic;
  const config = loadConfig(settings, {brandFeatures: brand.features});
  return Object.freeze({
    ...config,
    brand: Object.freeze({name: brand.name, shortName: brand.shortName, themeColor: brand.themeColor, loginText: brand.loginText, bundleId: brand.bundleId}),
    brandTheme: brand.theme,
    brandName: brand.name, brandVersion: VERSION, brandBuildNumber: brand.buildNumber,
    brandBundleId: brand.bundleId, brandServerUrl: brand.serverUrl, brandPushTopic: brand.pushTopic, brandAssets: assets,
  });
}
