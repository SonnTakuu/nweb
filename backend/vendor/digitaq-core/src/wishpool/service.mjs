// 许愿池的服务（T-373，接口约定 §2）。只在宿主（Home）跑；SDGs 经 connect 面＋client.mjs 远程调。
// 每个方法第一个参数是调用人的 sub（宇点令牌账号）；全部同步；先查后写在同一个写事务里；通知在事务提交后再发。
import { AppError } from '../errors.mjs';
import { writeTx } from '../db.mjs';
import { WISHPOOL_DEFAULTS } from './config.mjs';
import { ensureWishpoolSchema } from './schema.mjs';

const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_YEN = 10_000_000;
const err = (status, code, message, extra) => new AppError(status, code, message, undefined, extra);
const notFound = () => err(404, 'not_found', '找不到这个许愿池');
const cardNotFound = () => err(404, 'not_found', '找不到这张心愿卡');
const posInt = (v) => Number.isSafeInteger(v) && v > 0;
const clip = (s, n) => [...String(s ?? '')].slice(0, n).join('');

export function createWishpool({ db, family, nameOf, notify, config = WISHPOOL_DEFAULTS, now = () => Date.now(), log = () => {} }) {
  ensureWishpoolSchema(db);
  const cfg = { ...WISHPOOL_DEFAULTS, ...config };
  const iso = () => new Date(now()).toISOString();
  const who = (sub) => ({ sub, displayName: nameOf(sub) });
  const sum = (sql, ...a) => Number(db.prepare(sql).get(...a)?.n ?? 0);
  const clientIdOf = (v) => { if (typeof v !== 'string' || !CLIENT_ID.test(v)) throw err(400, 'bad_client_id', '请求编号不对，请刷新后再试'); return v; };
  const subOf = (sub) => { const s = typeof sub === 'string' ? sub.trim() : ''; if (!s) throw err(401, 'unauthenticated', '请先登录'); return s; };

  // 事务提交后发通知；通知失败不连累已提交的状态。
  const send = (list) => { for (const n of list) { try { notify(n); } catch (e) { log(`wishpool notify failed: ${e?.message}`); } } };

  const poolRow = (id) => db.prepare('SELECT * FROM dq_wish_pool WHERE id=?').get(id);
  const cowishersOf = (id) => db.prepare('SELECT sub FROM dq_wish_cowisher WHERE pool_id=? ORDER BY sub').all(id).map((r) => r.sub);
  const viewersOf = (id) => db.prepare('SELECT sub FROM dq_wish_viewer WHERE pool_id=? ORDER BY sub').all(id).map((r) => r.sub);
  const raised = (id) => sum('SELECT COALESCE(SUM(yen_accepted),0) AS n FROM dq_wish_sponsorship WHERE pool_id=?', id);
  const priceOf = (id) => sum('SELECT COALESCE(SUM(coupons),0) AS n FROM dq_wish_sponsorship WHERE pool_id=?', id);
  const depositedOf = (id) => sum('SELECT COALESCE(SUM(delta),0) AS n FROM dq_wish_deposit WHERE pool_id=?', id);
  const netOf = (id, sub) => sum('SELECT COALESCE(SUM(delta),0) AS n FROM dq_wish_deposit WHERE pool_id=? AND sub=?', id, sub);
  const roleOf = (sub, p) => (p.wisher_sub === sub ? 'wisher'
    : db.prepare('SELECT 1 FROM dq_wish_cowisher WHERE pool_id=? AND sub=?').get(p.id, sub) ? 'cowisher'
      : db.prepare('SELECT 1 FROM dq_wish_viewer WHERE pool_id=? AND sub=?').get(p.id, sub) ? 'viewer' : null);
  /** 取池并认出调用人的角色；不相干的人一律 not_found（不暴露存在）。 */
  function access(sub, poolId) {
    const p = Number.isSafeInteger(poolId) && poolId > 0 ? poolRow(poolId) : null;
    const role = p && roleOf(sub, p);
    if (!role) throw notFound();
    return { p, role };
  }

  function present(sub, p, role) {
    const price = priceOf(p.id), deposited = depositedOf(p.id), yenRaised = raised(p.id);
    const isMember = role !== 'viewer';
    const card = db.prepare('SELECT id, status, used_at FROM dq_wish_card WHERE pool_id=?').get(p.id);
    const open = p.status === 'open' || p.status === 'funded';
    const net = isMember ? netOf(p.id, sub) : 0;
    return {
      id: p.id, name: p.name, desc: p.descr, yenTarget: p.yen_target, yenRaised, status: p.status,
      color: p.color, priceCoupons: price, deposited,
      wisher: who(p.wisher_sub), cowishers: cowishersOf(p.id).map(who),
      viewers: isMember ? viewersOf(p.id).map(who) : [],
      sponsorships: db.prepare('SELECT * FROM dq_wish_sponsorship WHERE pool_id=? ORDER BY id').all(p.id).map(presentSponsorship),
      deposits: isMember ? db.prepare('SELECT sub, SUM(delta) AS n FROM dq_wish_deposit WHERE pool_id=? GROUP BY sub HAVING n<>0 ORDER BY sub').all(p.id).map((r) => ({ sub: r.sub, displayName: nameOf(r.sub), coupons: Number(r.n) })) : [],
      myRole: role,
      can: {
        sponsor: role === 'viewer' && p.status === 'open',
        deposit: isMember && open && price - deposited > 0,
        withdraw: isMember && cfg.withdrawBeforeRedeem && open && net > 0,
        redeem: role === 'wisher' && p.status === 'funded' && deposited === price,
      },
      room: price - deposited,
      card: card ? { id: card.id, status: card.status, usedAt: card.used_at } : null,
      createdAt: p.created_at, fundedAt: p.funded_at, redeemedAt: p.redeemed_at, usedAt: p.used_at,
    };
  }
  const presentSponsorship = (r) => ({ id: r.id, sponsor: who(r.sponsor_sub), yenOffered: r.yen_offered, yenAccepted: r.yen_accepted, coupons: r.coupons, createdAt: r.created_at });
  const view = (sub, poolId) => { const { p, role } = access(sub, poolId); return present(sub, p, role); };

  function presentCard(c) {
    const p = poolRow(c.pool_id);
    return {
      id: c.id, poolId: c.pool_id, name: p.name, desc: p.descr, color: p.color, priceCoupons: c.price_coupons, status: c.status, createdAt: c.created_at, usedAt: c.used_at,
      sponsors: db.prepare('SELECT sponsor_sub, SUM(yen_accepted) AS n FROM dq_wish_sponsorship WHERE pool_id=? GROUP BY sponsor_sub ORDER BY MIN(id)').all(c.pool_id).map((r) => ({ ...who(r.sponsor_sub), yen: Number(r.n) })),
    };
  }

  function create(sub, b = {}) {
    sub = subOf(sub);
    const clientId = clientIdOf(b.clientId);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    const descr = typeof b.desc === 'string' ? clip(b.desc.trim(), 500) : '';
    if (!name || [...name].length > 40 || !posInt(b.yen) || b.yen > MAX_YEN) throw err(400, 'bad_wish', '愿望名不能是空的，最多 40 个字；金额要是 1 到 1000 万之间的整数');
    const ids = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x)))] : []);
    const cowishers = ids(b.cowishers).filter((s) => s !== sub);
    const viewers = ids(b.viewers).filter((s) => s !== sub && !cowishers.includes(s));
    const color = typeof b.color === 'string' && b.color ? clip(b.color, 32) : null;
    const out = [];
    const id = writeTx(db, () => {
      const dup = db.prepare('SELECT id FROM dq_wish_pool WHERE wisher_sub=? AND client_id=?').get(sub, clientId);
      if (dup) return dup.id;
      const fam = family(sub);
      if (!fam.includes(sub) || [...viewers, ...cowishers].some((s) => !fam.includes(s))) throw err(400, 'not_family', '只能选家里的人');
      if (!viewers.length) throw err(400, 'no_viewers', '至少选一位能看到这个愿望的家人');
      const r = db.prepare('INSERT INTO dq_wish_pool (wisher_sub, name, descr, yen_target, color, client_id, created_at) VALUES (?,?,?,?,?,?,?)').run(sub, name, descr, b.yen, color, clientId, iso());
      const pid = Number(r.lastInsertRowid);
      for (const s of viewers) db.prepare('INSERT INTO dq_wish_viewer (pool_id, sub) VALUES (?,?)').run(pid, s);
      for (const s of cowishers) db.prepare('INSERT INTO dq_wish_cowisher (pool_id, sub) VALUES (?,?)').run(pid, s);
      for (const s of viewers) out.push({ sub: s, ref: `${pid}:new`, title: `新许愿池，寻找天使赞助人：${nameOf(sub)}想要「${name}」，大约 ${b.yen} 日元` });
      return pid;
    });
    send(out);
    return { pool: view(sub, id) };
  }

  function list(sub, { role = 'mine' } = {}) {
    sub = subOf(sub);
    const rows = role === 'sponsor'
      ? db.prepare('SELECT p.* FROM dq_wish_pool p JOIN dq_wish_viewer v ON v.pool_id=p.id WHERE v.sub=? ORDER BY p.id DESC').all(sub)
      : db.prepare('SELECT * FROM dq_wish_pool WHERE wisher_sub=? OR id IN (SELECT pool_id FROM dq_wish_cowisher WHERE sub=?) ORDER BY id DESC').all(sub, sub);
    return { items: rows.map((p) => present(sub, p, roleOf(sub, p))) };
  }

  const get = (sub, poolId) => ({ pool: view(subOf(sub), poolId) });

  function sponsor(sub, poolId, b = {}) {
    sub = subOf(sub);
    const out = [];
    const { id: sid, replay } = writeTx(db, () => {
      const { p, role } = access(sub, poolId);
      if (role !== 'viewer') throw err(403, 'own_wish', '不能给自己的愿望赞助');
      const clientId = clientIdOf(b.clientId);
      const dup = db.prepare('SELECT id, pool_id FROM dq_wish_sponsorship WHERE sponsor_sub=? AND client_id=?').get(sub, clientId);
      if (dup) { if (dup.pool_id !== p.id) throw err(400, 'bad_client_id', '请求编号不对，请刷新后再试'); return { id: dup.id, replay: true }; }
      if (p.status !== 'open') throw err(409, 'already_funded', '已经凑满，不再接受赞助');
      if (!posInt(b.yen) || !posInt(b.coupons)) throw err(400, 'bad_amount', '金额和券数都要是正整数');
      const left = p.yen_target - raised(p.id);
      if (!cfg.capLastSponsorship && b.yen > left) throw err(409, 'over_target', `超出还差的金额，最多还能出 ${left} 日元`, { left });
      const accepted = Math.min(b.yen, left);
      const r = db.prepare('INSERT INTO dq_wish_sponsorship (pool_id, sponsor_sub, yen_offered, yen_accepted, coupons, client_id, created_at) VALUES (?,?,?,?,?,?,?)').run(p.id, sub, b.yen, accepted, b.coupons, clientId, iso());
      if (accepted === left) {
        db.prepare("UPDATE dq_wish_pool SET status='funded', funded_at=? WHERE id=?").run(iso(), p.id);
        const to = new Set([p.wisher_sub, ...cowishersOf(p.id), ...db.prepare('SELECT DISTINCT sponsor_sub AS s FROM dq_wish_sponsorship WHERE pool_id=?').all(p.id).map((x) => x.s)]);
        for (const s of to) out.push({ sub: s, ref: `${p.id}:funded`, title: `「${p.name}」已凑满，心愿卡总价 ${priceOf(p.id)} 张券` });
      }
      return { id: Number(r.lastInsertRowid), replay: false };
    });
    send(out);
    const sp = db.prepare('SELECT * FROM dq_wish_sponsorship WHERE id=?').get(sid);
    return { sponsorship: presentSponsorship(sp), pool: view(sub, poolId), replay };
  }

  function ledger(sub, poolId, b, sign) {
    sub = subOf(sub);
    const clientId = clientIdOf(b.clientId);
    return writeTx(db, () => {
      const { p, role } = access(sub, poolId);
      if (role === 'viewer') throw err(403, 'not_member', '只有许愿人和共同许愿人能存券');
      const dup = db.prepare('SELECT * FROM dq_wish_deposit WHERE sub=? AND client_id=?').get(sub, clientId);
      if (dup) { if (dup.pool_id !== p.id || Math.sign(dup.delta) !== sign) throw err(400, 'bad_client_id', '请求编号不对，请刷新后再试'); return { row: dup, replay: true }; }
      if (sign < 0 && !cfg.withdrawBeforeRedeem) throw err(409, 'withdraw_off', '存进去的券不能取回');
      if (p.status === 'redeemed' || p.status === 'used') throw err(409, 'already_redeemed', '已经兑换，存进去的券不退');
      if (!posInt(b.coupons)) throw err(400, 'bad_amount', '金额和券数都要是正整数');
      if (sign > 0) {
        const room = priceOf(p.id) - depositedOf(p.id);
        if (b.coupons > room) throw err(409, 'over_price', `存的券不能超过开价合计，现在最多还能存 ${room} 张`, { room });
      } else {
        const n = netOf(p.id, sub);
        if (b.coupons > n) throw err(409, 'over_own', `只能取回自己存进去的券，你现在存了 ${n} 张`, { own: n });
      }
      const r = db.prepare('INSERT INTO dq_wish_deposit (pool_id, sub, delta, client_id, created_at) VALUES (?,?,?,?,?)').run(p.id, sub, sign * b.coupons, clientId, iso());
      return { row: db.prepare('SELECT * FROM dq_wish_deposit WHERE id=?').get(Number(r.lastInsertRowid)), replay: false };
    });
  }
  function deposit(sub, poolId, b = {}) {
    const { row, replay } = ledger(sub, poolId, b, 1);
    return { deposit: { id: row.id, coupons: row.delta, createdAt: row.created_at }, pool: view(sub, poolId), replay };
  }
  function withdraw(sub, poolId, b = {}) {
    const { row, replay } = ledger(sub, poolId, b, -1);
    return { withdrawal: { id: row.id, coupons: -row.delta, createdAt: row.created_at }, pool: view(sub, poolId), replay };
  }

  function redeem(sub, poolId) {
    sub = subOf(sub);
    const out = [];
    writeTx(db, () => {
      const { p, role } = access(sub, poolId);
      if (role !== 'wisher') throw err(403, 'only_wisher', '只有许愿人能兑换');
      if (p.status === 'redeemed' || p.status === 'used') return;   // 状态幂等：已兑换直接回现状
      if (p.status !== 'funded') throw err(409, 'not_funded', '还没凑满，暂时不能兑换');
      const price = priceOf(p.id), short = price - depositedOf(p.id);
      if (short > 0) throw err(409, 'not_full', `还差 ${short} 张券才能兑换`, { short });
      const t = iso();
      db.prepare("UPDATE dq_wish_pool SET status='redeemed', redeemed_at=? WHERE id=?").run(t, p.id);
      db.prepare('INSERT INTO dq_wish_card (pool_id, holder_sub, price_coupons, created_at) VALUES (?,?,?,?)').run(p.id, sub, price, t);
      const per = db.prepare('SELECT sponsor_sub, SUM(coupons) AS n FROM dq_wish_sponsorship WHERE pool_id=? GROUP BY sponsor_sub ORDER BY MIN(id)').all(p.id);
      for (const r of per) {
        if (cfg.shareToSponsors) db.prepare('INSERT INTO dq_wish_share (pool_id, sponsor_sub, coupons, created_at) VALUES (?,?,?,?)').run(p.id, r.sponsor_sub, Number(r.n), t);
        out.push({ sub: r.sponsor_sub, ref: `${p.id}:redeemed`, title: `${nameOf(sub)}兑换了心愿卡「${p.name}」${cfg.shareToSponsors ? `，分给你 ${Number(r.n)} 张券（打开 SDGs 兑换中心领取）` : ''}` });
      }
    });
    send(out);
    const { p } = access(sub, poolId);
    return { pool: view(sub, poolId), card: presentCard(db.prepare('SELECT * FROM dq_wish_card WHERE pool_id=?').get(p.id)) };
  }

  const cards = (sub) => ({ items: db.prepare('SELECT * FROM dq_wish_card WHERE holder_sub=? ORDER BY id DESC').all(subOf(sub)).map(presentCard) });

  function useCard(sub, cardId) {
    sub = subOf(sub);
    const out = [];
    const poolId = writeTx(db, () => {
      const c = Number.isSafeInteger(cardId) && cardId > 0 ? db.prepare('SELECT * FROM dq_wish_card WHERE id=? AND holder_sub=?').get(cardId, sub) : null;
      if (!c) throw cardNotFound();
      if (c.status !== 'held') throw err(409, 'card_used', '这张心愿卡已经用过了');
      const p = poolRow(c.pool_id), t = iso();
      db.prepare("UPDATE dq_wish_card SET status='used', used_at=? WHERE id=?").run(t, c.id);
      db.prepare("UPDATE dq_wish_pool SET status='used', used_at=? WHERE id=?").run(t, p.id);
      for (const r of db.prepare('SELECT sponsor_sub, SUM(yen_accepted) AS n FROM dq_wish_sponsorship WHERE pool_id=? GROUP BY sponsor_sub ORDER BY MIN(id)').all(p.id)) {
        out.push({ sub: r.sponsor_sub, ref: `${p.id}:used`, title: `${nameOf(sub)}用了心愿卡「${p.name}」，请兑现你答应的 ${Number(r.n)} 日元` });
      }
      return p.id;
    });
    send(out);
    return { card: presentCard(db.prepare('SELECT * FROM dq_wish_card WHERE id=?').get(cardId)), pool: view(sub, poolId) };
  }

  const pendingShares = (sub) => ({
    items: db.prepare('SELECT s.id, s.pool_id, s.coupons, s.created_at, p.name FROM dq_wish_share s JOIN dq_wish_pool p ON p.id=s.pool_id WHERE s.sponsor_sub=? AND s.acked_at IS NULL ORDER BY s.id').all(subOf(sub))
      .map((r) => ({ id: r.id, poolId: r.pool_id, poolName: r.name, coupons: r.coupons, createdAt: r.created_at })),
  });
  function ackShares(sub, { ids } = {}) {
    sub = subOf(sub);
    const list = Array.isArray(ids) ? ids.filter(posInt) : [];
    return writeTx(db, () => {
      let acked = 0;
      for (const id of list) acked += Number(db.prepare('UPDATE dq_wish_share SET acked_at=? WHERE id=? AND sponsor_sub=? AND acked_at IS NULL').run(iso(), id, sub).changes);
      return { acked };
    });
  }

  return { create, list, get, sponsor, deposit, withdraw, redeem, cards, useCard, pendingShares, ackShares, config: cfg };
}
