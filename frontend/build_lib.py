import re, json, os, glob, sys
def inner(n):
    s=open(f"package/icons/{n}.svg").read(); s=re.sub(r"<!--.*?-->","",s,flags=re.S); m=re.search(r"<svg[^>]*>(.*)</svg>",s,re.S); return re.sub(r"\s+"," ",m.group(1)).strip()
def ic(n):
    if not os.path.exists(f"package/icons/{n}.svg"): sys.stderr.write(f"!! 图标不存在: {n}\n"); n="circle-help"
    return f'<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{inner(n)}</svg>'
def icons(t):
    t=re.sub(r"\{\{i:([a-z0-9-]+)\}\}",lambda m:ic(m.group(1)),t)
    return re.sub(r"\{\{I:([a-z0-9-]+)\}\}",lambda m:json.dumps(ic(m.group(1))),t)
only=sys.argv[1:]            # 可选：只打包指定片段，方便单独调试
frs=sorted(glob.glob("lib/sections/*.html"))
if only: frs=[f for f in frs if any(o in f for o in only)]
secs="\n".join(open(f).read() for f in frs)
E4="<i></i><i></i><i></i><i></i>"
html=f'''<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>NWEB Glass 素材库</title>
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<style>
{open("lib/core.css").read()}
{open("lib/site.css").read()}
</style></head><body>
<div id="app">
<div class="edge">{E4}</div>
<div class="top">
  <button class="glass round press" id="sbtn" data-side="1" aria-label="显示边栏" aria-controls="side">{{{{i:panel-left}}}}</button>
  <button class="tone" id="ttl" aria-haspopup="menu" aria-expanded="false"><span id="tt"></span><i>{{{{i:chevron-down}}}}</i></button>
  <span class="grow"></span>
  <button class="glass round press" id="fbtn" aria-label="搜索" aria-expanded="false" aria-controls="find">{{{{i:search}}}}</button>
</div>
<div class="glass cap find" id="find" role="search">{{{{i:search}}}}<input id="q" type="search" placeholder="搜索组件" aria-label="搜索组件" autocomplete="off"><button data-find="0" aria-label="关闭搜索">{{{{i:x}}}}</button></div>
<script>
{open("lib/pre.js").read()}
</script>
<main id="view">
{secs}
</main>
<div class="edge bot">{E4}</div>
<div class="bar"><div class="glass cap tabs" role="tablist" id="tabs" style="--n:5"><span class="pill"></span></div></div>
<div class="glass cap tbar" role="tablist" id="tbar"></div>
<div class="shade" id="shade"></div>
<aside class="glass side" id="side" aria-label="导航"><div class="hb"><button class="glass round press" data-side="0" aria-label="收起边栏">{{{{i:panel-left}}}}</button></div><nav id="tree"></nav></aside>
<div class="glass menu" id="menu" role="menu" hidden></div>
<div class="ov" id="ov"></div>
</div>
<script>
{open("lib/core.js").read()}
{open("lib/site.js").read()}
</script>
</body></html>'''
os.makedirs("out",exist_ok=True)
dst="out/lib.html" if not only else "out/lib-part-"+only[0]+".html"
open(dst,"w").write(icons(html)); print(dst,len(html)//1024,"KB,",len(frs),"个片段,",secs.count('class="demo'),"个示例")
