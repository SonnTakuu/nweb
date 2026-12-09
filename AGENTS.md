# NWEB 部署说明

为每个服务保留独立目录。修改公开配置契约时编辑定义并重新生成模板。在已有服务中保留现有密钥和数据卷。

<!-- BEGIN generated deployment guide -->
## 新建服务 · Create an instance

一个镜像可以运行多个品牌。每个实例有自己的 `compose.yaml`、`.env`、`brand/` 和 SQLite 数据卷。Compose 的服务键始终是 `nweb`。`NWEB_SERVICE_NAME` 设置实例的容器名。

Use the same image for every brand. Keep the Compose file, environment and brand in an individual service directory. The project name identifies its network and persistent volume.

从源码自建时，在仓库根目录构建一次。使用镜像仓库时，可将 `NWEB_IMAGE` 填为已有镜像的完整名称和标签。

```sh
docker build -t nweb:0.6.51 .
```

从仓库根目录为新实例准备目录。以下一次性命令生成该实例的加密密钥。升级和重启继续使用同一份密钥。

```sh
mkdir ../my-service && (
  umask 077
  cp deploy/compose.yaml ../my-service/
  cp -R brands/example ../my-service/brand
  sed '/^NWEB_SECRET_KEY=$/d' deploy/.env.example > ../my-service/.env
  { printf 'NWEB_SECRET_KEY='; openssl rand -hex 32; } >> ../my-service/.env
)
cd ../my-service
```

在 `.env` 填写唯一的 `COMPOSE_PROJECT_NAME`、空闲的 `NWEB_HOST_PORT` 和浏览器访问的 `NWEB_PUBLIC_ORIGIN`。各实例使用不同主机名，例如 `http://alpha.localhost:18080`。浏览器按主机名区分登录 Cookie。编辑 `brand/brand.json`，替换其中 `icon` 指向的正方形 PNG。Web 的同名环境覆盖和功能开关优先于品牌文件。填写 `#RRGGBB` 颜色时用引号包住值，例如 `NWEB_THEME_COLOR='#185FA3'`。

Choose a unique project, an available host port and a separate browser hostname per instance. Set its public origin, edit the brand file and replace its PNG. Runtime environment overrides take precedence over the mounted brand. Keep the instance key with its backups.

```sh
docker compose run --rm nweb check
docker compose up -d
docker compose ps
```

**首次初始化 · First run**：服务启动后，第一个访问者可以创建管理员，且没有口令保护。请在把服务暴露到公网之前，先用本机地址（`127.0.0.1`，Compose 默认只绑定本机）打开并创建管理员；创建后该入口永久关闭（返回 409）。

The first visitor can create the admin account without any credential. Create it through the local address (the compose file binds `127.0.0.1` by default) before exposing the service; afterwards the endpoint is closed for good.

**HTTPS 与反向代理 · HTTPS and reverse proxy**：NWEB 本身不处理 TLS。对外请放在终止 HTTPS 的反向代理后面，并把 `NWEB_PUBLIC_ORIGIN` 写成 `https://` 地址：登录 Cookie 只有在它是 https 时才带 `Secure`。代理会写 `X-Forwarded-For` 时再设 `NWEB_TRUST_PROXY=on`（默认 `off`）；服务可被直连时不要开，否则来源地址可被伪造、绕过登录限速。

NWEB does not terminate TLS. Put it behind an HTTPS reverse proxy and set `NWEB_PUBLIC_ORIGIN` to the `https://` address; the session cookie only gets `Secure` then. Set `NWEB_TRUST_PROXY=on` (default `off`) only when a proxy that writes `X-Forwarded-For` is the sole way in; if clients can reach NWEB directly, leaving it on lets them spoof their address and bypass login rate limits.

创建管理员后，`/api/health` 返回服务版本。配置或品牌有变更时，在服务目录运行 `docker compose up -d --force-recreate` 重新读取配置和图标。

## 升级 · Upgrade

版本号（例如 `0.6.51`）固定一次发布，`stable` 跟随已验证版本，`canary` 跟随预发布版本。备份数据库、附件、品牌目录及 `.env`，在服务目录按需更新 `NWEB_IMAGE` 标签，保留项目名、卷名和密钥。对于镜像仓库中的镜像，运行以下命令。

Pin a version tag for a reproducible release, or track stable or canary. Keep the project, data volume and encryption key when changing the image tag. For registry-backed deployments run:

```sh
docker compose pull && docker compose up -d
```

本地构建的镜像可以直接用新标签运行 `docker compose up -d`。iOS 的包标识、图标与离线网页随 App 构建，选择同一品牌目录可运行 `NWEB_BRAND=/path/to/brand ios/NWEBApp/scripts/build-sim.sh release`。iOS 的 `serverUrl` 使用标准 443 端口的 HTTPS 来源。

