// store 层入口：所有 SQL 都在 src/store/ 里（推送的 push.mjs 例外，见 04 说明文档 §1），路由层不写 SQL。

import { createUsers } from './users.mjs';
import { createCoedit } from './coedit.mjs';
import { createInstance } from './instance.mjs';
import { createAttachments } from './attachments.mjs';
import { createMemos } from './memos.mjs';
import { createFavs } from './favs.mjs';
import { createReactions } from './reactions.mjs';
import { createInbox } from './inbox.mjs';
import { createInstanceSettings } from './instance-settings.mjs';
import { createEmbyBindings } from './emby-binding.mjs';
import { createMediaState } from './media-state.mjs';
import { createPhotoSets } from './photo-sets.mjs';
import { createMemoLocations } from './memo-location.mjs';
import { createGeoStore } from './geo.mjs';
import { createSearch } from './search.mjs';
import { createRelations } from './relations.mjs';
import { createStats } from './stats.mjs';
import { createShortcuts } from './shortcuts.mjs';
import { createTagOps } from './tag-ops.mjs';
import { createSessionStore } from './sessions.mjs';
import { createPats } from './pats.mjs';
import { createWebhookStore } from './webhooks.mjs';
import { createIdps } from './idps.mjs';
import { createNwebInstance } from './nweb-instance.mjs';
import { createVideoStore } from './video.mjs';
import { createMediaRefs } from './media-refs.mjs';
import { createImmichBindings, createPhotoProtect } from './immich-binding.mjs';
import { createBackupStore } from './backup.mjs';
import { createPhotoIntel } from './photo-intel.mjs';
import { createPhotoPending } from './photo-pending.mjs';
import { createPhotoPendingNotifications } from './photo-pending-notifications.mjs';
import { createSoraEvents } from './sora-events.mjs';
import { createCandidates } from './candidates.mjs';
import { createSoraWriting } from './sora-writing.mjs';
import { createSoraPreference } from './sora-preference.mjs';
import { createFamilySharing } from './family-sharing.mjs';
import { createShotClean } from './shot-clean.mjs';
import { createPlayGroups } from './play-groups.mjs';
import { createMemberProfiles } from './member-profile.mjs';

export function createStore({ db, dataDir, now }) {
  const users = createUsers(db);
  const instance = createInstance(db);
  const attachments = createAttachments({ db, dataDir });
  const reactions = createReactions(db);
  const inbox = createInbox(db);
  const locations = createMemoLocations(db); // 动态位置的附加信息（v31，06-定位.md）
  // 第三批：全文索引（v42）、引用关系、统计、快捷筛选、标签批量改写。
  const search = createSearch({ db });
  attachments.hooks.memoFilesChanged = (ids) => search.syncInTx(ids);
  const relations = createRelations({ db });
  const familySharing = createFamilySharing({ db, ...(now ? { now } : {}) });
  const pendingNotifications = createPhotoPendingNotifications({ db, insertSystemInTx: inbox.insertSystemInTx, ...(now ? { now } : {}) });
  const photoPending = createPhotoPending({ db, attachments, notifyOverdue: pendingNotifications.sweep, ...(now ? { now } : {}) });
  const mediaRefs = createMediaRefs(db, photoPending); // 0.6.11：动态里按引用附的图库媒体
  const instanceSettings = createInstanceSettings(db, now ? { now } : {});
  const coedit = createCoedit({ db, users, photoPending, autoAuthor: () => nwebInstance.get().autoParticipantsAuthor, ...(now ? { now } : {}) });
  const soraPreference = createSoraPreference(db, now ? { now } : {});
  const memos = createMemos({ db, instance, attachments, reactions, inbox, users, locations, search, relations, mediaRefs, coedit, soraPreference });
  const stats = createStats({ db, instance });
  const shortcuts = createShortcuts({ db });
  const tagOps = createTagOps({ db, search });
  const sessions = createSessionStore(db);
  const favs = createFavs(db);
  // 媒体来源（03-媒体来源.md）：nweb_ 表，和上面 Memos 结构的表无关。
  const opts = now ? { now } : {};

  const embyBindings = createEmbyBindings(db, opts);
  const mediaState = createMediaState(db, opts);
  const photoSets = createPhotoSets(db, opts); // 刷图套图（v30）
  const geo = createGeoStore(db); // 地点缓存、Geoapify 每日用量（v31）
  // 第四批：个人访问令牌、webhook（user_setting + 投递队列 v43）、SSO 身份提供方（idp 表 + 绑定 v43）、NWeb 自己的实例开关。
  const pats = createPats(db);
  const webhooks = createWebhookStore(db);
  const idps = createIdps(db);
  const nwebInstance = createNwebInstance(instanceSettings);
  const video = createVideoStore(db); // 0.6.11：视频上传 / 截取 / 拍摄
  // Immich 接入（v50）：成员的 Immich 绑定、被动态引用过的照片的保护名单。
  const immichBindings = createImmichBindings(db, opts);
  const photoProtect = createPhotoProtect(db, opts);
  photoPending.hooks.protectInTx = (postId, userId, assetId, serverId, bindingUserId = null) => {
    photoProtect.add('immich', serverId, [{ assetId, ratingUserId: userId, bindingUserId }], { postId, byUserId: userId });
    photoProtect.addRefs('immich', serverId, postId, [assetId]);
  };
  const backup = createBackupStore(db, opts); // BI3 照片备份（v53）
  const photoIntel = createPhotoIntel(db, opts);
  const soraWriting = createSoraWriting(db, { ...opts, memos, coedit, soraPreference });
  // 候选共享草稿复用同一份 memo/coedit 正文与 ACL；不在 candidate store 里复制媒体。
  const candidates = createCandidates(db, { ...opts, memos, coedit, soraWriting, soraPreference });
  const shotClean = createShotClean(db, opts); // I-008 截图/录屏清理
  return { db, shotClean, users, instance, attachments, memos, coedit, favs, reactions, inbox, instanceSettings, embyBindings, mediaState, photoSets, locations, geo,
    search, relations, familySharing, stats, shortcuts, tagOps, sessions, pats, webhooks, idps, nwebInstance, video, mediaRefs, immichBindings, photoProtect, backup, photoIntel, photoPending, soraPreference, soraWriting, candidates, soraEvents: createSoraEvents(db), playGroups: createPlayGroups(db), memberProfiles: createMemberProfiles(db) };
}
