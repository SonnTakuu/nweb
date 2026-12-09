// 聊天模块的装配（server.mjs 的 createApp 调用）：store、实时通道、桥、业务服务。
// 可注入（单测）：assistant / stt / tts（直接给桥对象）、fetchImpl（http 桥用的 fetch）、notifyReplyHandler、hubOpts、agentOpts、now。
// liveOpts（0.6.5）：实时定位共享的 { sweepMs }。
// workAccess（docs/18b）：项目功能的开关与权限（work/access.mjs）。config.work.pm 设了且给了它，才多一个 bot（PM）和它自己的 Agent 通道。
// sttOpts（0.6.2）：转写服务出站的 { resolve, connect }（outbound.mjs；单测注入假的，不出网）与队列参数 { backoffMs, maxRetries }。

import { createChatStore } from '../store/chat.mjs';
import { createHub } from './hub.mjs';
import { createChat } from './service.mjs';
import { createAssistantBridge, createSttBridge, createTtsBridge } from './bridges.mjs';
import { DEFAULT_CHAT_CONFIG } from './config.mjs';
import { createAgentStore } from '../store/chat-agent.mjs';
import { createAgentChannel } from './agent.mjs';
import { createOutbound } from '../outbound.mjs';
import { createLiveStore } from '../store/chat-live.mjs';
import { createActivity } from './activity.mjs';
import { createMediationStore } from '../store/chat-mediation.mjs';

export function createChatModule({ config, db, store, settings, push, imaging, log = () => {}, now = Date.now, assistant, stt, tts, fetchImpl, notifyReplyHandler, hubOpts = {}, agentOpts = {}, sttOpts = {}, liveOpts = {}, mediationOpts = {}, userAgent = 'NWeb', workAccess = null }) {
  const cfgNow = () => config.chat ?? DEFAULT_CHAT_CONFIG; // 0.6.6：聊天配置是实例设置，运行中可改；reconfigure() 在变更后重建桥
  const chatStore = createChatStore({ db, dataDir: config.dataDir, now });
  const hub = createHub({ now, log, checkAlive: (userId, sessionHash) => (sessionHash ? chatStore.sessionAlive(sessionHash, userId) : true), ...hubOpts });
  const buildBridges = () => {
    const chatConfig = cfgNow();
    return {
      assistant: createAssistantBridge(chatConfig, { fetchImpl, log, override: assistant }),
      stt: createSttBridge(chatConfig, { override: stt, outbound: sttOutbound(config, chatConfig, sttOpts, userAgent) }),
      tts: createTtsBridge(chatConfig, { fetchImpl, override: tts }),
    };
  };
  const bridges = buildBridges();
  // Agent 通道：只有 assistantBridge=channel 时有（bot = assistantAgent）。agent 名不变就沿用同一个通道对象（排队的更新和在线状态不丢）。
  const agentStore = createAgentStore({ db, now });
  const buildChannel = () => {
    const chatConfig = cfgNow();
    return chatConfig.assistant.bridge === 'channel' && !assistant
      ? createAgentChannel({ agentStore, bot: chatConfig.assistant.agent, now, log, ...(agentOpts.onlineMs ? { onlineMs: agentOpts.onlineMs } : {}) })
      : null;
  };
  let channel = buildChannel();
  const sttQueue = { ...(sttOpts.backoffMs ? { backoffMs: sttOpts.backoffMs } : {}), ...(sttOpts.maxRetries !== undefined ? { maxRetries: sttOpts.maxRetries } : {}) };
  // 实时定位共享（0.6.5，05 §25）：liveOpts.sweepMs（单测设 0 = 不开定时器，直接调 chat.live.sweep()）。
  const liveStore = createLiveStore({ db, now });
  // 中间人模式（T-372）：mediationOpts.sweepMs（单测设 0 = 不开定时器，直接调 chat.mediation.sweep()）。
  const mediationStore = createMediationStore({ db, now });
  // 多 bot（docs/18b）：主助手之外的 bot。现在只有 PM（项目会话）：它的通道只看环境变量（改了要重启），不随实例设置重建。
  // 每个 bot 一个独立的通道（各自的更新队列、长轮询、在线状态；agentStore 按 bot 标识分开存）。
  const extraBots = new Map();
  const pmCfg = config.work?.pm ?? null;
  if (pmCfg && workAccess) {
    extraBots.set(pmCfg.agent, Object.freeze({
      id: pmCfg.agent, kind: 'project', names: pmCfg.names, maxConversations: pmCfg.maxConversations,
      channel: createAgentChannel({ agentStore, bot: pmCfg.agent, now, log, ...(agentOpts.onlineMs ? { onlineMs: agentOpts.onlineMs } : {}) }),
      allowed: (userId) => workAccess.allowed(userId),
    }));
  }
  // 助手的「处理过程」（T-070）：适配器报的工具步骤，只给会话主人看，不是消息。
  const activity = createActivity({ db, hub, now, members: (convId) => chatStore.members(convId).map((m) => m.user_id) });
  const chat = createChat({ config, store, chatStore, settings, push, imaging, hub, ...bridges, now, log, notifyReplyHandler, channel, agentStore, sttQueue, liveStore, liveOpts, mediationStore, mediationOpts, extraBots, activity });
  const mod = {
    chat, chatStore, hub, chatBridges: bridges,
    get agentChannel() { return channel; },
    extraBots,
    // 某个 bot 的通道：null / 主助手的标识 = 主通道；第二个 bot = 它自己的。
    channelFor: (bot) => (bot === null || bot === undefined ? channel : extraBots.get(bot)?.channel ?? null),
    closeAll() { channel?.close(); for (const b of extraBots.values()) b.channel.close(); },
    // 设置变更后（admin 改了助手 / 语音相关设置）：重建桥，Agent 通道开关或 agent 名变了才换通道；转写队列不重建（它转发到当前桥）。
    reconfigure() {
      const next = buildBridges();
      Object.assign(bridges, next);
      const want = buildChannel();
      if (want && channel && want.bot === channel.bot) { /* 沿用 */ } else { channel?.close(); channel = want; }
      chat.setBridges({ ...next, channel });
    },
  };
  return mod;
}

// 转写服务的出站客户端：同 webhook / SSO 的出站模块，但这个地址是管理员在 env 里配的内网地址——总是允许 http（不看 NWEB_OUTBOUND_HTTP），
// 请求时 allowPrivate（私网可以；回环、0.0.0.0、链路本地 / 云元数据、组播、localhost、和 NWEB_PUBLIC_ORIGIN 同主机仍拒绝）。
function sttOutbound(config, chatConfig, sttOpts, userAgent) {
  if (chatConfig.stt?.bridge !== 'http') return null;
  const selfHost = config.publicOrigin ? new URL(config.publicOrigin).hostname.replace(/^\[|\]$/g, '') : null;
  return createOutbound({ selfHosts: selfHost ? [selfHost] : [], allowHttp: true, userAgent, ...(sttOpts.resolve ? { resolve: sttOpts.resolve } : {}), ...(sttOpts.connect ? { connect: sttOpts.connect } : {}) });
}