### Compose

| 键 / Key | 类型 / Type | 必填 | 缺省 / Default | 示例 / Example | 中文说明 | English |
|---|---|---|---|---|---|---|
| `COMPOSE_PROJECT_NAME` | name | ✓ | — | `nweb` | Compose 项目名；同一台机器上的实例应各不相同。 | Compose project name; use a unique value for each instance on a host. |
| `NWEB_IMAGE` | image | ✓ | — | `nweb:0.6.51` | 要运行的 NWEB 镜像及固定标签。 | NWEB image with a pinned tag to run. |
| `NWEB_HOST_PORT` | integer 1–65535 |  | `18080` | `18080` | 宿主机对外端口；容器内端口由 NWEB_PORT 决定。 | Host port; the container port is controlled by NWEB_PORT. |
| `NWEB_BIND_ADDR` | host |  | `127.0.0.1` | `127.0.0.1` | 宿主机绑定地址；反向代理部署通常保留 127.0.0.1。 | Host bind address; keep 127.0.0.1 behind a reverse proxy. |
| `NWEB_VOLUME` | name |  | `${COMPOSE_PROJECT_NAME}_data` | — | 项目专用 Docker 卷名；不写时使用 `${COMPOSE_PROJECT_NAME}_data`。 | Dedicated Docker volume; defaults to `${COMPOSE_PROJECT_NAME}_data`. |
| `NWEB_BRAND_DIR` | path |  | `./brand` | `./brand` | 宿主机品牌目录；必须包含 brand.json 和 icon 指向的文件。 | Host brand directory containing brand.json and its icon. |
| `NWEB_SERVICE_NAME` | name |  | `${COMPOSE_PROJECT_NAME}-nweb` | — | 容器名；不写时使用 `${COMPOSE_PROJECT_NAME}-nweb`。 | Container name; defaults to `${COMPOSE_PROJECT_NAME}-nweb`. |

### brand.json

| 键 / Key | 类型 / Type | 必填 | 缺省 / Default | 示例 / Example | 中文说明 | English |
|---|---|---|---|---|---|---|
| `name` | string | ✓ | — | `Example App` | 完整应用名 | Full app name |
| `shortName` | string |  | — | `Example` | 主屏幕短名；缺省使用 name | Short home-screen name; defaults to name |
| `themeColor` | color |  | `#0A6CFF` | `#0A84FF` | 主题色（#RRGGBB） | Theme color (#RRGGBB) |
| `theme` | `default` / `pink` / `sky` / `lavender` / `bluepurple` / `mint` / `peach` / `cream` / `pinkblue` |  | `default` | `sky` | 实例初始外观主题；管理员保存的 appearance.theme 优先 | Initial appearance theme; a saved appearance.theme setting takes precedence |
| `loginText` | string |  | — | — | 登录页提示文字；缺省为空 | Login-page prompt; defaults to empty |
| `bundleId` | string | ✓ | — | `com.example.nweb` | iOS 反向域名 Bundle ID | Reverse-DNS iOS bundle identifier |
| `buildNumber` | string | ✓ | — | `1` | 构建编号字符串 | Build number string |
| `serverUrl` | url | ✓ | — | `https://example.com` | 服务公开入口（http/https） | Public server origin (http/https) |
| `pushTopic` | string | ✓ | — | `com.example.nweb` | APNs topic，通常等于 Bundle ID | APNs topic, normally the bundle ID |
| `icon` | relative-png | ✓ | — | `icon.png` | 品牌目录内的相对 PNG 路径 | Relative PNG path inside the brand directory |
| `urlScheme` | string |  | — | `exampleapp` | iOS 深层链接协议名，可省略。 | Optional custom URL scheme for the iOS application. |
| `features` | object | ✓ | — | `{}` | 功能名到布尔值的对象。各开关见功能表。 | Object of boolean feature flags, listed in the feature table. |

### 功能开关 · Feature switches

空白环境值使用品牌设置。品牌中省略的开关采用表中缺省值。看板、手机同步等功能还需要各自的服务配置。

