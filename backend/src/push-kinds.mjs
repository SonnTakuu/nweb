// 推送项目登记表（01-架构.md「推送」）。加一种推送只在这里加一行，再在 push-dict.mjs 三种语言里补词。
//
// 每一行：
//   setting   每用户设置的键（进 settings.mjs 的设置登记表，布尔，默认 true）；null 表示不受用户设置控制（只有测试通知）
//   svc       服务名占位用哪个服务（chat / posts）：preview 关闭时标题就是这个服务名
//   ttl       推送服务替我们保留多久（秒）：设备离线超过这个时间就不再送达
//   urgency   Web Push 的 Urgency 头（very-low | low | normal | high）
//   dict      push-dict.mjs 里的词条键
//   ui        前端设置页这一轮有没有这一项（false = 登记了、后端会按它判断，但设置页还没放出来）
//
// kind 就是设置键去掉 `push.` 前缀；notify(userId, kind, event) 用它。

const DAY = 24 * 3600;

export const PUSH_KINDS = Object.freeze({
  'collab.card': { setting: 'push.collab.card', svc: 'chat', ttl: DAY, urgency: 'high', dict: 'collab.card', ui: true },
  'chat.member': { setting: 'push.chat.member', svc: 'chat', ttl: DAY, urgency: 'high', dict: 'chat.member', ui: true },
  'chat.notify': { setting: 'push.chat.notify', svc: 'chat', ttl: DAY, urgency: 'high', dict: 'chat.notify', ui: true },
  'chat.assistant': { setting: 'push.chat.assistant', svc: 'chat', ttl: DAY, urgency: 'high', dict: 'chat.assistant', ui: true },
  'posts.new': { setting: 'push.posts.new', svc: 'posts', ttl: 3 * DAY, urgency: 'normal', dict: 'posts.new', ui: true },
  'posts.comment': { setting: 'push.posts.comment', svc: 'posts', ttl: 3 * DAY, urgency: 'normal', dict: 'posts.comment', ui: true },
  'posts.mention': { setting: 'push.posts.mention', svc: 'posts', ttl: 3 * DAY, urgency: 'normal', dict: 'posts.mention', ui: true },
  // 有人对我的动态（或评论）做了回应（reaction，第二批上线）。设置键默认开；同一人对同一条 10 分钟内只推一次（push.mjs reactionAdded）。
  'posts.reaction': { setting: 'push.posts.reaction', svc: 'posts', ttl: 3 * DAY, urgency: 'normal', dict: 'posts.reaction', ui: true },
  'posts.coedit': { setting: 'push.posts.coedit', svc: 'posts', ttl: 3 * DAY, urgency: 'normal', dict: 'posts.coedit', ui: true },
  // 线 2：Immich 共享相册——被邀请进相册、相册里别人加了新照片。设置键默认开；站内收件箱（NWEB_SYSTEM）同样受这两个开关控制。
  'photos.album.invite': { setting: 'push.photos.album.invite', svc: 'photos', ttl: 3 * DAY, urgency: 'normal', dict: 'photos.album.invite', ui: true },
  'photos.album.new': { setting: 'push.photos.album.new', svc: 'photos', ttl: 3 * DAY, urgency: 'normal', dict: 'photos.album.new', ui: true },
  // T-119：被别人加进某部剧（电影）的播放小组。站内收件箱另写一条（NWEB_SYSTEM playgroup_added；被移出只进收件箱、不推送）。
  'videos.group': { setting: 'push.videos.group', svc: 'videos', ttl: 3 * DAY, urgency: 'normal', dict: 'videos.group', ui: false },
  // T-056：Sora 整理好一张可发布的动态时，仍走统一的普通通知发送器。
  // 原生设备可以用登记时的 soraEnabled 覆盖这个账号级开关；网页和旧原生登记回退账号设置。
  // Sora uses /api/settings/notifications.sora, not a second push.* setting.
  'sora.candidate': { setting: null, svc: 'posts', ttl: DAY, urgency: 'high', dict: 'sora.candidate', ui: false },
  // 测试通知（POST /api/push/test）：不受用户设置控制。
  test: { setting: null, svc: null, ttl: 3600, urgency: 'high', dict: 'test', ui: false },
});

// 「通知里显示内容预览」：关掉后标题只是服务名，正文是字典里的通用句（最多带发送者的名字）。
export const PREVIEW_SETTING = 'push.preview';

// 所有推送相关的每用户设置键（settings.mjs 用它登记）。
export const PUSH_SETTING_KEYS = Object.freeze([
  ...Object.values(PUSH_KINDS).map((k) => k.setting).filter(Boolean),
  PREVIEW_SETTING,
]);

