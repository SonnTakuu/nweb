// 打包：src/index.js → dist/nwedit.min.js（IIFE，全局 NWEDIT），并收集各依赖包的许可证到 dist/LICENSES.txt
import { build } from "esbuild";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
const shim = { name: "entities-shim", setup(b) { b.onResolve({ filter: /^entities$/ }, () => ({ path: new URL("./src/entities-shim.js", import.meta.url).pathname })); } };
const r = await build({ plugins: [shim], entryPoints: ["src/index.js"], bundle: true, minify: true, format: "iife", globalName: "NWEDIT", target: ["es2020"], outfile: "dist/nwedit.min.js", metafile: true, legalComments: "none" });
const used = new Set();
for (const f of Object.keys(r.metafile.inputs)) { const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(f); if (m) used.add(m[1]); }
let lic = "NWEB 动态编辑器（kit/editor）内联的第三方代码及其许可证。\n打包工具：esbuild（不进产物）。\n\n";
const rows = [];
for (const p of [...used].sort()) {
  const j = JSON.parse(readFileSync(`node_modules/${p}/package.json`, "utf8"));
  const lf = readdirSync(`node_modules/${p}`).find((x) => /^licen[cs]e/i.test(x));
  rows.push(`${p}@${j.version} ${j.license}`);
  lic += `==== ${p} ${j.version} (${j.license}) ====\n` + (lf ? readFileSync(`node_modules/${p}/${lf}`, "utf8").trim() : "(包里没有许可证文件)") + "\n\n";
}
writeFileSync("dist/LICENSES.txt", lic);
const js = readFileSync("dist/nwedit.min.js");
console.log("包：" + rows.join("，"));
console.log(`nwedit.min.js ${js.length} 字节；gzip ${gzipSync(js, { level: 9 }).length} 字节`);
