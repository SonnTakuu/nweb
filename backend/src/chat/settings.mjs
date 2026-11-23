// 聊天的每用户设置（进 settings.mjs 的设置登记表；05-聊天.md §10.2）。对照前端原型的本机设置项：
//   chat.voice_autoplay ↔ chatauto  连续播放：一条语音播完自动播下一条没听过的。默认开
//   chat.enter_send     ↔ chatenter 回车键：send = 回车发送（Shift+回车换行）/ newline = 回车换行（点按钮发送）。默认 send
//   chat.notify_mute    通知会话静音（不推送 chat.notify；会话照常有未读）。通知会话的「静音」开关就是它，默认关
//   chat.effects        （0.6.5）消息效果：关掉后前端不自动播放收到的气泡 / 全屏效果（05-聊天.md §24.5；后端只存开关）。默认开
// 推送三项（push.chat.member / notify / assistant）在 push-kinds.mjs，已经在登记表里。

export const CHAT_SETTINGS = Object.freeze({
  'chat.voice_autoplay': { default: () => true, check: (v) => (typeof v === 'boolean' ? null : '「连续播放」只能是开（true）或关（false）') },
  'chat.enter_send': { default: () => 'send', check: (v) => (['send', 'newline'].includes(v) ? null : '回车键只能是 send（发送）或 newline（换行）') },
  'chat.notify_mute': { default: () => false, check: (v) => (typeof v === 'boolean' ? null : '通知静音只能是开（true）或关（false）') },
  'chat.effects': { default: () => true, check: (v) => (typeof v === 'boolean' ? null : '「消息效果」只能是开（true）或关（false）') },
});
