/* 读模板源码并把页面文件（frontend/pages/）里的段按 pages_inline.py 的规则原位换回，和构建时一样（T-411：页面代码抽出后，读模板的测试用它） */
const fs = require("node:fs"), path = require("node:path");
module.exports = function readTemplate() {
  const dir = path.join(__dirname, "../pages"), segs = {};
  for (const f of fs.readdirSync(dir)) {
    if (!/\.(js|css)$/.test(f)) continue;
    const t = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of t.matchAll(/\/\*@@seg:(\w+)\*\/\n([\s\S]*?)(?=\/\*@@seg:|$)/g)) segs[f + "#" + m[1]] = m[2].replace(/\n$/, "");
  }
  return fs.readFileSync(path.join(__dirname, "../nweb.tpl.html"), "utf8").replace(/\/\*\{\{PAGE:([\w.\-]+#\w+)\}\}\*\//g, (_, k) => segs[k]);
};
