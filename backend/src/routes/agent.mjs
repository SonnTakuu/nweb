// Agent 通道的接口（/api/agent/*）：实现在 vendor 里的 digitaq-core agent/routes（线 D D-N1 起引用，不再留一份）。
// 这里只把 NWEB 的宿主依赖按 core 的参数传入；路径、消息体不变。
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { agentRoutes as coreAgentRoutes, tokenMatches } from '../../vendor/digitaq-core/src/agent/routes.mjs';
import { parseRange, safeContentType } from './files.mjs';
import { isInlineType } from '../store/filetype.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';
import { POLL_MAX_SEC } from '../chat/agent.mjs';

export * from '../../vendor/digitaq-core/src/agent/routes.mjs';

// reco.mjs 在用：恒定时间，每个令牌都比一遍。
export function anyTokenMatches(header, tokens) {
  let ok = false;
  for (const t of tokens) ok = tokenMatches(header, t) || ok;
  return ok;
}

export function agentRoutes(deps) {
  const { config, workAccess = null, chatModule } = deps;
  const pmBot = () => (workAccess?.enabled() && chatModule.extraBots?.has(workAccess.pmBot()) ? workAccess.pmBot() : null);
  return coreAgentRoutes({
    Hono, bodyLimit,
    chat: deps.chat, chatStore: deps.chatStore, chatModule,
    tokens: () => config.chat?.agentTokens ?? [],
    files: { parseRange, safeContentType, isInlineType },
    limits: { createLimiter, clientAddr },
    trustProxy: config.trustProxy,
    now: deps.now,
    pollMaxSec: POLL_MAX_SEC,
    extraBot: {
      on: () => pmBot() !== null && workAccess.anyTokens('pm'),
      bot: pmBot,
      match: (header) => workAccess.matchToken('pm', header).ok,
    },
  });
}
