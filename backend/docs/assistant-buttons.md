# 助手消息按钮（T-079）

只有助手会话（`assistant`）里、助手发的文字消息可以带按钮。家庭聊天（单聊、群聊）和通知会话不变；成员自己发或编辑的消息不能带按钮。服务端只保存状态和转发点击，不执行任何按钮业务。

## 数据形状 `buttons`

```json
{ "id": "rev1", "rows": [[{"id": "yes", "label": "好"}, {"id": "no", "label": {"en": "No", "zh": "不", "ja": "いいえ"}}]],
  "expiresAt": 1790000000000, "status": "active", "selected": [] }
```

- `id`：本组按钮的 revision（1–64 位字母、数字、`_`、`-`）；每次替换要换新值。
- `rows`：二维数组；总共最多 50 个按钮，每行 1–4 个；按钮 `id` 同样 1–64 位且组内唯一；`label` 是非空文字（≤160 字）或 `{en, zh, ja}`（键只能是这三个，值非空）。
- `expiresAt`：毫秒时间戳，必须是有限整数，最多设到现在起 24 小时；`active` 的要在现在之后。
- `status`：适配器可给 `active` / `selected` / `expired`（默认 `active`）；`pending` 只有后端会写，适配器给了 400 `bad_buttons`。
- `selected`：按钮 id 数组，必须是本组里的按钮；`active` 不能带，`selected` 状态至少一个。
- 存在消息 `meta.buttons`，meta 里其他字段（`workRef`、`collabRef`、`toAgent`…）原样保留；对外只输出 `buttons`，不暴露 meta。`active` / `pending` 到点后输出时按 `expired` 给（库里不改）。撤回的消息不输出按钮。

## 适配器

- `POST /api/agent/messages`：`type: "text"` 加 `buttons`。非助手会话或非文字消息 400 `buttons_not_allowed`；形状不对 400 `bad_buttons`。
- `PATCH /api/agent/messages/:id`：`{text?, buttons?}`，至少给一个。`buttons` 为对象 = 整体替换；`null` = 清除。按钮菜单更新（即使同时带 `text`）不受流式文字每秒 1 次的限速。只改按钮不算编辑次数。只给 `text`（流式更新）不清按钮、不动其他 meta。适配器 PATCH 新 `buttons` 是离开 `pending` 的唯一办法。
- 消息视图（发送回执、PATCH 回执、`GET /conversations/:id/messages` 历史、`message` 更新里的消息）都带 `buttons`。

## 成员点击

`POST /api/chat/conversations/:cid/messages/:mid/buttons`，body `{panelId, buttonId}`。

- 要求：会话里的活跃成员且有助手使用权、消息对本人可见、助手会话里助手发的文字消息、没撤回。
- 在一个写事务里：核对 `status = active`、没过期、`panelId` 等于当前 `buttons.id`、按钮存在；然后置 `status = pending`、`selected = [buttonId]`，并在同一事务里入队更新，随后发布 `message.update`。入队失败整个回滚。
- 入队的更新：`button_click`，`{conversation, from, message: {id}, button: {panelId, id}}`。
- 重复点击、已失效、旧 revision、过期：409 `button_expired`，不入队；并发双击只有一次成功。按钮 id 不存在 400 `bad_button`；单聊/群聊 400 `not_assistant`；不在会话或看不到消息 404；没有助手权限 403 `assistant_forbidden`。
- 成功回 `{message}`（`buttons.status = "pending"`）。适配器处理完后 PATCH 新 `buttons`（例如 `selected` 或 `expired`）收尾。
