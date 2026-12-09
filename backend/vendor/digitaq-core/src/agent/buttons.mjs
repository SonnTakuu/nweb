// 来源：NWEB main backend/src/chat/buttons.mjs（T-079），原样搬入 digitaq-core 0.3.0；NWEB／Sora／Developer 的 server/chat 引用这一份。
// 助手消息按钮（T-079）：校验适配器给的 buttons、算出对外的视图。只存在 meta.buttons 里；服务端不执行任何按钮业务，
// 点击只是把状态置为 pending 并把 button_click 更新交给适配器（见 service.mjs buttonClick）。

export const BUTTON_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_BUTTONS = 50;
export const MAX_ROW_BUTTONS = 4;
export const MAX_ROWS = MAX_BUTTONS;
export const MAX_LABEL_CHARS = 160;
export const MAX_EXPIRY_MS = 24 * 3600_000;
export const AGENT_STATUSES = ['active', 'selected', 'expired']; // pending 只有后端会写，适配器不能给
const LANGS = ['en', 'zh', 'ja'];

const cps = (s) => [...s].length;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function checkLabel(l) {
  if (typeof l === 'string') return l.trim() && cps(l) <= MAX_LABEL_CHARS ? l : null;
  if (!isObj(l)) return null;
  const keys = Object.keys(l);
  if (keys.length === 0 || keys.some((k) => !LANGS.includes(k))) return null;
  const out = {};
  for (const k of keys) {
    if (typeof l[k] !== 'string' || !l[k].trim() || cps(l[k]) > MAX_LABEL_CHARS) return null;
    out[k] = l[k];
  }
  return out;
}

// → { buttons } | { error }。nowMs 用来限制 expiresAt。
export function checkButtons(raw, nowMs) {
  const err = (message) => ({ error: message });
  if (!isObj(raw)) return err('buttons 要是对象');
  const allowed = ['id', 'rows', 'expiresAt', 'status', 'selected'];
  if (Object.keys(raw).some((k) => !allowed.includes(k))) return err('buttons 里有不认识的字段');
  if (typeof raw.id !== 'string' || !BUTTON_ID_RE.test(raw.id)) return err('buttons.id 要是 1–64 位的字母、数字、- 或 _');
  if (!Array.isArray(raw.rows) || raw.rows.length === 0 || raw.rows.length > MAX_ROWS) return err('buttons.rows 要是非空的二维数组');
  const ids = new Set();
  const rows = [];
  for (const row of raw.rows) {
    if (!Array.isArray(row) || row.length === 0 || row.length > MAX_ROW_BUTTONS) return err(`每行 1–${MAX_ROW_BUTTONS} 个按钮`);
    const outRow = [];
    for (const b of row) {
      if (!isObj(b) || Object.keys(b).some((k) => k !== 'id' && k !== 'label')) return err('按钮只能有 id 和 label');
      if (typeof b.id !== 'string' || !BUTTON_ID_RE.test(b.id)) return err('按钮 id 要是 1–64 位的字母、数字、- 或 _');
      if (ids.has(b.id)) return err('按钮 id 不能重复');
      const label = checkLabel(b.label);
      if (label === null) return err(`按钮 label 要是非空文字（最多 ${MAX_LABEL_CHARS} 字），或 {en, zh, ja} 里的非空文字`);
      ids.add(b.id);
      outRow.push({ id: b.id, label });
    }
    rows.push(outRow);
    if (ids.size > MAX_BUTTONS) return err(`一条消息最多 ${MAX_BUTTONS} 个按钮`);
  }
  const exp = raw.expiresAt;
  if (!Number.isSafeInteger(exp) || exp <= 0) return err('expiresAt 要是毫秒时间戳（有限整数）');
  if (exp > nowMs + MAX_EXPIRY_MS) return err('expiresAt 最多只能设到一天以后');
  const status = raw.status ?? 'active';
  if (!AGENT_STATUSES.includes(status)) return err('status 只能是 active、selected 或 expired');
  if (status === 'active' && exp <= nowMs) return err('active 的 expiresAt 要在现在之后');
  const selected = raw.selected ?? [];
  if (!Array.isArray(selected) || selected.length > MAX_BUTTONS || !selected.every((s) => typeof s === 'string' && ids.has(s)) || new Set(selected).size !== selected.length) {
    return err('selected 要是本消息按钮 id 的数组');
  }
  if (status === 'active' && selected.length) return err('active 不能带 selected');
  if (status === 'selected' && selected.length === 0) return err('selected 状态要给 selected');
  return { buttons: { id: raw.id, rows, expiresAt: exp, status, selected } };
}

// meta.buttons → 对外视图（到点的 active / pending 按 expired 给）。没有 / 不该给 → null。
export function buttonsView(stored, nowMs) {
  if (!isObj(stored) || typeof stored.id !== 'string' || !Array.isArray(stored.rows)) return null;
  const status = ['active', 'pending'].includes(stored.status) && stored.expiresAt <= nowMs ? 'expired' : stored.status;
  return { id: stored.id, rows: stored.rows, expiresAt: stored.expiresAt, status, selected: Array.isArray(stored.selected) ? stored.selected : [] };
}
