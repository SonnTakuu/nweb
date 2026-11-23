import { Worker } from 'node:worker_threads';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { appUrl } from '../app-url.mjs';
import { AppError } from '../errors.mjs';
import { readSoraPhotos } from './read-photos.mjs';
import { buildWriterFacts, createSoraWriter } from './writer.mjs';
import { shortTitleForGroup, titleForGroup } from './groups.mjs';
import { scheduleSora } from './schedule.mjs';

const DAY = 86400000;
// 短窗口无法从头识别常住地。只沿用同一媒体绑定在全量照片中推断的位置。
const HOME_KEY = 'sora.inferredHomes';

async function groupInBackground(photos, options) {
  const worker = new Worker(new URL('./group-worker.mjs', import.meta.url), { workerData: options });
  try {
    async function sendBatches() {
      // 分批复制到工作线程，以免一次结构化克隆整本图库占住请求线程。
      for (let offset = 0; offset < photos.length; offset += 256) {
        worker.postMessage(photos.slice(offset, offset + 256));
        photos.fill(null, offset, offset + 256); // 本轮之后只有工作线程还要用这些元数据。
        await yieldToRequests();
      }
      worker.postMessage(null);
    }
    const [[result]] = await Promise.all([once(worker, 'message'), sendBatches()]);
    return result;
  } finally {
    await worker.terminate();
  }
}

export function createSoraDrafts({ config, media, store, settings, push, log, now = Date.now }) {
  let running = false;
  const enabled = () => config.soraAutoDrafts && media.immich.active();
  const writer = createSoraWriter({ config });
  const writingEnabled = () => config.reco?.soraWritingEnabled && config.soraWriter?.enabled === true;
  function presentCandidate(candidate) {
    if (!candidate.groupId) return candidate;
    const state = store.soraWriting.readCardStatus(candidate.groupId);
    if (!state) return candidate;
    return { ...candidate, summary: state.summary ?? candidate.draft,
      ...(writingEnabled() ? { rephrasesRemaining: state.rephrasesRemaining } : {}) };
  }
  async function rephrase(userId, id) {
    const card = store.candidates.get(userId, id);
    if (!card) throw new AppError(404, 'candidate_not_found', '这张候选卡不存在');
    if (!writingEnabled()) throw new AppError(409, 'sora_disabled', 'Sora 写作未开启');
    const outcome = await writeDraft(card, userId);
    const candidate = store.candidates.get(userId, id);
    if (!candidate) throw new AppError(404, 'candidate_not_found', '这张候选卡不存在');
    return { candidate: presentCandidate(candidate), outcome };
  }
  async function writeDraft({ id, groupId, draftPostId, authorId }, userId = null) {
    const claim = store.soraWriting.reserve({ groupId, draftPostId, userId, dailyLimit: config.reco.soraWritingDailyLimit });
    if (!claim.allowed) {
      if (userId !== null) throw writeError(claim.reason);
      return 'fallback';
    }
    // 首稿默认采用起草人的口吻。主动改写时，只有当前操作者的选择影响措辞。
    const preferences = store.soraPreference.summary(userId ?? authorId);
    const feedback = preferences.byKind[claim.facts.kind] ?? preferences;
    // 按收卡成员的界面语言写；成员没设时 settings 退回实例默认语言。
    const lang = settings.getAll(userId ?? authorId).lang;
    let output = await writer.write({ facts: claim.facts, lang, rephrase: userId !== null, feedback });
    if (output && Buffer.byteLength('# ' + output.title + '\n\n' + output.draft) > store.instance.memoRelated().contentLengthLimit) output = null;
    // 网络调用期间可能发生编辑、发布、收卡或管理员关闭写作。
    const visible = userId === null || Boolean(store.candidates.get(userId, id));
    const result = store.soraWriting.finish({ reservationId: claim.reservationId, userId, candidateId: id, output, discard: !writingEnabled() || !visible });
    if (userId !== null) {
      if (!visible) throw writeError('group_not_found');
      if (!writingEnabled()) throw new AppError(409, 'sora_disabled', 'Sora 写作未开启');
      if (result.reason) throw writeError(result.reason);
    }
    return result.outcome;
  }
  async function runOnce({ full = false } = {}) {
    if (!config.soraAutoDrafts) return { skipped: 'disabled' };
    if (!media.immich.active()) return { skipped: 'no_source' };
    if (running) return { skipped: 'busy' };
    running = true;
    try {
      const until = now();
      // 即使首次启动落在白天，也先完成一次只建索引的全量扫描。
      const initial = !store.soraEvents.initialized();
      full ||= initial;
      const since = full ? null : until - 7 * DAY;
      const timeZone = config.reco?.timeZone || 'Asia/Tokyo';
      const batch = await readSoraPhotos({ store, media, since, until, enabled });
      const counts = { photos: batch.photos.length, groups: 0, drafts: 0, cards: 0, sent: 0, pushFailures: 0 };
      if (!batch.scannedAccounts || !batch.complete || !enabled()) return counts;
      // 平时可以处理可读取的账户。首轮须等所有已绑定账户都成功扫描才封存历史。
      if (initial && batch.scannedAccounts !== batch.bindings.size) return counts;
      const homes = new Map(batch.homes);
      if (!full) {
        for (const entry of store.instanceSettings.get(HOME_KEY)?.value ?? []) {
          const binding = batch.bindings.get(entry.ownerId);
          if (binding?.serverId === entry.serverId && binding.immichUserId === entry.immichUserId && !homes.has(entry.ownerId)) {
            homes.set(entry.ownerId, entry.home);
          }
        }
      }
      const { groups, inferredHomes } = await groupInBackground(batch.photos, {
        now: until, full, since, trustedHomes: homes, includeCopy: false,
      });
      if (full && enabled() && inferredHomes) {
        const cache = [];
        for (const [ownerId, home] of inferredHomes) {
          const binding = batch.bindings.get(Number(ownerId));
          if (binding) cache.push({ ownerId: Number(ownerId), serverId: binding.serverId, immichUserId: binding.immichUserId, home });
        }
        store.instanceSettings.set(HOME_KEY, cache);
      }
      if (!enabled()) return counts;
      counts.groups = groups.length;
      // 短窗口开头可能切在活动中间，等夜间全量识别出完整的组。
      const events = groups.filter(group => full || Date.parse(group.startedAt) >= since + DAY)
        .map(group => indexedEvent(batch.bindings, group));
      const pending = store.soraEvents.index(events, initial, until - 7 * DAY)
        .filter(({ group }) => fresh(group, until))
        .sort((a, b) => b.group.peopleCount - a.group.peopleCount ||
          b.group.uploaderIds.length - a.group.uploaderIds.length ||
          b.group.quality - a.group.quality || b.group.endedAt.localeCompare(a.group.endedAt) || a.id.localeCompare(b.id));
      const newDrafts = [];
      for (const event of pending) {
        if (!enabled()) break;
        if (!fresh(event.group, now())) continue;
        const receipt = saveGroup(store, batch.bindings, event, timeZone);
        if (!receipt) continue;
        if (receipt.created) {
          counts.drafts++;
          newDrafts.push({ authorId: event.group.uploaderIds[0], id: receipt.id, groupId: receipt.groupId, draftPostId: receipt.draftPostId });
        }
        counts.cards += receipt.cards;
        for (const id of receipt.notifyUserIds) {
          // 上一位的投递经过 await；此时草稿可能已经被发布或收起。
          if (!enabled() || !store.candidates.get(id, receipt.id)) continue;
          try {
            const notification = { url: appUrl(config.slugs, 'posts', 'latest') + '#candidate=' + encodeURIComponent(receipt.id), tag: receipt.id };
            const result = await push.notifySora(id, notification);
            if (result.sent > 0) counts.sent++; // 每人一条通知，可同步到其多台设备。
            counts.pushFailures += result.failed || 0;
          } catch {
            // 发送结果未知时不重复发送，继续通知同组其他上传者。
            counts.pushFailures++;
          }
        }
        await yieldToRequests();
      }
      // 所有卡片均已可读后才调用写作服务，慢回复不会推迟其他家庭成员出卡。
      for (const draft of newDrafts) {
        if (!enabled() || !writingEnabled()) break;
        await writeDraft(draft);
      }
      return counts;
    } finally { running = false; }
  }
  return { runOnce, rephrase, presentCandidate, ...scheduleSora(runOnce, log, now) };
}

