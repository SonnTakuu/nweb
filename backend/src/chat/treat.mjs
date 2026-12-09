// T-360 要猫条（产品决定；素材库 ui.treat-request、token.icon.fish，提交 43b9b3b / 4926192）：
// 助手（TYDD 里叫 Sora，全名 DigiSora）把大活外派、自己等结果时，找本人要一根猫条，逗趣用。
// 约定与 Sora App 一字不差（人设正本 home/profiles/sora/SOUL.md「要猫条」一节，不在这里另写人设）：要猫条那句话末尾写 〔要猫条〕，
// 服务端把标记去掉，把这条存成「要猫条消息」（meta.treat），界面画成气泡＋进度一行＋「喂猫条」圆钮。
// 喂不喂只是逗趣：不交给助手、不影响它做事和交结果；不涉及钱或积分；每件活（两次本人发言之间）最多一条。
export const TREAT_MARK = '〔要猫条〕';
const MARK = '[ \\t]*[〔［\\[]\\s*要猫条\\s*[〕］\\]][ \\t]*';

/** 去掉标记：{ text, mark } —— mark 为真表示这句话末尾带了要猫条标记 */
export function splitTreat(text) {
  const s = String(text ?? '');
  if (!new RegExp(MARK).test(s)) return { text: s, mark: false };
  return { text: s.replace(new RegExp(MARK, 'g'), '').replace(/\n{3,}/g, '\n\n').trim(), mark: true };
}

// 喂了之后的开心反应（与 Sora App 同一句；喂与不喂对干活没有任何不同，不说「有力气了」）
export const TREAT_THANKS = '咪呜！好吃～（眯眼，咕噜咕噜）结果一回来本喵就告诉你。';
export const TREAT_THANKS_LATE = '咪呜！好吃～（眯眼，咕噜咕噜）';   // 结果已经交了才喂：不再说「结果一回来」

// 适配器要加进每轮提示里的规矩（NWEB 只管画法；何时要、怎么说在人设正本里）
export const TREAT_RULE = [
  `你把一件大活外派给子助手或协作团队、自己在等结果时，可以按人设「要猫条」一节找本人要一根猫条：那句话照常说，末尾写 ${TREAT_MARK}（App 会把它画成「喂猫条」按钮，标记本身不显示）。`,
  '同一件活只要一次；平常的问答、小事、涉及钱或删东西、本人着急或说「正经点」时都不要。喂不喂都照常做完、交结果。',
].join('\n');

// meta.treat → 对外视图；没有 → null
export const treatView = (stored) => (stored && typeof stored === 'object' && !Array.isArray(stored) ? { fed: stored.fed === true } : null);
