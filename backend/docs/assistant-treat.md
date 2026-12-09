# 助手要猫条（T-360）

素材库 `ui.treat-request`、`token.icon.fish`（提交 43b9b3b、4926192；Sora App 同一份）。**人设不在这里**：什么时候要、怎么说，只看人设正本 `home/profiles/sora/SOUL.md`「要猫条」一节。

## 约定
- 助手（TYDD 里显示名 Sora，全名 DigiSora）把大活外派、自己等结果时，那句话末尾写 `〔要猫条〕`（`/api/agent/send` 的 text、`PATCH` 流式文字、http 桥的回复、回调接口都认）。
- 服务端去掉标记，把这条存成要猫条消息（`meta.treat = {fed}`），只有助手会话里助手的文字消息才算。
- 每件活最多一条：自上一条本人发言以来这个会话已经有一条要猫条，后面的只去标记、不算要猫条。
- 适配器要把收到的 `message` 更新里 `conversation.treat.rule`（文字）放进每轮提示里；`treat.mark` 是标记本身。Telegram 等没有按钮的地方不加标记。

## 用户侧
- 消息视图多一项 `treat: {fed, done}`：`fed` 喂过没有；`done` 是这条之后助手又说过正经话（结果已交）。
- `POST /api/chat/conversations/:cid/messages/:mid/treat`（无请求体）→ `{message, messages}`；`messages` 里是助手的一句开心回复（已喂过再点只返回消息、不再回一句）。
- 喂不喂都不交给助手、不影响它做事和交结果，不涉及钱或积分。开心回复：喂的时候结果没交「咪呜！好吃～（眯眼，咕噜咕噜）结果一回来本喵就告诉你。」，结果已交「咪呜！好吃～（眯眼，咕噜咕噜）」。
