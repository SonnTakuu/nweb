# NWEB backend

一个 Node.js 进程提供网页和 API，SQLite 保存实例数据。部署请从[项目 README](../README.md) 开始。服务目录包含 [compose.yaml](../deploy/compose.yaml)、[环境配置](../deploy/.env.example) 和自己的品牌目录。

## 本地检查

使用支持内置 SQLite 的 Node.js 22.13 或更新版本，在本目录运行以下命令。

```sh
npm ci
npm test
npm run smoke
(cd connector && npm test)
python3 -m unittest discover -s pm-cli/tests
```

连接真实媒体和地理服务的测试使用 `npm run test:live`。健康接口为 `GET /api/health`。

## 从 Memos 0.26.2 导入

准备同一时点的 SQLite 离线副本和本地附件，保留附件在副本中的目录结构。备份目标实例的数据目录并停止该实例，再运行镜像自带的脚本。以下命令假设副本只读挂载在 `/snapshot`，目标数据卷挂载在 `/data`。

```sh
node --no-warnings scripts/import-memos.mjs --source /snapshot --target /data
node --no-warnings scripts/import-memos.mjs --source /snapshot --target /data --apply
```

可追加 `--verify` 到第一条命令，单独核对已导入的目标。源副本使用官方布局 `memos_prod.db` 和原相对路径的本地附件。

第一条命令预检和统计，第二条写入并核对。切换时使用同一来源的新离线副本和原目标卷再执行。正常的 Memos bcrypt 密码可直接登录。

报告中，`legacyIdReactions` 统计按源 `memo.id` 匹配到动态的旧格式反应。`skippedReactions` 统计找不到目标动态的反应，`skippedReactionIds` 列出源反应 ID。`quarantinedAttachments` 统计作者和动态均缺失的附件，`quarantinedAttachmentIds` 列出源附件 ID。文件保存在目标卷的 `quarantine/memos-import/`，应用中不可见。`--verify` 逐个核对隔离文件的大小和 SHA-256，字节数计入 `verifiedBytes`。报告仅含计数、数字状态和源 ID。

在装有 Docker 的开发机上运行 `docker pull neosmemo/memos:0.26.2` 和 `npm run test:import-memos`，可用一次性 Memos 实例重现整个流程。测试使用自己生成的账号、动态和图片。
