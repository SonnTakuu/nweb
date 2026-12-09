// 助手的 / 命令清单（tg-parity，11-30）。Hermes 那边的平台插件连上时把网关的命令注册表报上来
// （和 Telegram 命令菜单、Developer 看板插件同一个来源），App 的输入框打 `/` 时列出来。
// 来源：Digitaq Developer modules/board/server/collab/commands.mjs（T-183）泛化：对话键不再写死 pm/supervisor/advisor，
// 存取交给宿主（get/set 一个 JSON 值），每个 bot 一份。
//
// createCommandCatalog({ load, save, now }) -> { put(bot, body), list(bot), all(bots) }
//   load(key) -> 先前 save 的值或 null；save(key, value)。key 形如 "commands:<bot>"（主助手 bot 用 "main"）。
//   put：整份替换。body = { commands: [{ name, args?, desc? }] }，最多 200 条；名字 1–32 位字母数字、_、-。
//   list：给人看的清单——去掉只在别的聊天平台有意义的命令，说明不带中文时换成中文一句。

import { AppError } from '../errors.mjs';
import { ZH } from './commands-zh.mjs';

export const MAX_COMMANDS = 200;
// 网关注册表没有按平台的标记：这几条只在别的平台有意义——/start（Telegram 的开始）、/topic（Telegram 私聊话题）、
// /sethome（把当前聊天设成该平台的主频道；App 的主频道在插件配置里定）。
export const NOT_IN_APP = new Set(['start', 'topic', 'sethome']);
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_-]{0,31}$/u;
const BOT = /^[A-Za-z0-9_-]{1,64}$/;
const HAN = /\p{Script=Han}/u;

const bad = (field, message = '格式不对') => new AppError(400, 'bad_request', `${field}：${message}`);
const str = (v, field, max) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw bad(field);
  return v.trim().slice(0, max);
};

export function normalizeCommands(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.commands)) throw bad('commands', '要给一个数组');
  if (body.commands.length > MAX_COMMANDS) throw bad('commands', `最多 ${MAX_COMMANDS} 条`);
  const seen = new Set();
  const out = [];
  body.commands.forEach((c, i) => {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw bad(`commands[${i}]`);
    if (typeof c.name !== 'string' || !NAME.test(c.name)) throw bad(`commands[${i}].name`);
    if (seen.has(c.name)) return;
    seen.add(c.name);
    out.push({ name: c.name, args: str(c.args, `commands[${i}].args`, 120), desc: str(c.desc, `commands[${i}].desc`, 200) });
  });
  return out;
}

export const shownCommands = (list) => (list ?? []).filter((c) => !NOT_IN_APP.has(c.name))
  .map((c) => (HAN.test(c.desc) || !Object.hasOwn(ZH, c.name) ? c : { ...c, desc: ZH[c.name] }));

export function createCommandCatalog({ load, save, now = Date.now }) {
  const key = (bot) => {
    const b = bot ?? 'main';
    if (!BOT.test(b)) throw bad('bot');
    return `commands:${b}`;
  };
  function put(bot, body) {
    const list = normalizeCommands(body);
    save(key(bot), { list, atMs: now() });
    return { ok: true, count: list.length };
  }
  const raw = (bot) => load(key(bot)) ?? null;
  const list = (bot) => shownCommands(raw(bot)?.list);
  const all = (bots) => Object.fromEntries(bots.map((b) => [b ?? 'main', list(b)]));
  return { put, list, all, reportedAt: (bot) => raw(bot)?.atMs ?? null };
}

// 没有现成键值表的宿主用：一张小表 digitaq_kv（key 主键、value JSON）。node:sqlite 的 DatabaseSync。
// 建表语句 KV_TABLE_SQL 由宿主放进自己的迁移（迁移只建表加列）；sqliteKv 本身不建表。
export const KV_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS digitaq_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ms INTEGER NOT NULL)';
export function sqliteKv(db, table = 'digitaq_kv') {
  if (!/^[a-z_]{1,40}$/.test(table)) throw new Error('bad table name');
  const get = db.prepare(`SELECT value FROM ${table} WHERE key = ?`);
  const set = db.prepare(`INSERT INTO ${table} (key, value, updated_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms`);
  return {
    load: (k) => { const r = get.get(k); return r ? JSON.parse(r.value) : null; },
    save: (k, v) => { set.run(k, JSON.stringify(v), Date.now()); },
  };
}
