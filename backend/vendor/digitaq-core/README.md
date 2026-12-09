# digitaq-core

Sora、TYDD（底座 NWEB）、Digitaq Dev 三个 App 服务端共用的代码。每个 App 自己一个服务端、一个库、一个仓库；共用的部分放这里，各仓库固定版本引用。

## 现有模块（0.1.0）

- `memos`：与 Memos 0.26.2 表结构和行为兼容的笔记（动态）存储——memo、附件、评论、反应、引用、地点、@ 提醒收件箱、全文搜索、家人共编。来源是 NWEB 后端 `src/store`（0.6.42），代码原样搬来。
  - `ensureMemosSchema(db)`：空库建全部表；已有部分 Memos 表的库只补缺的表。
  - `createMemosStore({ db, dataDir })`：接好的整套存储。
- `notes`：笔记的统一接口，两种背后同一套调用：
  - `createLocalNotes({ store })`：本机 memos 库（单独部署时）。
  - `createRemoteNotes({ baseUrl, tokenFor })`：TYDD 的 memos 接口 `/api/posts`（与 TYDD 装在一起时）。
- `agent`（0.2.0，tg-parity）：App 接 Hermes 的「助手通道」——Hermes 的 NWEB 平台插件（TYDD 在用；Sora App 用它的第二份 soraapp）就是连这一套。
  - `agent/routes.mjs`：`agentRoutes(deps)` 出 `/api/agent/*` 子应用（长轮询收话、确认、取附件、发消息、改消息与按钮层、正在输入、已读、通知卡、处理过程、`PUT /commands`），
    宿主把自己的 Hono、bodyLimit、聊天服务（`chat.agentFor`、`chatModule.channelFor`）、令牌、文件与限速小工具传进来；`userCommandsRoute` 给登录用户读 / 命令清单。来源 NWEB `backend/src/routes/agent.mjs`。
  - `agent/commands.mjs`：/ 命令清单（插件报、App 输入框读；去掉 /start /topic /sethome，说明换中文），存取用宿主的键值表（`sqliteKv` + `KV_TABLE_SQL` 放进宿主迁移）。来源 Developer `collab/commands.mjs`。
- `collab`（0.4.0，编辑器第二期）：文书实时协作房间。Yjs（MIT）合并，协议兼容 y-websocket（0 同步、1 在线状态）另加 3 控制。
  - `createCollab({ store, body, onControl })`：`ticket({room,user,mode})` 发一次性门票（宿主查过登录与权限后发；`mode:'read'` 只看）、`handleUpgrade(req,socket,head)` 接 `/api/collab/ws?t=`、
    `suggest(room, items)` 往房间放署名建议（Sora）、`presence(room, user|null)` Sora 以在线协作者出现、`external(room, md)` 房间开着时别处改了正文、`info(room)`。
  - 正文仍是 Markdown：合并数据存 `collab_rooms`（`COLLAB_TABLE_SQL` 放进宿主迁移，`sqliteCollabStore(db)`），`meta.md` 记最后写回的正文；载入时与正文不一致就作废重播种（换 epoch）。写回由服务端指定的「写手」客户端做。
  - 依赖 `yjs` `y-protocols` `lib0` `ws`（宿主自己装，版本见 peerDependencies）。与 TYDD 同装时房间开在存这篇的服务端，前端拿那边的门票直连。
- `festive`（T-368，取自 core a4548cc）：家庭成员动物形象编号＋今日装扮（节日、生日）的纯函数 `resolveSkin(date, tz, members)`、日本祝日、春节年份表，以及别的 App 经 Home 读 `GET /api/family/today-skin` 的 `fetchTodaySkin`（Home 不在退回 none）。契约见 `src/festive/README.md`。
- `errors`（`AppError`）、`db`（`writeTx`）。宿主的错误处理要认这里的 `AppError`（宿主的 errors 模块直接转出它）。

## 怎么引用

各仓库把某个发布标签原样放进 `vendor/digitaq-core/`（`bin/vendor.sh <宿主目录> v0.1.0`，会写 `VENDOR.json` 记版本与提交号；`bin/vendor.sh --check <宿主目录>` 核对一字不差），在宿主 `package.json` 里：

```json
"imports": { "#digitaq-core/*": "./vendor/digitaq-core/src/*" }
```

代码里 `import { createMemosStore } from '#digitaq-core/memos/index.mjs'`。依赖 `markdown-it`（宿主自己装，版本 15.0.3）。以后发到 npm 时只改这一行映射。

## 测试

```sh
npm install && npm test
```

## 许可

Apache-2.0（见 LICENSE、NOTICE）。`src/memos/memos-0.26.2-LATEST.sql` 来自 Memos v0.26.2，MIT（LICENSES/memos-MIT.txt）。

## 登录打通与跨 App 接口（login-hub）

TYDD（底座 NWEB）当「家庭中心」，Sora、Digitaq Dev 用「用 TYDD 登录」（标准 OpenID Connect）。单独部署时各用自己的账号；这些模块不配就不出现。

