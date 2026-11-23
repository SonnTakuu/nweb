# 源码维护 · Source maintenance

私有开发仓库（原工作区内的 `_oss/nweb/`）是 NWEB 唯一维护源。Web 改在 `frontend/`，服务和测试改在 `backend/`。原工作区的 `src/` 已冻结，仅供查阅历史。旧白名单导出脚本保留作历史记录。

The private development repository is the source of truth for NWEB. Make web changes in `frontend/` and service or test changes in `backend/`. The original workspace’s `src/` tree and its old export process are frozen for historical reference.

- **品牌 · Brands**　仓库只收录 `brands/example/`。网页镜像使用中性构建，部署时挂载实例品牌。构建指定品牌的离线网页时，从 `frontend/` 运行 `NWEB_BRAND=/path/to/brand python3 -B build.py`。Keep instance branding, credentials and private addresses outside Git.
- **运行配置 · Configuration**　修改 `backend/src/deployment-schema.json` 后，在仓库根运行 `node deploy/generate.mjs`，提交同步生成的文档和示例。Run the generator with `--check` to verify the generated files.
- **验证 · Verification**　在 `backend/` 运行 `npm ci` 和 `npm test`。在仓库根运行 `docker build -t nweb:local .`，验证网页和服务能一起打包。Check changes against the example brand and the affected instance configurations before upgrading.

## 每次发版后更新公开副本

只在私有仓库开发。每次发布后，锁定已发布的提交，用 git archive 导出到空目录。对完整导出树执行维护侧安全扫描和私有标识检查，逐项核准提示；有未解释的命中就停止。首次只从导出文件建立一个无父提交的新仓库；后续只在独立的公开副本中提交导出文件的增删改。绝不复制私有 .git、分支、标签或历史，不从开发目录向公开仓库推送。发布后匿名读回提交及文件。
