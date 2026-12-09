// 推送通知的后端小字典（01-架构.md「推送」）。只有推送标题和「不显示预览」时的通用句；界面文字仍然全在前端字典。
// 发送时按**接收者**的 lang 取词；缺词回退到 en。
//
// 占位：
//   {sender}            发送者的显示名（没有就用 someone）
//   {chat}              群聊名（只在显示预览时用）
//   {svc.chat} {svc.posts} {svc.photos}  服务名：取 NWEB_SVC_CHAT / NWEB_SVC_POSTS（和 /api/config 同一套解析），没设就用下面 svc 里的默认名
//
// 每个推送项目（push-kinds.mjs 的 dict 键）：
//   title       显示预览时的标题（正文是消息/动态原文的开头）
//   titleGroup  （仅 chat.member）群聊时的标题
//   hidden      不显示预览时的正文；标题此时是服务名。只允许带 {sender}，不带任何内容。
//   name        （仅 chat.assistant）家庭助手的默认名（NWEB_ASSISTANT_NAME 没设时当发送者名）
// image / voice / file：聊天里图片、语音、文件消息在通知正文里的占位（显示预览时）。
// liveLocationStarted：（0.6.5）有人在会话里开始共享实时位置时的推送正文（不含坐标，05-聊天.md §25.6）。
// invisible：（0.6.5）带「隐形墨水」效果的聊天消息在通知正文里的占位（不带原文，05-聊天.md §24.4）。