function writeError(reason) {
  switch (reason) {
    case 'quota_exceeded': return new AppError(429, 'sora_daily_limit', '今天的 Sora 写作次数已用完');
    case 'rephrase_limit': return new AppError(429, 'sora_card_limit', '这张卡今天已经换过三次说法了');
    case 'busy': return new AppError(409, 'sora_busy', 'Sora 正在写这张卡');
    case 'edited_draft': return new AppError(409, 'sora_draft_edited', '家人已经改过这份草稿');
    default: return new AppError(404, 'candidate_not_found', '这张候选卡不存在');
  }
}

function fresh(group, now) {
  const age = now - Date.parse(group.endedAt);
  return age >= 0 && age <= (group.kind === 'trip' ? 7 : 3) * DAY;
}

function indexedEvent(bindings, group) {
  const server = bindings.get(group.uploaderIds[0]).serverId;
  const id = 'sora-' + createHash('sha256').update(JSON.stringify([server, group.id])).digest('base64url');
  const libraryMedia = group.photos.map(photo => {
    const binding = bindings.get(photo.ownerId);
    return { provider: 'immich', id: photo.id, type: 'photo', takenAt: photo.takenAt,
      serverId: binding.serverId, addedBy: photo.ownerId, bindingUserId: binding.immichUserId };
  });
  return { id, group, libraryMedia };
}

function saveGroup(store, bindings, { id, group, libraryMedia }, timeZone) {
  const owners = group.uploaderIds;
  for (const ownerId of owners) {
    const binding = store.immichBindings.get(ownerId);
    const scanned = bindings.get(ownerId);
    if (!binding || binding.status !== 'ok' || !store.users.isFamily(ownerId)
      || binding.serverId !== scanned.serverId || binding.immichUserId !== scanned.immichUserId) return null;
  }
  const participantIds = group.participantIds.filter(member => store.users.isFamily(member));
  const people = [...store.users.getMany(participantIds).values()]
    .filter(member => member.displayName && member.displayName !== member.username)
    .map(member => member.displayName);
  return store.candidates.put(owners[0], {
    id, groupId: id, kind: group.kind, title: shortTitleForGroup(group, { timeZone }), draft: titleForGroup(group, { timeZone }),
    participantIds, uploaderIds: owners, libraryMedia,
    writingFacts: buildWriterFacts(group, { timeZone, people }),
  });
}