| brand.json | .env（on / off） | 缺省 | 功能 / Feature |
|---|---|---|---|
| `features.photos` | `NWEB_FEATURE_PHOTOS` | true | 照片 / Photos |
| `features.videos` | `NWEB_FEATURE_VIDEOS` | true | 视频 / Videos |
| `features.posts` | `NWEB_FEATURE_POSTS` | true | 动态 / Posts |
| `features.chat` | `NWEB_FEATURE_CHAT` | true | 聊天 / Chat |
| `features.board` | `NWEB_FEATURE_BOARD` | true | 项目看板 / Project board |
| `features.editor` | `NWEB_FEATURE_EDITOR` | true | 富文本编辑器 / Rich-text editor |
| `features.photoEdit` | `NWEB_PHOTO_EDIT` | false | 照片编辑 / Photo editing |
| `features.phoneSync` | `NWEB_PHONE_SYNC` | false | 手机相册同步 / Phone photo sync |
| `features.playGroups` | `NWEB_FEATURE_PLAYGROUPS` | false | 播放小组（剧集、电影共用进度）的初始开关；实例设置可改 / Initial state of watch groups (shared series and movie progress); instance settings may change it |
| `features.family` | `NWEB_FEATURE_FAMILY` | false | 家庭系功能总开关：首次登录选动物、我的资料里的动物形象／家族成员／族谱／绑定人脸、今日装扮与节日／生日皮肤、建号填动物。缺省关；只有家庭系的实例（TYDD／Home）和 Canary 打开 / Family-suite switch: first-login animal pick, animal avatar / family members / family tree / face binding in My profile, today's festive and birthday skins, animal on account creation. Off by default; only family-suite instances (TYDD / Home) and Canary turn it on |

### 服务运行配置 · Runtime environment

