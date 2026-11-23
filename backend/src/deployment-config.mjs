// Use the same schema for production startup, Web/iOS builds and generated deployment guides.
import schema from './deployment-schema.json' with {type: 'json'};

export const {compose: COMPOSE_KEYS, brand: BRAND_FIELDS, features: BRAND_FEATURES, runtime: RUNTIME_ENV_FIELDS} = schema;
export const THEMES = Object.freeze(BRAND_FIELDS.find((field) => field.key === 'theme')?.options ?? ['default']);
export const FEATURE_DEFAULTS = Object.freeze(Object.fromEntries(BRAND_FEATURES.map(field => [field.name, field.default])));
export const FEATURE_ENV_KEYS = Object.freeze(Object.fromEntries(BRAND_FEATURES.map(field => [field.name, field.env])));
export const DEPLOY_ENV_KEYS = ['NWEB_BRAND', ...COMPOSE_KEYS.map(f => f.key), ...RUNTIME_ENV_FIELDS.map(f => f.key), ...BRAND_FEATURES.map(f => f.env)];

const namePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function issue(key, message) {
  return { key, message: `${key}: ${message}` };
}

function valueOrDefault(env, field) {
  const raw = text(env[field.key]);
  if (raw) return raw;
  if (field.default !== null && field.default !== undefined) return String(field.default);
  return '';
}

function checkValue(value, field) {
  const raw = text(value);
  if (!raw) return field.required ? '不能为空' : null;
  switch (field.type) {
    case 'boolean':
      return raw === 'on' || raw === 'off' ? null : '只能是 on 或 off';
    case 'integer': {
      const number = Number(raw);
      return /^\d+$/.test(raw) && Number.isInteger(number) && number >= field.min && number <= field.max
        ? null : `必须是 ${field.min}–${field.max} 之间的整数`;
    }
    case 'enum':
      return field.options?.includes(raw) ? null : `只能是 ${field.options.join('、')}`;
    case 'url': {
      try {
        const url = new URL(raw);
        if (field.httpsOnly) return url.protocol === 'https:' ? null : '必须是 https:// 地址';
        return ['http:', 'https:'].includes(url.protocol) ? null : '必须是 http:// 或 https:// 地址';
      } catch {
        return field.httpsOnly ? '必须是 https:// 地址' : '必须是 http:// 或 https:// 地址';
      }
    }
    case 'color':
      return /^#[0-9A-Fa-f]{6}$/.test(raw) ? null : '必须是 #RRGGBB 颜色';
    case 'name':
      return namePattern.test(raw) ? null : '含有不支持的字符';
    case 'image':
      return /\s/.test(raw) ? '不能包含空白字符' : null;
    case 'host':
      return /\s|[/]/.test(raw) ? '不能包含空白或路径' : null;
    case 'relative-png':
      return raw.toLowerCase().endsWith('.png') && !raw.startsWith('/') && !raw.split(/[\\/]/).includes('..')
        ? null : '必须是品牌目录内的相对 PNG 路径';
    case 'path':
    case 'secret':
    case 'string':
    case undefined:
      return null;
    default:
      return `schema 类型 ${field.type} 未实现通用校验`;
  }
}

/**
 * Validate structured environment metadata without reading a brand file.
 * `errors` is always collected rather than failing on the first field. Empty
 * optional values are treated as omitted, matching Compose and config.mjs.
 */
export function validateEnvironment(env = process.env, { includeCompose = false } = {}) {
  const switches = BRAND_FEATURES.map(field => ({key: field.env, type: 'boolean'}));
  const fields = [...(includeCompose ? COMPOSE_KEYS : []), ...RUNTIME_ENV_FIELDS, ...switches];
  const errors = [];
  const values = {};
  for (const field of fields) {
    const raw = text(env[field.key]);
    const value = valueOrDefault(env, field);
    const problem = !raw && field.required ? '不能为空' : checkValue(value, field);
    if (problem) errors.push(issue(field.key, problem));
    if (value) values[field.key] = value;
  }
  return Object.freeze({ ok: errors.length === 0, errors: Object.freeze(errors), values: Object.freeze(values) });
}

