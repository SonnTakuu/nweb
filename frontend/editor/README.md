# editor/：共享编辑器的镜像（不要手改）

动态发布面板与聊天输入用的 Markdown 可视化编辑器，正本在素材库 `digitaq-kit/components/md-editor`（条目 mod.md-editor）。
这里只放同步来的打包产物（dist/）和 UPSTREAM；样式镜像在 `kit/web/md-editor.css`（nweb.tpl.html 里 `/*{{KIT:web/md-editor.css}}*/`）。

- 更新：改 `frontend/kit/KIT_PIN` 后跑 `python3 ~/DigitaqAgent/digitaq-kit/tools/kit_pin.py sync --repo .`（FILES 里已列 editor/dist 两个文件和 vendor/nwedit-LICENSES.txt，样式镜像在 `kit/web/md-editor.css`，nweb.tpl.html 里 `/*{{KIT:md-editor.css}}*/`）
- 核对没被手改：`kit_pin.py verify --repo .`
- Markdown 渲染扩展（vendor/md：KaTeX、Mermaid、highlight.js）的生成脚本也在素材库那边（build-md.mjs）。