| 键 / Key | 类型 / Type | 必填 | 缺省 / Default | 示例 / Example | 中文说明 | English |
|---|---|---|---|---|---|---|
| `NWEB_APP_NAME` | string |  | — | — | 覆盖完整应用名；留空使用 brand.json 的 name。 | Override the full application name. Leave empty to use name from brand.json. |
| `NWEB_SHORT_NAME` | string |  | — | — | 覆盖主屏幕短名；留空使用 brand.json 的 shortName。 | Override the short home-screen name. Leave empty to use shortName from brand.json. |
| `NWEB_THEME_COLOR` | color |  | — | — | 覆盖主题色（#RRGGBB）；留空使用 brand.json 的 themeColor。 | Override the theme color (#RRGGBB). Leave empty to use themeColor from brand.json. |
| `NWEB_LOGIN_TEXT` | string |  | — | — | 覆盖登录页提示；留空使用 brand.json 的 loginText。 | Override the login page text. Leave empty to use loginText from brand.json. |
| `NWEB_PORT` | integer 1–65535 |  | `18080` | `18080` | 容器内的 HTTP 监听端口。 | HTTP listening port inside the container. |
| `NWEB_PUBLIC_ORIGIN` | url |  | — | — | 浏览器访问的完整来源，例如 https://app.example.org。留空使用 brand.serverUrl。 | Browser-facing origin, e.g. https://app.example.org. Falls back to brand.serverUrl. |
| `NWEB_DB_PATH` | path |  | `/data/nweb.db` | `/data/nweb.db` | SQLite 文件路径，应位于持久卷中。 | Path to the SQLite database on persistent storage. |
| `NWEB_DATA_DIR` | path |  | `/data/files` | `/data/files` | 保存附件的可写目录。 | Writable directory for attachments. |
| `NWEB_SECRET_KEY` | secret | ✓ | — | — | 数据库加密密钥。每实例首次生成一次（openssl rand -hex 32），连同备份保管。 | Generate a 32-byte encryption key once per instance with openssl rand -hex 32. Keep it with your backups. |
| `NWEB_DIRECT_BASE` | url |  | — | — | App 大文件上传的直连入口（仅 https，例如只有 IPv6 的子域名）。留空则 /api/config 不返回 directBase，App 一律走普通入口。 | Direct upload origin for native apps (https only, e.g. an IPv6-only subdomain). When empty, /api/config omits directBase and apps use the normal origin. |
| `NWEB_TRUST_PROXY` | boolean |  | `off` | `off` | 信任反向代理提供的客户端地址。仅可信代理在前方时开启，直连用 off。 | Trust the forwarded client address. Set on behind a trusted reverse proxy and off for direct connections. |
| `NWEB_WEB_DIR` | path |  | `./web` | `/app/web` | 网页产物目录。镜像使用 /app/web。 | Web build directory. The image serves /app/web. |
| `NWEB_PHOTO_AI_MAC_ENABLED` | boolean |  | `off` | `off` | 启用 Mac 照片分析兜底；实例设置仍可覆盖此初始值。 | Enable Mac photo-analysis fallback; instance settings may override this initial value. |
| `NWEB_PHOTO_AI_MAC_URL` | url |  | — | — | Mac 照片分析与渲染服务地址。 | Mac photo-analysis and rendering service URL. |
| `NWEB_PHOTO_AI_MAC_TOKEN_FILE` | path |  | — | — | Mac 服务 Bearer 令牌文件路径；文件内容不进入配置响应。 | Path to the Mac service bearer-token file; its contents never enter configuration responses. |
| `NWEB_PHOTO_AI_MAC_TOKEN` | secret |  | — | — | Mac 服务 Bearer 令牌；优先使用受保护的令牌文件。 | Mac service bearer token; prefer a protected token file. |
| `NWEB_PHOTO_AI_MAC_CONCURRENCY` | integer 1–8 |  | `1` | `1` | Mac 照片分析并发数（1–8）。 | Concurrent Mac photo analyses (1–8). |
| `NWEB_PHOTO_AI_MAC_HOURLY_LIMIT` | integer 0–10000 |  | `60` | `60` | Mac 照片分析每小时上限；0 表示不限。 | Hourly Mac photo-analysis limit; 0 means unlimited. |
| `NWEB_ALLOW_DELETE` | `off` |  | `off` | `off` | 源媒体删除保护，固定为 off。 | Protect original media files. Keep this set to off. |
| `NWEB_POST_VISIBILITY` | `private` / `workspace` / `public` |  | `workspace` | `workspace` | 新动态的默认可见范围。 | Initial visibility for new posts. |
| `NWEB_DEFAULT_LANG` | `en` / `zh` / `ja` |  | `en` | `en` | 未登录页面及新用户的初始语言。 | Initial language for visitors and new users. |
| `NWEB_READ_STATE` | `emby` / `local` / `off` |  | `emby` | `emby` | 照片已读状态的存储位置。 | Where to store photo read state. |
| `NWEB_EMBY_URL` | url |  | — | `http://media.example.test:8096` | 管理界面的 Emby 地址预填值，可清空。 | Suggested Emby URL in the admin interface. May be left empty. |
| `NWEB_IMMICH_URL` | url |  | — | — | 管理界面的 Immich 地址预填值。 | Suggested Immich URL in the admin interface. |
| `NWEB_IMMICH_SHARE_PRIVATE_HOST_PATTERN` | string |  | — | — | 可选。匹配实例私有域名的正则表达式；匿名照片分享会拒绝匹配的主机。 | Optional regular expression for private hostnames that anonymous photo links must exclude. |
| `NWEB_BACKUP_RESUMABLE` | boolean |  | `on` | `on` | 允许手机相册备份断点续传。 | Enable resumable photo backup uploads. |
| `NWEB_BACKUP_TMP_DIR` | path |  | — | — | 临时续传目录，默认在数据目录的 tmp/backup-uploads 下。 | Partial upload directory, defaulting to tmp/backup-uploads under the data directory. |
| `NWEB_FFMPEG_PATH` | path |  | `ffmpeg` | `ffmpeg` | 处理媒体的 FFmpeg 独立程序。 | Executable used for FFmpeg media processing. |
| `NWEB_FFPROBE_PATH` | path |  | `ffprobe` | `ffprobe` | 探测媒体信息的 ffprobe 独立程序。 | Executable used to inspect media streams. |
| `NWEB_VIDEO_HW_DEVICE` | path |  | `/dev/dri/renderD128` | `/dev/dri/renderD128` | 使用硬件视频编码时传入容器的设备路径。 | Device path for hardware encoding when passed through to the container. |
| `NWEB_MEDIA_PATH_MAP` | string |  | — | — | Emby 文件夹与容器路径的映射，写为 源=目标，多组用分号分隔。 | Emby-to-container folder mappings in source=target form, separated by semicolons. |
| `NWEB_PRODUCT_HOME` | `collab` |  | — | — | 选用协作首页时填写 collab，并在 PRODUCT_MODULES 中包含 collab。 | Set to collab for a collaboration landing page. Include collab in PRODUCT_MODULES. |
| `NWEB_PRODUCT_MODULES` | string |  | — | — | 界面入口列表，以逗号分隔 photos、videos、moments、chat、collab。留空使用完整界面。 | Comma-separated interface modules from photos, videos, moments, chat, collab. Omit for the full interface. |
| `NWEB_NAV_ORDER` | string |  | — | `photos,videos,posts,chat` | 底部标签栏、顶部标签栏和侧栏的服务顺序，以逗号分隔 photos、videos、posts、chat；留空使用原顺序 posts、photos、videos、chat。 | Service order for the bottom tab bar, top tab bar and sidebar, comma-separated photos, videos, posts and chat; leave empty to keep the original posts, photos, videos, chat order. |
| `NWEB_APNS_TEAM_ID` | string |  | — | — | Apple 开发团队标识，启用 APNs 时填写。 | Apple team ID used for APNs signing. |
| `NWEB_APNS_KEY_ID` | string |  | — | — | APNs 签名密钥标识。 | APNs signing key ID. |
| `NWEB_APNS_KEY_FILE` | path |  | — | — | 容器内的 APNs 私钥文件，与 APNS_KEY 二选一。 | Path inside the container to the APNs signing key, as an alternative to APNS_KEY. |
| `NWEB_APNS_KEY` | secret |  | — | — | APNs 私钥文本，与 APNS_KEY_FILE 二选一。 | APNs signing key text, as an alternative to APNS_KEY_FILE. |
| `NWEB_APNS_TOPICS` | string |  | — | — | 允许的 APNs topic，以逗号分隔；配置签名后默认采用品牌 pushTopic。 | Allowed APNs topics, comma-separated. Defaults to the brand pushTopic when signing is configured. |
| `NWEB_APNS_PRODUCTION_KEY_ID` | string |  | — | — | 单独的生产 APNs 签名密钥标识。 | Key ID for a separate production APNs credential. |
| `NWEB_APNS_PRODUCTION_KEY_FILE` | path |  | — | — | 单独的生产 APNs 私钥文件。 | Signing key file for the separate production APNs credential. |
| `NWEB_APNS_PRODUCTION_KEY` | secret |  | — | — | 单独的生产 APNs 私钥文本，与对应的 KEY_FILE 二选一。 | Production signing key text, as an alternative to its key file. |
| `NWEB_PUSH_DELIVERY_POLICY` | `both` / `native_only` |  | `both` | `both` | 同时发送网页和原生推送，或仅向有原生注册的用户发送原生推送。 | Choose both transports, or prefer only native delivery for users with a native registration. |
| `NWEB_VAPID_PUBLIC` | string |  | — | — | 网页推送 VAPID 公钥，须与私钥和联系地址成组填写。 | VAPID public key for web push. Supply the private key and subject together. |
| `NWEB_VAPID_PRIVATE` | secret |  | — | — | 网页推送 VAPID 私钥。 | VAPID private key for web push. |
| `NWEB_VAPID_SUBJECT` | string |  | — | — | 推送管理员联系地址，例如 mailto:ops@example.org。 | Push administrator contact, e.g. mailto:ops@example.org. |
| `NWEB_PUSH_ALLOW_HOSTS` | string |  | — | — | 额外允许的推送服务主机，以逗号分隔。 | Additional allowed push hosts, comma-separated. |
| `NWEB_ASSISTANT_AGENT` | string |  | — | — | 助手的 agent 标识。http 和 channel 接入模式需要。 | Agent ID required by HTTP and channel assistant bridges. |
| `NWEB_ASSISTANT_BRIDGE` | `off` / `echo` / `http` / `channel` |  | `off` | — | 助手连接方式。echo 可用于本地测试。 | Assistant bridge mode. Use echo for a local test. |
| `NWEB_AGENT_TOKEN` | secret |  | — | — | channel 适配器的 Bearer 令牌，可用逗号分隔多个以便轮换。 | Bearer tokens for channel adapters, comma-separated for rotation. |
| `NWEB_ASSISTANT_MAX_CONVERSATIONS` | integer 1–500 |  | `50` | `50` | 每个用户的助手会话上限。 | Maximum assistant conversations per user. |
| `NWEB_ASSISTANT_NAME` | string |  | — | — | 助手显示名，可以使用 en、zh、ja 分语言名称。 | Assistant display name. Localized en, zh and ja names are supported. |
| `NWEB_ASSISTANT_URL` | url |  | — | — | http 助手桥的回调服务地址。 | Destination URL for the HTTP assistant bridge. |
| `NWEB_ASSISTANT_TOKEN` | secret |  | — | — | http 桥出站和回复回调共用的 Bearer 令牌，至少 16 个字符。 | Bearer token shared with the HTTP bridge and its reply callback, at least 16 characters. |
| `NWEB_ASSISTANT_TIMEOUT_SEC` | integer 5–600 |  | `60` | `60` | 等待助手回复的秒数。 | Seconds to wait for an assistant reply. |
| `NWEB_NOTIFY_TOKEN` | secret |  | — | — | 入站聊天通知令牌。留空关闭通知入口。 | Bearer token for inbound chat notifications. Leave empty to disable the endpoint. |
| `NWEB_CHAT_LIVE_TIMEOUT_SEC` | integer 60–3600 |  | `300` | — | 实时定位共享的心跳超时秒数。 | Live location heartbeat timeout in seconds. |
| `NWEB_SORA_WRITER_URL` | url |  | — | — | Sora 独立写作 Responses API 地址；留空关闭写作。 | Dedicated Sora writing Responses API URL; leave empty to disable writing. |
| `NWEB_SORA_WRITER_TOKEN` | secret |  | — | — | Sora 独立写作 API Bearer 令牌。 | Bearer token for the dedicated Sora writing API. |
| `NWEB_PM_AGENT` | string |  | — | — | 项目助手的标识，须与普通助手不同。留空关闭项目功能。 | Project assistant ID, distinct from the regular assistant. Leave empty to disable projects. |
| `NWEB_PM_NAME` | string |  | `PM` | — | 项目助手的显示名。 | Display name for the project assistant. |
| `NWEB_PM_AGENT_TOKEN` | secret |  | — | — | 项目适配器的令牌，可用逗号分隔多个，也可由管理员签发。 | Project adapter tokens, comma-separated. An administrator can also issue tokens. |
| `NWEB_PM_ALLOW_USERS` | string |  | — | — | 允许使用项目会话的用户数字 ID，以逗号分隔。 | Comma-separated numeric user IDs allowed to use project conversations. |
| `NWEB_PM_MAX_PROJECTS` | integer 1–500 |  | `50` | `50` | 每个用户的项目会话上限。 | Maximum project conversations per user. |
| `NWEB_WORK_CONNECTOR_TOKEN` | secret |  | — | — | 看板连接器上传快照的令牌，可由管理员签发。 | Token for the board snapshot connector. An administrator can also issue it. |
| `NWEB_WORK_STALE_SEC` | integer 30–3600 |  | `90` | `90` | 连接器静默多久后标记数据陈旧，单位秒。 | Seconds without a connector heartbeat before data is marked stale. |
| `NWEB_COLLAB` | boolean |  | `off` | `off` | 开启项目协作。需配置项目助手和有权限的 Owner。 | Enable collaboration. Requires a project assistant and an authorized owner. |
| `NWEB_COLLAB_OWNER` | integer 1–9007199254740991 |  | — | — | 协作负责人的正整数用户 ID。 | Positive numeric user ID of the collaboration owner. |
| `NWEB_COLLAB_PM_TOKEN` | secret |  | — | — | 协作 PM 的令牌，以逗号分隔，最多十个。 | Collaboration PM tokens, comma-separated, up to ten. |
| `NWEB_COLLAB_INTAKE` | `inbox` / `agent` |  | `inbox` | `inbox` | 协作任务进入收件箱或 agent。 | Destination for incoming collaboration requests. |
| `NWEB_COLLAB_PUSH_MERGE_SEC` | integer 1–300 |  | `60` | `60` | 协作推送合并窗口的秒数。 | Time window in seconds for merging collaboration notifications. |
| `NWEB_COLLAB_LEASE_SEC` | integer 60–3600 |  | `600` | `600` | 协作任务租约秒数。 | Collaboration task lease duration in seconds. |
| `NWEB_STT_URL` | url |  | — | — | 兼容 OpenAI 的转写服务基地址，例如 http://speech.example.test:8000/v1。 | OpenAI-compatible transcription base URL, e.g. http://speech.example.test:8000/v1. |
| `NWEB_STT_TOKEN` | secret |  | — | — | 转写令牌，设置 STT_URL 时必填。 | Transcription bearer token. Required when STT_URL is set. |
| `NWEB_STT_MODEL` | string |  | `whisper-1` | — | 转写请求使用的模型标识。 | Model ID for transcription requests. |
| `NWEB_STT_TIMEOUT_MS` | integer 1000–1800000 |  | `900000` | — | 单次语音转写请求的超时毫秒数。 | Timeout in milliseconds for a transcription request. |
| `NWEB_STT_MAX_SECONDS` | integer 1–300 |  | `300` | — | 自动转写允许的最长语音秒数。 | Maximum duration in seconds for automatic transcription. |
| `NWEB_TTS_BRIDGE` | `off` / `http` |  | `off` | — | 语音合成桥的模式。 | Speech synthesis bridge mode. |
| `NWEB_TTS_URL` | url |  | — | — | HTTP 语音合成服务地址。 | HTTP speech synthesis endpoint. |
| `NWEB_TTS_TOKEN` | secret |  | — | — | 语音合成服务的 Bearer 令牌。 | Bearer token for the speech synthesis service. |
| `NWEB_GEO_PROVIDER` | `osm` / `geoapify` / `off` |  | `osm` | `osm` | 位置服务的主提供方。 | Primary geolocation provider. |
| `NWEB_GEO_FALLBACK` | `osm` / `off` |  | `osm` | `osm` | 主提供方不可用时使用的回退服务。 | Fallback when the primary location provider is unavailable. |
| `NWEB_GEO_GEOAPIFY_KEY` | secret |  | — | — | 使用 geoapify 时需要的 API 密钥，8 至 128 个字母、数字、下划线或连字符。 | Geoapify API key, 8–128 letters, digits, underscores or hyphens. Required for the Geoapify provider. |
| `NWEB_GEO_APPLE_TEAM_ID` | string |  | — | — | Apple Maps 的开发团队标识（10 位）；与 KEY_ID、PRIVATE_KEY 一起填写，三项都空则不用苹果地图。 | Apple Developer Team ID (10 characters) for Apple Maps. Set together with KEY_ID and PRIVATE_KEY; leave all three empty to disable Apple Maps. |
| `NWEB_GEO_APPLE_KEY_ID` | string |  | — | — | Apple Maps 私钥的 Key ID（10 位）。 | Key ID (10 characters) of the Apple Maps private key. |
| `NWEB_GEO_APPLE_PRIVATE_KEY` | secret |  | — | — | Apple Maps 的 .p8 私钥：完整 PEM（换行写成 \n）或仅中间的 base64。设置后发动态的地点搜索和反查优先走苹果，失败自动退回其他提供方。 | Apple Maps .p8 private key: the full PEM (newlines as \n) or just the base64 body. When set, place search and reverse lookup use Apple first and fall back to the other providers on failure. |
| `NWEB_GEO_DAILY_CREDIT_CAP` | integer 0–3000 |  | `2400` | `2400` | 每天最多使用的 Geoapify 点数。 | Maximum Geoapify credits used per day. |
| `NWEB_GEO_CONTACT` | string |  | — | — | 发给上游地图服务的联系邮箱或 HTTP(S) 地址。 | Contact email or HTTP(S) URL sent to upstream mapping services. |
| `NWEB_GEO_OVERPASS_URL` | url |  | `https://overpass-api.de/api/interpreter` | — | Overpass 解释器地址，可以使用自建服务。 | Overpass interpreter endpoint, including a self-hosted instance. |
| `NWEB_GEO_PHOTON_URL` | url |  | `https://photon.komoot.io` | — | Photon 地名搜索服务地址。 | Photon geocoding endpoint. |
| `NWEB_GEO_GEOAPIFY_API_URL` | url |  | `https://api.geoapify.com` | — | Geoapify 地点查询基地址。 | Base URL for Geoapify places requests. |
| `NWEB_GEO_GEOAPIFY_TILE_URL` | url |  | `https://maps.geoapify.com` | — | Geoapify 地图瓦片基地址。 | Base URL for Geoapify map tiles. |
| `NWEB_GEO_CACHE` | `db` / `memory` |  | `db` | `db` | 位置结果可存入 SQLite 或仅存内存。 | Cache location results in SQLite or memory. |
| `NWEB_OUTBOUND_HTTP` | boolean |  | `off` | `off` | 允许 webhook 和 SSO 使用明文 HTTP；默认要求 HTTPS。 | Allow plaintext HTTP for webhooks and SSO. HTTPS is the default. |
| `NWEB_REQUIRE_LOGIN` | boolean |  | `off` | `off` | 开启后未登录访客只看到登录页，拿不到任何动态、照片、视频（包括公开动态和公开接口）；登录后行为不变。 | When on, signed-out visitors only get the login page and no posts, photos or videos (including public posts and public endpoints). Signed-in behavior is unchanged. |
| `NWEB_PAT_ADMIN_SCOPE` | boolean |  | `off` | `off` | 允许管理员创建带 admin 范围的个人访问令牌。 | Allow administrators to create personal access tokens with admin scope. |
| `NWEB_OIDC_PROVIDER` | boolean |  | `off` | `off` | 家庭中心：让本实例当 OpenID 提供方（Sora、Digitaq Dev 用「用 TYDD 登录」），并开放跨 App 接口 /api/connect/v1。 | Family hub: act as an OpenID provider for Sora / Digitaq Dev and expose /api/connect/v1. |
| `NWEB_OIDC_CLIENTS` | string |  | — | — | 登记的应用，分号分隔，每个「client_id\|名字\|回调地址(逗号分隔)\|密钥」；密钥留空＝原生 App（只靠 PKCE）。 | Registered apps, semicolon separated: client_id\|name\|redirect URIs (comma separated)\|secret (empty = native app, PKCE only). |
| `NWEB_OIDC_BRAND` | string |  | `TYDD` | `TYDD` | OpenID 登录页上显示的名字。 | Name shown on the OpenID sign-in page. |
| `NWEB_CORS_ORIGINS` | string |  | — | — | 允许跨站调用 API 的完整来源，以逗号分隔。 | Allowed cross-origin API origins, comma-separated. |
| `NWEB_NVIEW_FRAME_SRC` | string |  | `'self' https:` | — | NView 可嵌入的来源，以空格或逗号分隔，例如 'self' https://panel.example.org。 | Frame sources for NView, separated by spaces or commas, e.g. 'self' https://panel.example.org. |
| `NWEB_IMG_PROXY` | boolean |  | `on` | `on` | 代理动态正文中外部 HTTPS 图片。 | Proxy external HTTPS images in posts. |
| `NWEB_SVC_PHOTOS` | string |  | — | — | 照片服务的显示名。可填写单个名称，或 en:Cinema\|zh:影院\|ja:シアター 这样的分语言名称。 | Display name of the photo service. Use one name or en:Cinema\|zh:影院\|ja:シアター. |
| `NWEB_SVC_PHOTOS_SLUG` | string |  | — | — | 照片服务的 URL 路径段，使用 1–32 个小写字母、数字或连字符。留空时从服务名推导。 | URL segment for the photo service, 1–32 lowercase letters, digits or hyphens. Defaults to a slug based on the service name. |
| `NWEB_SVC_VIDEOS` | string |  | — | — | 视频服务的显示名。可填写单个名称，或 en:Cinema\|zh:影院\|ja:シアター 这样的分语言名称。 | Display name of the video service. Use one name or en:Cinema\|zh:影院\|ja:シアター. |
| `NWEB_SVC_VIDEOS_SLUG` | string |  | — | — | 视频服务的 URL 路径段，使用 1–32 个小写字母、数字或连字符。留空时从服务名推导。 | URL segment for the video service, 1–32 lowercase letters, digits or hyphens. Defaults to a slug based on the service name. |
| `NWEB_SVC_POSTS` | string |  | — | — | 动态服务的显示名。可填写单个名称，或 en:Cinema\|zh:影院\|ja:シアター 这样的分语言名称。 | Display name of the post service. Use one name or en:Cinema\|zh:影院\|ja:シアター. |
| `NWEB_SVC_POSTS_SLUG` | string |  | — | — | 动态服务的 URL 路径段，使用 1–32 个小写字母、数字或连字符。留空时从服务名推导。 | URL segment for the post service, 1–32 lowercase letters, digits or hyphens. Defaults to a slug based on the service name. |
| `NWEB_SVC_CHAT` | string |  | — | — | 聊天服务的显示名。可填写单个名称，或 en:Cinema\|zh:影院\|ja:シアター 这样的分语言名称。 | Display name of the chat service. Use one name or en:Cinema\|zh:影院\|ja:シアター. |
| `NWEB_SVC_CHAT_SLUG` | string |  | — | — | 聊天服务的 URL 路径段，使用 1–32 个小写字母、数字或连字符。留空时从服务名推导。 | URL segment for the chat service, 1–32 lowercase letters, digits or hyphens. Defaults to a slug based on the service name. |

