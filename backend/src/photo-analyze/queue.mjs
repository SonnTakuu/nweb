import { writeTx } from '../db.mjs';
import { createPhotoAnalyzerClient } from './analyzer-client.mjs';

const HOUR = 3_600_000;
const SCAN_INTERVAL = 300_000;
const SLOT_PREFIX = 'photoai.mac.dispatch:';
const slot = ms => SLOT_PREFIX + String(Math.max(0, Math.floor(ms))).padStart(16, '0');

// 只记派发时间和同一毫秒的派发数。滚动窗口包含失败的调用，重启也不会退回额度。
function quota(db, now) {
  const count = db.prepare('SELECT COALESCE(SUM(CAST(value AS INTEGER)), 0) AS n FROM nweb_meta WHERE key > ? AND key < ?');
  const trim = db.prepare('DELETE FROM nweb_meta WHERE key >= ? AND key <= ?');
  const add = db.prepare('INSERT INTO nweb_meta(key,value) VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1');
  const used = time => count.get(slot(time - HOUR), SLOT_PREFIX + '~').n;
  return {
    remaining(limit) { return limit ? Math.max(0, limit - used(now())) : Infinity; },
    reserve(limit) {
      return writeTx(db, () => {
        const time = now();
        trim.run(SLOT_PREFIX, slot(time - HOUR));
        if (limit && used(time) >= limit) return false;
        add.run(slot(time));
        return true;
      });
    },
  };
}

export function createPhotoAnalyzeQueue({ store, media, config, now = Date.now, fetchImpl = fetch,
  analyzerFactory = createPhotoAnalyzerClient, scanIntervalMs = SCAN_INTERVAL } = {}) {
  const allowance = quota(store.db, now);
  const libraries = new Map();
  const jobs = [];
  let timer, currentScan, stopped = false, offlineUntil = 0;
  let done = 0, skipped = 0, running = 0;
  const settings = () => config.photoai ?? {};
  const eligible = (userId, id) => store.photoIntel.missingIntel(userId, [id]).length === 1;
  const sameBinding = job => {
    const b = store.immichBindings.get(job.userId);
    const user = store.users.getById(job.userId);
    return user && !user.disabled && b?.status === 'ok' && b.serverId === job.serverId && b.immichUserId === job.ownerId && media.immich.active();
  };

  // 每轮每个绑定最多读一页；积压先处理完才继续翻页。不同用户交错入队。
  async function discover() {
    const pages = [];
    const activeKeys = new Set();
    for (const b of store.immichBindings.all()) {
      const user = store.users.getById(b.userId);
      if (b.status !== 'ok' || !user || user.disabled) continue;
      const key = JSON.stringify([b.userId, b.serverId, b.immichUserId]);
      activeKeys.add(key);
      try {
        const { items, nextCursor } = await media.immich.analysisAssetsPage(b.userId, libraries.get(key));
        libraries.set(key, nextCursor || undefined);
        pages.push(store.photoIntel.missingIntel(b.userId, items.map(item => item.id)).map(id => ({
          userId: b.userId, serverId: b.serverId, ownerId: b.immichUserId, id,
        })));
      } catch {
        // 游标可能随图库变动失效。下一轮从头开始，其他账号仍能处理。
        libraries.delete(key);
      }
    }
    for (const key of libraries.keys()) if (!activeKeys.has(key)) libraries.delete(key);
    const length = Math.max(0, ...pages.map(page => page.length));
    for (let i = 0; i < length; i++) for (const page of pages) if (page[i]) jobs.push(page[i]);
  }

  function stillEnabled(url) {
    const s = settings();
    return !stopped && s.macAnalyzeEnabled && s.macAnalyzeUrl === url;
  }

  async function dispatch(job, url, client) {
    running++;
    try {
      if (!sameBinding(job) || !eligible(job.userId, job.id)) { skipped++; return; }
      const { meta, bytes, contentType } = await media.immich.analysisImage(job.userId, job.id);
      if (!sameBinding(job) || !eligible(job.userId, job.id)) { skipped++; return; }
      if (!stillEnabled(url) || !allowance.reserve(settings().macAnalyzeHourlyLimit)) { jobs.push(job); return; }
      const localId = 'asset:' + job.id;
      const item = await client.analyze(bytes, { ...meta, localId, contentType });
      if (!stillEnabled(url) || !sameBinding(job) || !eligible(job.userId, job.id)) { skipped++; return; }
      const saved = store.photoIntel.putAssetIntel(job.userId, job.id, { ...item, localId, src: 'mac', examPx: 1024 });
      if (saved.state === 'written') done++;
      else skipped++;
    } catch (err) {
      // 单张不可读取/不可解码，留给下一轮图库扫描；服务不可用则整队暂停。
      if (['not_found','media_not_found','media_too_large','invalid','bad_response'].includes(err?.code) ||
          [400, 404, 413, 415, 422].includes(err?.status)) { skipped++; return; }
      jobs.push(job);
      offlineUntil = now() + scanIntervalMs;
    } finally {
      running--;
    }
  }

  async function run() {
    const s = settings(), url = s.macAnalyzeUrl;
    if (!stillEnabled(url) || !url || now() < offlineUntil || !media.immich.active() || !allowance.remaining(s.macAnalyzeHourlyLimit)) return;
    if (!jobs.length) await discover();
    if (!jobs.length || !stillEnabled(url)) return;
    let client;
    try {
      client = analyzerFactory({ url, fetchImpl });
      await client.health();
    } catch {
      offlineUntil = now() + scanIntervalMs;
      return;
    }
    offlineUntil = 0;
    while (jobs.length && stillEnabled(url) && now() >= offlineUntil) {
      const cfg = settings();
      const capacity = Math.min(cfg.macAnalyzeConcurrency ?? 1, allowance.remaining(cfg.macAnalyzeHourlyLimit));
      if (capacity < 1) break;
      await Promise.all(jobs.splice(0, capacity).map(job => dispatch(job, url, client)));
    }
  }

  function status() {
    const s = settings();
    return { enabled: !!s.macAnalyzeEnabled, serviceConfigured: !!s.macAnalyzeUrl,
      concurrency: s.macAnalyzeConcurrency ?? 1, hourlyLimit: s.macAnalyzeHourlyLimit ?? 60,
      counts: { queued: jobs.length, running, done, skipped }, offlineUntil: offlineUntil > now() ? new Date(offlineUntil).toISOString() : null };
  }
  function scan() {
    if (!currentScan) currentScan = run().then(status).finally(() => { currentScan = null; });
    return currentScan;
  }
  function start() {
    if (timer) return;
    stopped = false;
    const tick = () => { void scan().catch(() => {}); };
    timer = setInterval(tick, scanIntervalMs);
    timer.unref?.();
    tick();
  }
  function stop() { stopped = true; clearInterval(timer); timer = null; }
  return { start, stop, scan, status, idle: () => currentScan ?? Promise.resolve() };
}
