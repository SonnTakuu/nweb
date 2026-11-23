// Markdown 渲染扩展的按需加载文件（KaTeX、Mermaid、highlight.js）→ ../vendor/md/assets/…，由 build.py 复制到各站点的 /assets/。
// 不内联进 index.html：Mermaid 的 ESM 版按图表类型分块（共 5 MB+），只在正文里出现时由页面从同源加载需要的块。
import { build } from "esbuild";
import { cpSync, rmSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { gzipSync } from "node:zlib";
const OUT = "../vendor/md/assets";
rmSync("../vendor/md", { recursive: true, force: true }); mkdirSync(OUT + "/katex/fonts", { recursive: true }); mkdirSync(OUT + "/mermaid/chunks/mermaid.esm.min", { recursive: true });
const K = "node_modules/katex/dist";
cpSync(K + "/katex.min.js", OUT + "/katex/katex.min.js"); cpSync(K + "/katex.min.css", OUT + "/katex/katex.min.css");
for (const f of readdirSync(K + "/fonts")) if (f.endsWith(".woff2")) cpSync(K + "/fonts/" + f, OUT + "/katex/fonts/" + f);
const MM = "node_modules/mermaid/dist";
cpSync(MM + "/mermaid.esm.min.mjs", OUT + "/mermaid/mermaid.esm.min.mjs");
for (const f of readdirSync(MM + "/chunks/mermaid.esm.min")) if (f.endsWith(".mjs")) cpSync(MM + "/chunks/mermaid.esm.min/" + f, OUT + "/mermaid/chunks/mermaid.esm.min/" + f);
writeFileSync("src/hljs-entry.js", 'import hljs from "highlight.js/lib/common"; window.hljs = hljs;\n');
await build({ entryPoints: ["src/hljs-entry.js"], bundle: true, minify: true, format: "iife", target: ["es2020"], outfile: OUT + "/hljs.min.js", legalComments: "none" });
// 许可证：katex、highlight.js、mermaid 及 mermaid 打进产物的全部依赖（npm ls 列出的生产依赖树）
const tree = JSON.parse(execSync("npm ls --all --omit=dev --json", { encoding: "utf8" }));
const seen = new Map();
const top = { dependencies: Object.fromEntries(Object.entries(tree.dependencies).filter(([n]) => ["mermaid", "katex", "highlight.js"].includes(n))) };
(function walk(d) { for (const [n, v] of Object.entries(d.dependencies || {})) { if (!["prosemirror", "markdown-it"].some((x) => n.startsWith(x)) && v.version) seen.set(n + "@" + v.version, n); walk(v); } })(top);
let lic = "NWEB 的 Markdown 渲染扩展（/assets/katex、/assets/mermaid、/assets/hljs.min.js）包含的第三方代码及其许可证。\n\n";
const rows = [];
for (const [id, n] of [...seen.entries()].sort()) {
  let dir = null; for (const c of [`node_modules/${n}`, ...readdirSync("node_modules").filter((x) => existsSync(`node_modules/${x}/node_modules/${n}`)).map((x) => `node_modules/${x}/node_modules/${n}`)]) { if (existsSync(c + "/package.json") && JSON.parse(readFileSync(c + "/package.json")).version === id.split("@").pop()) { dir = c; break; } }
  if (!dir) continue;
  const j = JSON.parse(readFileSync(dir + "/package.json")), lf = readdirSync(dir).find((x) => /^licen[cs]e/i.test(x));
  rows.push(`${id} ${j.license || "?"}`);
  lic += `==== ${id} (${j.license || "?"}) ====\n` + (lf ? readFileSync(dir + "/" + lf, "utf8").trim() : "(包里没有许可证文件)") + "\n\n";
}
writeFileSync("../vendor/md-LICENSES.txt", lic);
const sz = (f) => { const b = readFileSync(f); return `${b.length} 字节（gzip ${gzipSync(b, { level: 9 }).length}）`; };
console.log("katex.min.js", sz(OUT + "/katex/katex.min.js"), "；css", sz(OUT + "/katex/katex.min.css"));
console.log("hljs.min.js", sz(OUT + "/hljs.min.js"));
console.log("mermaid 入口", sz(OUT + "/mermaid/mermaid.esm.min.mjs"));
console.log("许可证条目", rows.length, "：", [...new Set(rows.map((r) => r.split(" ").pop()))].join("、"));
