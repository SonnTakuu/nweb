// 实时协作房间（编辑器第二期，collab 线 11-30）：一篇文书＝一个房间，Yjs 合并（MIT），协议与 y-websocket 兼容（0 同步、1 在线状态）另加 3 控制（JSON）。
// 宿主（Sora、以后 TYDD）只做三件事：
//   1. 建一个：const collab = createCollab({ store: sqliteCollabStore(db), body: (room) => 当前正文 Markdown | null });
//   2. 发进门票：已登录、查过权限后 collab.ticket({ room, user:{id,name,color}, mode:'edit'|'read' }) → 字符串，前端拿它连 ws；
//   3. 把 HTTP 服务器的 upgrade 交给 collab.handleUpgrade(req, socket, head)（路径 /api/collab/ws?t=门票）。
// 房间与正文的关系（正文仍是 Markdown，协作状态是正文之外的附加数据）：
//   - 合并数据存 collab_rooms(room, state, epoch)；meta.md 记「最后写回正文的 Markdown」。
//   - 载入房间时 meta.md 与宿主当前正文不一致（别的客户端、恢复版本等在房间之外改了正文）→ 丢掉旧合并数据、换新 epoch，由第一个进来的人按正文重新播种。
//   - 写回正文由服务端指定的一个「写手」客户端做（role.writer），写完把 meta.md 改成它写的内容；别人只改房间。
//   - 房间开着时别处改了正文：宿主调 external(room, md)，交给写手按块差异并进房间。
// 和 TYDD 同装时：房间开在存这篇的那台服务端（TYDD），Sora 前端拿 TYDD 发的门票直连过去；本模块不关心是谁的前端。
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';

export const MSG = { SYNC: 0, AWARENESS: 1, CONTROL: 3 };
export const FRAGMENT = 'prosemirror';   // y-prosemirror 默认的片段名

export const COLLAB_TABLE_SQL = `CREATE TABLE IF NOT EXISTS collab_rooms (
  room TEXT PRIMARY KEY,
  state BLOB NOT NULL,
  epoch TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
)`;