- `oidc/provider.mjs`＋`oidc/provider-routes.mjs`（给 TYDD）：发现文档、授权（登录页、第三方的确认页，样式取 NWEB 登录页／素材库 ui.login-form）、令牌（授权码＋PKCE S256 必须、RS256 的 id_token 与访问令牌、刷新令牌轮换，旧刷新令牌重用即整串作废）、userinfo、JWKS、撤销、登出（`everywhere=1` 作废这个人在所有应用的授权）。表 `OIDC_TABLE_SQL`（dq_oidc_*）。客户端用 `upsertClient` 登记（全家桶按环境变量自动登记）；`firstParty` 的（同一家的 App）不弹确认页。宿主给会话三件事：`current`、`login`、`logout`。
- `oidc/client.mjs`＋`oidc/client-routes.mjs`（给 Sora、Dev）：`createOidcClient`（发现、start／callback、refresh、revoke、logoutUrl、资源方验 TYDD 访问令牌 `verifyAccessToken`）；`createOidcLinks`（表 dq_oidc_link：TYDD 身份↔本地用户、每人一份加密令牌，`accessToken(userId)` 快过期自动刷新）；`clientRoutes` 出 `/api/auth/sso/tydd/start`、`/callback`、`/tydd/bind`、`/tydd/status`、`DELETE /bindings/tydd`，正好对上 NWEB 前端已有的单点登录按钮（`/api/config` 的 `auth.idps` 里放 `{id:'tydd'}` 就出现）。
- `connect`（第一批 v1，详见文件头注释）：TYDD 出 `/api/connect/v1/family`、`/api/connect/v1/calendar`（家族日历＋家人可见／只显示有安排；表 dq_family_event）；Dev 出 `/api/connect/v1/my-due`；笔记／动态沿用 TYDD 的 `/api/posts`（与 notes 的 `createRemoteNotes` 同一条路，令牌换成 `links.accessToken`）。`createConnectClient` 是读的一方。
- `connect/chat.mjs`（T-372，范围 chat:read／chat:write）：TYDD 出 `/api/connect/v1/chat/*`（spouse、assistant、conversations/:cid/messages、read、events、presence、mediation 镜像）。只开「我和妻子」「我和 Sora」两条，别的 cid 403；`chatConnectRoutes({Hono, authenticate, chat})` 的 chat 由宿主给（NWEB：`src/connect-chat.mjs`）。
- 范围：`openid profile offline_access notes:read notes:write family:read calendar:read tickets:read`。TYDD 自己的接口把 notes:* 映射成它的令牌范围（`mapScopes`：posts:read／posts:write）。

### 登出

各 App 的「退出」只结束自己的会话；要「全部退出」走 TYDD 的 `/oauth/logout?everywhere=1`：TYDD 会话结束，且所有应用的刷新令牌作废（各 App 的跨 App 读取随即失效、下次要重新用 TYDD 登录；各 App 已开着的会话按各自期限到期）。后台频道登出（back-channel logout）以后再加。

### 手机上同一开发者的 App 共享登录（原生实现交 sora-ios 线）

- 三个 iOS App 用同一个 Team ID，开同一个钥匙串访问组（Keychain Sharing：`$(AppIdentifierPrefix)life.digitaq.shared`，各 App 的 entitlements 里 `keychain-access-groups` 都列它）。
- 登录：App 用 `ASWebAuthenticationSession` 打开 TYDD 的 `/oauth/authorize`（公开客户端：`upsertClient({ clientId:'sora-ios', redirectUris:['life.digitaq.sora:/oauth/callback'] })`，没有密钥、只靠 PKCE），回来拿到令牌。
- 共享：把 TYDD 的刷新令牌与 `sub`、issuer 存进共享组里的一条（`kSecAttrService = "TYDD"`, `kSecAttrAccount = <issuer>`，`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`，不同步 iCloud）。第二个 App 启动时先读这一条：有就直接用刷新令牌换自己的令牌——这要求 TYDD 允许「同一家的公开客户端之间换发」；在那之前，第二个 App 用 `ASWebAuthenticationSession`（共享 Safari 的 TYDD Cookie，`prefersEphemeralWebBrowserSession = false`）＋`prompt=none` 静默登录，用户看不到页面。
- 接口（原生侧要实现的）：`TyddAuth.current() -> (issuer, sub)?`、`TyddAuth.signIn(prompt: .none|.login)`、`TyddAuth.signOut(everywhere:)`、`TyddAuth.accessToken() async -> String?`（自动刷新）。退出全部时清掉共享条目。

## 许愿池 wishpool（0.5.3，T-373）

`wishpool`（`src/wishpool/`，入口 `index.mjs`）：一个愿望一个池，凑满并存满后兑换成「心愿卡」。数据只在 Home（TYDD）存一份，认人用宇点令牌账号的 `sub`；券（元气券）的账仍在 SDGs，Home 只记谁存了几张。

- 宿主（Home）：`createWishpool({ db, family, nameOf, notify, config, log })`；`wishpoolRoutes({ wishpool, auth, face: 'host' })` 挂 `/api/wishpool`（只有赞助）；`wishpoolRoutes({ ..., face: 'connect' })` 挂 `/api/connect/v1/wishpool`（许愿、存取券、兑换、卡、分券）；迁移 `wishpoolMigration(n)`（表 `dq_wish_*`），迁移号由宿主定。
- 规则 a／b／c 三个开关集中在 `src/wishpool/config.mjs`（`WISHPOOL_DEFAULTS`），宿主 `config` 覆盖。
- 远程（SDGs）：`createWishpoolClient({ baseUrl, tokenFor })`，方法与服务同名（第一个参数换成本地用户 id，全 async）。
- 签名、状态流转、错误码、通知文案全文见 `kit-staging/handover/T-373-许愿池/接口约定.md`。