export const PUSH_DICT = Object.freeze({
  en: {
    svc: { chat: 'Chat', posts: 'Posts', photos: 'Photos', videos: 'Videos' },
    someone: 'Someone',
    attachment: '[Attachment]',
    image: '[Photo]',
    voice: '[Voice message]',
    file: '[File]',
    invisible: 'Sent with Invisible Ink',
    liveLocationStarted: 'Started sharing live location',
    'chat.member': { title: '{sender}', titleGroup: '{sender} · {chat}', hidden: 'New message from {sender}' },
    'collab.card': { title: 'Cards', hidden: 'You have a new card' },
    'chat.notify': { title: 'Workspace notice', hidden: 'You have a new notice' },
    'chat.assistant': { title: '{sender}', hidden: '{sender} replied to you', name: 'Home Assistant' },
    'posts.new': { title: '{sender} posted in {svc.posts}', hidden: '{sender} posted something new' },
    'posts.comment': { title: '{sender} commented on your post', hidden: '{sender} commented on your post' },
    'posts.mention': { title: '{sender} mentioned you', hidden: '{sender} mentioned you' },
    'posts.reaction': { title: '{sender} reacted to your post', hidden: '{sender} reacted to your post' },
    'posts.coedit': { title: '{sender} edited a post', hidden: '{sender} edited a post' },
    'photos.album.invite': { title: '{sender} invited you to an album', hidden: '{sender} invited you to a shared album' },
    'photos.album.new': { title: 'New photos in a shared album', hidden: 'A shared album has new photos' },
    'videos.group': { title: '{sender} added you to a watch group', hidden: '{sender} added you to a watch group' },
    'sora.candidate': { title: 'Sora', hidden: 'Sora put together a post. Share it?' },
    test: { title: 'Test notification', hidden: 'Notifications are working on this device.' },
  },
  zh: {
    svc: { chat: '聊天', posts: '动态', photos: '照片', videos: '视频' },
    someone: '有人',
    attachment: '[附件]',
    image: '[图片]',
    voice: '[语音]',
    file: '[文件]',
    invisible: '（隐形墨水消息）',
    liveLocationStarted: '开始共享实时位置',
    'chat.member': { title: '{sender}', titleGroup: '{sender} · {chat}', hidden: '{sender} 给你发了一条消息' },
    'collab.card': { title: '协作卡片', hidden: '你有新的协作卡片' },
    'chat.notify': { title: 'Workspace 通知', hidden: '你有一条新通知' },
    'chat.assistant': { title: '{sender}', hidden: '{sender} 回复了你', name: '家庭助手' },
    'posts.new': { title: '{sender} 在{svc.posts}发了新内容', hidden: '{sender} 发了新内容' },
    'posts.comment': { title: '{sender} 评论了你的动态', hidden: '{sender} 评论了你的动态' },
    'posts.mention': { title: '{sender} 提到了你', hidden: '{sender} 提到了你' },
    'posts.reaction': { title: '{sender} 回应了你的动态', hidden: '{sender} 回应了你的动态' },
    'posts.coedit': { title: '{sender} 编辑了动态', hidden: '{sender} 编辑了动态' },
    'photos.album.invite': { title: '{sender} 邀请你加入共享相册', hidden: '{sender} 邀请你加入了一个共享相册' },
    'photos.album.new': { title: '共享相册有新照片', hidden: '共享相册里有新照片' },
    'videos.group': { title: '{sender} 把你加进了播放小组', hidden: '{sender} 把你加进了播放小组' },
    'sora.candidate': { title: 'Sora', hidden: 'Sora 整理好了一条动态，要发吗？' },
    test: { title: '测试通知', hidden: '这台设备已经能收到推送了。' },
  },
  ja: {
    svc: { chat: 'チャット', posts: '投稿', photos: '写真', videos: 'ビデオ' },
    someone: 'だれか',
    attachment: '[添付ファイル]',
    image: '[写真]',
    voice: '[ボイスメッセージ]',
    file: '[ファイル]',
    invisible: '（見えないインクのメッセージ）',
    liveLocationStarted: 'リアルタイムの位置情報の共有を開始しました',
    'chat.member': { title: '{sender}', titleGroup: '{sender} · {chat}', hidden: '{sender}さんからメッセージが届きました' },
    'collab.card': { title: 'カード', hidden: '新しいカードがあります' },
    'chat.notify': { title: 'ワークスペースのお知らせ', hidden: '新しいお知らせがあります' },
    'chat.assistant': { title: '{sender}', hidden: '{sender}から返信がありました', name: 'ホームアシスタント' },
    'posts.new': { title: '{sender}さんが{svc.posts}に投稿しました', hidden: '{sender}さんが新しく投稿しました' },
    'posts.comment': { title: '{sender}さんがあなたの投稿にコメントしました', hidden: '{sender}さんがあなたの投稿にコメントしました' },
    'posts.mention': { title: '{sender}さんがあなたをメンションしました', hidden: '{sender}さんがあなたをメンションしました' },
    'posts.reaction': { title: '{sender}さんがあなたの投稿にリアクションしました', hidden: '{sender}さんがあなたの投稿にリアクションしました' },
    'posts.coedit': { title: '{sender}さんが投稿を編集しました', hidden: '{sender}さんが投稿を編集しました' },
    'photos.album.invite': { title: '{sender}さんが共有アルバムに招待しました', hidden: '{sender}さんが共有アルバムに招待しました' },
    'photos.album.new': { title: '共有アルバムに新しい写真があります', hidden: '共有アルバムに新しい写真があります' },
    'videos.group': { title: '{sender}さんが視聴グループに追加しました', hidden: '{sender}さんが視聴グループに追加しました' },
    'sora.candidate': { title: 'Sora', hidden: 'Soraが投稿の下書きをまとめました。投稿しますか？' },
    test: { title: 'テスト通知', hidden: 'このデバイスで通知を受け取れます。' },
  },
});

const FALLBACK = 'en';

// 取词：pushText('zh', 'posts.new', 'title')；pushText('zh', 'svc', 'posts')；pushText('zh', 'someone')。
// lang 缺词回退 en；再缺返回键名（开发时一眼能看出漏词）。
export function pushText(lang, entry, field) {
  for (const l of [lang, FALLBACK]) {
    const e = PUSH_DICT[l]?.[entry];
    const v = field === undefined ? e : e?.[field];
    if (typeof v === 'string') return v;
  }
  return field === undefined ? entry : `${entry}.${field}`;
}

// 代入占位。vars 里没有的占位原样留着；代入的值本身不再被当成占位（服务名在 config 里已禁止 { }，名字这里也先去掉）。
export function fill(template, vars) {
  return template.replace(/\{(sender|chat|svc\.chat|svc\.posts|svc\.photos)\}/g, (m, k) => (vars[k] ?? m));
}
