import { AppError } from '../errors.mjs';
import { redactText, looksSensitive } from '../work/redact.mjs';
import { badField } from './views.mjs';

export function object(value, field = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badField(field, '必须是对象');
  return value;
}
export function text(value, field, max = 2000, required = false) {
  if (value == null && !required) return null;
  if (typeof value !== 'string' || [...value].length > max || (required && !value.trim())) throw badField(field, `长度须为 ${required ? 1 : 0}–${max}`);
  return value;
}
export function array(value, field, max) {
  if (!Array.isArray(value) || value.length > max) throw badField(field, `最多 ${max} 项`);
  return value;
}
export function oneOf(value, choices, field) {
  if (!choices.includes(value)) throw badField(field);
  return value;
}
export function scanSecrets(value, field = '') {
  if (typeof value === 'string') {
    // work/redact masks local paths too; refusal is reserved for secret substitutions.
    const candidate = value.replaceAll('［已隐藏］', '').replace(/\b(pids?|PIDs?)(\s*[:=#]?\s*)\d{2,}/g, '$1$2');
    const clean = redactText(candidate, { max: Infinity });
    if (looksSensitive(candidate) && clean.includes('［已隐藏］')) throw new AppError(422, 'looks_like_secret', '这个字段看起来包含秘密', undefined, { field });
    if (/\bnwcp_[A-Za-z0-9_-]{16,}/.test(value)) throw new AppError(422, 'looks_like_secret', '这个字段看起来包含秘密', undefined, { field });
  } else if (Array.isArray(value)) value.forEach((v, i) => scanSecrets(v, `${field}[${i}]`));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) {
    if (!['opId', 'clientId'].includes(k)) scanSecrets(v, field ? `${field}.${k}` : k);
  }
}
export function link(value, field, channelKeys) {
  if (value == null) return null;
  object(value, field);
  if (Object.hasOwn(value, 'url')) {
    text(value.url, `${field}.url`, 500, true);
    let u;
    try { u = new URL(value.url); } catch { throw badField(field); }
    if (u.protocol !== 'https:' || u.username || u.password) throw badField(field, '只接受不含账号密码的 https 链接');
  } else {
    oneOf(value.channel, channelKeys, `${field}.channel`);
    if (value.query != null) text(value.query, `${field}.query`, 500);
    if (value.hash != null) text(value.hash, `${field}.hash`, 500);
  }
  return structuredClone(value);
}
export function look(value = {}, field, channelKeys) {
  object(value, field);
  return { text: text(value.text, `${field}.text`), path: array(value.path ?? [], `${field}.path`, 8).map((v, i) => text(v, `${field}.path[${i}]`, 200, true)),
    link: link(value.link, `${field}.link`, channelKeys), label: text(value.label, `${field}.label`, 200), report: text(value.report, `${field}.report`, 20000),
    images: array(value.images ?? [], `${field}.images`, 20).map((v, i) => {
      object(v, `${field}.images[${i}]`);
      return { fileId: text(v.fileId, `${field}.images[${i}].fileId`, 80, true), caption: text(v.caption, `${field}.images[${i}].caption`, 200) };
    }) };
}