容器内的 `NWEB_BRAND` 由 Compose 设为 `/run/nweb-brand`。`NWEB_BRAND_DIR` 选择宿主机目录。其他可选媒体和助手服务也可在管理员界面配置。

配置定义在 [deployment-schema.json](backend/src/deployment-schema.json)。在仓库根目录运行 `node deploy/generate.mjs` 更新模板和文档，运行 `node deploy/generate.mjs --check` 检查生成物是否过期。
<!-- END generated deployment guide -->

## 完成标准 · Definition of done

改了任何界面、样式或会影响显示的后端返回，交回前（给人看截图、录屏，或上线、交审之前）必须先过视觉检查，**退出码 0 才算过**：

```sh
tools/visual-check/run.sh a        # 验收 A；b = 验收 B；canary = Canary（只读）
```

- 配置在 `tools/visual-check/`（`gen_config.py` 生成 `nweb.json`；状态×尺寸用 `--list` 看）。工具本体是 Digitaq Developer 仓库的 `tools/visual-check/`，这里不复制；账号运行时取自保险库测试账号，不进仓库。
- 圆角规则（T-147，`rules.radiusSpec`）：页面上出现 `.seg`（旧分段按钮）、或可点控件的圆角既不是胶囊也不在设计规范圆角表里，都算错误。几项的切换、排序、筛选用 `segm()`（一枚文字胶囊，点开标题菜单一样的菜单）；规则的测试在 `tools/visual-check/test_radius.py`。
- 有错误就修，不改白名单充数；白名单（`gen_config.py` 的 `IGNORE`）只放有理由的例外，每条写理由。
- 发版（编号版 `tools/versioning/`）：`release.sh` 打标签前真跑前端自测、后端全量单元测试、后端冒烟和外壳点按；`deploy-all.sh` 先发验收 A、B 并对它们跑三屏冒烟（手机、iPad、电脑宽的 `run.sh`）才发 Canary，Canary 发完再跑一次，`--promote` 动正式实例前对 Canary、A、B 再跑。任一不过就停（t_3a0dee4c）。冒烟的判据是和同一个站改前在跑的版本逐屏比、只拦新增（存量照列不拦），口径与 Developer 发版显示预检相同（t_6b01c324）。
- 报告（`report.json`、`index.html`）随交回写明路径；通过后仍要自己看一遍 `index.html`，工具只认矩形，颜色、对齐、内容对不对要人眼。