/** 合并数据存在宿主的 SQLite（node:sqlite / better-sqlite3 风格的 prepare） */
export function sqliteCollabStore(db) {
  return {
    get(room) { const r = db.prepare('SELECT state, epoch FROM collab_rooms WHERE room=?').get(room); return r ? { state: new Uint8Array(r.state), epoch: r.epoch } : null; },
    put(room, state, epoch) {
      db.prepare(`INSERT INTO collab_rooms (room, state, epoch) VALUES (?,?,?)
        ON CONFLICT(room) DO UPDATE SET state=excluded.state, epoch=excluded.epoch, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(room, Buffer.from(state), epoch);
    },
    del(room) { db.prepare('DELETE FROM collab_rooms WHERE room=?').run(room); },
  };
}

/** 只放内存（测试、或不想落盘的宿主） */
export function memoryCollabStore() {
  const m = new Map();
  return { get: (r) => m.get(r) || null, put: (r, s, e) => m.set(r, { state: s, epoch: e }), del: (r) => m.delete(r) };
}

const newEpoch = () => randomBytes(6).toString('hex');
const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();

export function createCollab({ store = memoryCollabStore(), body = () => null, onControl = null, saveDelay = 1500, idleUnload = 30000, ticketTtl = 120000, pingEvery = 25000, log = () => {} } = {}) {
  const rooms = new Map();      // room → Room（载入中的是 Promise）
  const tickets = new Map();    // 门票 → { room, user, mode, exp }
  const wss = new WebSocketServer({ noServer: true, clientTracking: true, maxPayload: 8 * 1024 * 1024 });

  function ticket({ room, user, mode = 'edit' }) {
    if (!room || !user) throw new Error('ticket needs room and user');
    const t = randomBytes(18).toString('base64url');
    tickets.set(t, { room: String(room), user: { id: user.id, name: String(user.name || ''), color: user.color || null }, mode: mode === 'read' ? 'read' : 'edit', exp: Date.now() + ticketTtl });
    if (tickets.size > 2000) for (const [k, v] of tickets) if (v.exp < Date.now()) tickets.delete(k);
    return t;
  }

  async function load(name) {
    let r = rooms.get(name);
    if (r) return r instanceof Promise ? r : r;
    const p = (async () => {
      const doc = new Y.Doc({ gc: true });
      let epoch = null, row = null;
      try { row = await store.get(name); } catch (e) { log('collab load', name, e); }
      if (row) {
        try { Y.applyUpdate(doc, row.state); epoch = row.epoch; } catch (e) { log('collab bad state', name, e); }
      }
      if (epoch) {   // 房间之外改过正文 → 合并数据作废，按正文重新播种
        let cur = null; try { cur = await body(name); } catch { cur = null; }
        const md = doc.getMap('meta').get('md');
        if (cur != null && !same(md, cur)) { log('collab reset (body changed outside the room)', name); epoch = null; try { await store.del(name); } catch {} }
      }
      const room = epoch ? new Room(name, doc, epoch) : new Room(name, new Y.Doc({ gc: true }), newEpoch());
      if (!epoch) doc.destroy();
      rooms.set(name, room);
      return room;
    })();
    rooms.set(name, p);
    try { return await p; } catch (e) { rooms.delete(name); throw e; }
  }

  class Room {
    constructor(name, doc, epoch) {
      this.name = name; this.doc = doc; this.epoch = epoch;
      this.aw = new awarenessProtocol.Awareness(doc); this.aw.setLocalState(null);
      this.conns = new Map();   // ws → { user, mode, ids:Set, ready }
      this.seeder = null; this.writer = null; this.saveT = null; this.unloadT = null; this.dirty = false;
      doc.on('update', (u, origin) => {
        const enc = encoding.createEncoder(); encoding.writeVarUint(enc, MSG.SYNC); syncProtocol.writeUpdate(enc, u);
        const msg = encoding.toUint8Array(enc);
        for (const [ws, c] of this.conns) if (c.ready && ws !== origin) send(ws, msg);
        this.dirty = true; this.scheduleSave();
        if (this.seeder && origin === this.seeder && !this.fresh) this.seeded(origin);   // 播种是一个事务：种子到了就放等着的人进来
      });
      this.aw.on('update', ({ added, updated, removed }, origin) => {
        const changed = added.concat(updated, removed);
        const c = origin && this.conns.get(origin);
        if (c) { added.concat(updated).forEach((id) => c.ids.add(id)); removed.forEach((id) => c.ids.delete(id)); }
        const enc = encoding.createEncoder(); encoding.writeVarUint(enc, MSG.AWARENESS);
        encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.aw, changed));
        const msg = encoding.toUint8Array(enc);
        for (const [ws, cc] of this.conns) if (cc.ready) send(ws, msg);
      });
    }
    get fresh() { return this.doc.getXmlFragment(FRAGMENT).length === 0; }
    scheduleSave() { clearTimeout(this.saveT); this.saveT = setTimeout(() => this.save(), saveDelay); this.saveT.unref?.(); }
    async save() {
      clearTimeout(this.saveT); this.saveT = null;
      if (!this.dirty || this.fresh) return;
      this.dirty = false;
      try { await store.put(this.name, Y.encodeStateAsUpdate(this.doc), this.epoch); } catch (e) { this.dirty = true; log('collab save', this.name, e); }
    }
    hello(ws) {
      const c = this.conns.get(ws); if (!c) return;
      const seed = this.fresh && (this.seeder == null || this.seeder === ws);
      if (seed) this.seeder = ws;
      if (this.fresh && !seed) return;   // 有人正在播种：等种好了再放进来（见 seeded）
      c.ready = true;
      control(ws, { t: 'hello', epoch: this.epoch, ro: c.mode === 'read', seed, me: c.user });
      const enc = encoding.createEncoder(); encoding.writeVarUint(enc, MSG.SYNC); syncProtocol.writeSyncStep1(enc, this.doc); send(ws, encoding.toUint8Array(enc));
      const st = this.aw.getStates();
      if (st.size) {
        const e2 = encoding.createEncoder(); encoding.writeVarUint(e2, MSG.AWARENESS);
        encoding.writeVarUint8Array(e2, awarenessProtocol.encodeAwarenessUpdate(this.aw, [...st.keys()])); send(ws, encoding.toUint8Array(e2));
      }
      this.pickWriter();
    }
    seeded(ws) {
      if (this.seeder !== ws) return;
      this.seeder = null;
      for (const w of this.conns.keys()) if (!this.conns.get(w).ready) this.hello(w);
    }
    pickWriter() {   // 写手：最早进来的一个可编辑的人；他走了就交给下一个
      if (this.writer && this.conns.get(this.writer)?.ready) return;
      this.writer = null;
      for (const [ws, c] of this.conns) if (c.ready && c.mode === 'edit') { this.writer = ws; break; }
      if (this.writer) control(this.writer, { t: 'role', writer: true });
    }
    leave(ws) {
      const c = this.conns.get(ws); if (!c) return;
      this.conns.delete(ws);
      awarenessProtocol.removeAwarenessStates(this.aw, [...c.ids], null);
      if (this.seeder === ws) { this.seeder = null; for (const [w, cc] of this.conns) { if (cc.ready) continue; this.hello(w); if (this.seeder) break; } }
      if (this.writer === ws) { this.writer = null; this.pickWriter(); }
      if (!this.conns.size) { this.save(); clearTimeout(this.unloadT); this.unloadT = setTimeout(() => this.unload(), idleUnload); this.unloadT.unref?.(); }
    }
    async unload() {
      if (this.conns.size) return;
      await this.save();
      if (this.conns.size) return;
      rooms.delete(this.name); this.aw.destroy(); this.doc.destroy();
    }
  }

  function send(ws, msg) { if (ws.readyState === 1) { try { ws.send(msg); } catch { /* 断了就算了，close 会清理 */ } } }
  function control(ws, obj) {
    const enc = encoding.createEncoder(); encoding.writeVarUint(enc, MSG.CONTROL); encoding.writeVarString(enc, JSON.stringify(obj)); send(ws, encoding.toUint8Array(enc));
  }

  function attach(ws, tk) {
    let room = null, alive = true;
    const pend = [];
    const handle = (data) => {
      const c = room && room.conns.get(ws); if (!c) return;
      let dec;
      try { dec = decoding.createDecoder(new Uint8Array(data)); } catch { return; }
      const type = decoding.readVarUint(dec);
      if (type === MSG.SYNC) {
        if (!c.ready) return;
        const enc = encoding.createEncoder(); encoding.writeVarUint(enc, MSG.SYNC);
        if (c.mode === 'read') {   // 只读：只回答对方的「你有什么」，不收它的改动
          if (decoding.readVarUint(dec) === syncProtocol.messageYjsSyncStep1) syncProtocol.readSyncStep1(dec, enc, room.doc);
        } else syncProtocol.readSyncMessage(dec, enc, room.doc, ws);
        if (encoding.length(enc) > 1) send(ws, encoding.toUint8Array(enc));
      } else if (type === MSG.AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(room.aw, decoding.readVarUint8Array(dec), ws);
      } else if (type === MSG.CONTROL) {
        let m = null; try { m = JSON.parse(decoding.readVarString(dec)); } catch { return; }
        if (!m || typeof m !== 'object') return;
        if (m.t === 'seeded') room.seeded(ws);
        else if (onControl) { try { onControl(room.name, m, c.user, c.mode); } catch (e) { log('collab control', e); } }
      }
    };
    ws.on('message', (d) => { if (room) handle(d); else pend.push(d); });
    ws.on('pong', () => { alive = true; });
    const ping = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; try { ws.ping(); } catch {} }, pingEvery); ping.unref?.();
    ws.on('close', () => { clearInterval(ping); if (room) room.leave(ws); });
    ws.on('error', () => {});
    load(tk.room).then((r) => {
      if (ws.readyState > 1) return;
      room = r; clearTimeout(r.unloadT);
      r.conns.set(ws, { user: tk.user, mode: tk.mode, ids: new Set(), ready: false });
      r.hello(ws);
      pend.splice(0).forEach(handle);
    }, (e) => { log('collab load failed', tk.room, e); ws.close(1011, 'load failed'); });
  }

  function handleUpgrade(req, socket, head) {
    let u; try { u = new URL(req.url, 'http://x'); } catch { return false; }
    if (u.pathname !== '/api/collab/ws') return false;
    const t = u.searchParams.get('t') || '', tk = tickets.get(t);
    if (!tk || tk.exp < Date.now()) { tickets.delete(t); socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return true; }
    tickets.delete(t);   // 一张门票只进一次；断线重连再领
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, tk));
    return true;
  }

  /** 往房间放 Sora 的建议（署名、带理由；人点「采纳」才写进正文）：items=[{id, from, to, reason, by, kind}] */
  async function suggest(name, items) {
    const r = await load(String(name));
    const L = (items || []).filter((x) => x && x.id != null);
    if (!L.length) return 0;
    r.doc.transact(() => {
      const arr = r.doc.getArray('sugs'), have = new Set(arr.toArray().map((x) => x && x.id));
      L.forEach((x) => { if (!have.has(x.id)) arr.push([{ ...x, at: x.at || new Date().toISOString() }]); });
    }, 'server');
    return L.length;
  }
  /** Sora 以在线协作者出现在房间里（头像、「正在看」）；user=null 下线。房间没人时不载入。 */
  function presence(name, user) {
    const r = rooms.get(String(name)); if (!r || r instanceof Promise) return false;
    r.aw.setLocalState(user ? { user: { ...user, bot: true } } : null);
    return true;
  }
  /** 房间开着时别处改了正文：交给写手并进房间；房间没人就直接作废，下次按正文重建 */
  async function external(name, md) {
    const r = rooms.get(String(name)); if (!r || r instanceof Promise) return 'closed';
    if (same(r.doc.getMap('meta').get('md'), md)) return 'same';
    if (r.writer) { control(r.writer, { t: 'ext', md: String(md ?? '') }); return 'sent'; }
    clearTimeout(r.saveT); clearTimeout(r.unloadT); rooms.delete(r.name); r.aw.destroy(); r.doc.destroy();
    for (const ws of r.conns.keys()) ws.close(4000, 'reset');
    try { await store.del(r.name); } catch {}
    return 'reset';
  }
  function info(name) {
    const r = rooms.get(String(name)); if (!r || r instanceof Promise) return null;
    return { epoch: r.epoch, people: [...r.conns.values()].filter((c) => c.ready).map((c) => ({ ...c.user, mode: c.mode })), writer: r.writer ? r.conns.get(r.writer)?.user || null : null };
  }
  async function close() {
    for (const r of rooms.values()) if (!(r instanceof Promise)) { clearTimeout(r.unloadT); for (const ws of r.conns.keys()) ws.terminate(); await r.save(); clearTimeout(r.saveT); r.aw.destroy(); }
    rooms.clear(); for (const ws of wss.clients) ws.terminate(); wss.close();
  }
  return { ticket, handleUpgrade, suggest, presence, external, info, close, _rooms: rooms };
}
