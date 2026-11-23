// 事件索引只保留时间、类型、照片数和代表照片引用。首轮所见的组只供回忆使用。
import { writeTx } from '../db.mjs';

const BASELINE_KEY = 'sora.initialFullScan';

export function createSoraEvents(db) {
  const baseline = db.prepare('SELECT 1 FROM nweb_meta WHERE key=?');
  const record = db.prepare(`INSERT INTO nweb_sora_event
    (group_id,kind,started_at,ended_at,photo_count,photos_json,baseline)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(group_id) DO UPDATE SET kind=excluded.kind,started_at=excluded.started_at,
      ended_at=excluded.ended_at,photo_count=excluded.photo_count,photos_json=excluded.photos_json,
      baseline=max(nweb_sora_event.baseline,excluded.baseline)
    RETURNING baseline`);
  const initialized = () => Boolean(baseline.get(BASELINE_KEY));

  function index(events, initial, since) {
    return writeTx(db, () => {
      // 补传更早的一张会改变分组锚点。用新鲜窗口内的原始代表照片认回首轮事件。
      const baselinePhotos = new Set();
      const photoKey = photo => JSON.stringify([photo.serverId, photo.bindingUserId, photo.id]);
      if (!initial) {
        const rows = db.prepare('SELECT photos_json FROM nweb_sora_event WHERE baseline=1 AND ended_at>=?').all(since);
        for (const row of rows) {
          for (const photo of JSON.parse(row.photos_json)) baselinePhotos.add(photoKey(photo));
        }
      }
      const eligible = [];
      for (const event of events) {
        const { group, id, libraryMedia } = event;
        const historical = initial || libraryMedia.some(photo => baselinePhotos.has(photoKey(photo)));
        const row = record.get(id, group.kind, Date.parse(group.startedAt), Date.parse(group.endedAt),
          group.photoCount, JSON.stringify(libraryMedia), Number(historical));
        if (!row.baseline) eligible.push(event);
      }
      if (initial) {
        // v70 的旧共享卡没有类型；保留用户已点的「不发」及其原处理时间。
        db.prepare(`UPDATE nweb_candidate AS c SET kind=e.kind FROM nweb_sora_event AS e
          WHERE c.kind IS NULL AND c.group_id=e.group_id`).run();
        db.prepare('INSERT OR IGNORE INTO nweb_meta (key,value) VALUES (?,?)').run(BASELINE_KEY, '1');
      }
      return eligible;
    });
  }

  return { initialized, index };
}
