/* list-engine.js —— NWEB 窗口化列表（wv）与缩略图重试、网速取样：照片、视频、动态各页共用的旧引擎。
   不属于「照片网格组」：照片时间线、文件夹、收藏、最近已改用底座 LazyGrid，不再调用 wv；视频首页与片库（t_4c3d1660）、视频详情等页还在用，所以原样留在这里，不登记进 tools/layout-migrated.json，由那些页的卡迁。
   T-411 照片网格组（t_872bfe33）从 photo-grid.js 的 grid 段切出；调试条 dqdbg（?dqdbg=1 才出现、position:fixed 的诊断浮层）随照片组迁移删除。 */
/*@@seg:wv*/
/* ---- 窗口化列表 ---- */
function wv(o){o.i=WV.length;o.nodes={};o.r0=o.r1=-1;WV.push(o);return'<div class="wv" id="wv'+o.i+'"><div class="'+o.cls+' wvg"></div></div>'}
function wvmount(){WV.forEach(function(W){W.el=$("wv"+W.i);W.g=W.el&&W.el.firstChild;W.cols=0});wvpaint(true);lzfill($("view"));wvwatch()}
function wvwatch(){if(!window.ResizeObserver)return;if(wvwatch.ro)wvwatch.ro.disconnect();else wvwatch.ro=new ResizeObserver(function(){var ch=false;WV.forEach(function(W){if(W.g&&W.g.isConnected&&W.g.clientWidth&&W.g.clientWidth!==W.w){W.cols=0;ch=true}});if(ch)wvpaint(true)});WV.forEach(function(W){if(W.g)wvwatch.ro.observe(W.g)})}
function wvmeasure(W){var g=W.g,cs=getComputedStyle(g),cols=cs.gridTemplateColumns.split(" ").filter(function(x){return/px$/.test(x)}).length||1,num=function(v){return parseFloat(v)||0};
 var m=$("view");W.top=W.el.getBoundingClientRect().top-m.getBoundingClientRect().top+m.scrollTop;   /* 列表在滚动内容里的位置：量一次存下，滚动时不再读布局 */
 W.cols=cols;W.rg=num(cs.rowGap);W.pt=num(cs.paddingTop);W.pb=num(cs.paddingBottom);W.w=g.clientWidth;
 if(W.sq){var cw=(g.clientWidth-num(cs.paddingLeft)-num(cs.paddingRight)-num(cs.columnGap)*(cols-1))/cols;W.rh=cw*W.sq+W.rg;return}
 W.rh=0;if(!W.items.length)return;var n=wvnode(W,0,true);g.appendChild(n);W.rh=n.offsetHeight+W.rg;g.removeChild(n)}
function wvnode(W,i,probe){var tp=document.createElement("template");tp.innerHTML=W.cell(W.items[i],i);var nd=tp.content.firstChild;if(!probe&&!WVF.fast)lzon(nd);return nd}
function lzon(nd){[].forEach.call(nd.querySelectorAll("img[data-src]"),function(im){im.src=im.dataset.src;im.removeAttribute("data-src")})}
/* 存储慢（阵列忙）时缩略图 / 预览图取不到（超时、502）不能一直是破图：自动退避重试，直到取到；多次不成就在格子上写「存储较忙，稍后自动重试」，之后每分钟再试一次。离开屏幕（节点被摘掉）就不再试；地址里没有 v=（条目本来就没有这张图）的不试。 */
(function(){var RE=/\/api\/(?:public\/)?photos\/[^\/?#]+\/image\?(?:[^#]*&)?size=(?:thumb|preview)&(?:[^#]*&)?v=/,FAST=[1500,4000,9000,16000,30000];
 function base(u){return u.split("&rt=")[0]}
 document.addEventListener("error",function(ev){var im=ev.target;if(!im||im.tagName!=="IMG")return;var src=im.getAttribute("src")||"";if(!RE.test(src))return;
  var b=base(src),n=im.dataset.rb===b?(+im.dataset.rn||0):0;im.dataset.rb=b;im.dataset.rn=n+1;clearTimeout(im._rt);
  if(n>=FAST.length){var p=im.parentElement;if(p)p.setAttribute("data-busy",t("photos.storageBusy"))}
  im._rt=setTimeout(function(){var cur=im.getAttribute("src");if(!im.isConnected||!cur||base(cur)!==b)return;im.src=b+"&rt="+(n+1)},n<FAST.length?FAST[n]:60000)},true);
 document.addEventListener("load",function(ev){var im=ev.target;if(!im||im.tagName!=="IMG"||!im.dataset||!im.dataset.rb)return;delete im.dataset.rb;delete im.dataset.rn;var p=im.parentElement;if(p&&p.hasAttribute("data-busy"))p.removeAttribute("data-busy")},true)})();
function lzfill(root){if(!root)return;[].forEach.call(root.querySelectorAll("img[data-src]"),function(im){if(im.closest(".wv"))return;im.src=im.dataset.src;im.removeAttribute("data-src")})}
function wvdrop(nd){[].forEach.call(nd.querySelectorAll("img"),function(im){if(im.getAttribute("src")&&!im.complete)im.removeAttribute("src")});nd.remove()}   /* 还没下完的图：去掉 src，请求随之取消 */
function wvpaint(force,st,vh){var m=$("view");if(!m||!WV.length)return;if(st==null){st=m.scrollTop;vh=m.clientHeight||innerHeight}
 WV.forEach(function(W){if(!W.el||!W.el.isConnected||!W.g)return;var n=W.items.length;if(force||!W.cols||!W.rh)wvmeasure(W);if(!W.rh){W.el.style.height="0";return}
  var rows=Math.ceil(n/W.cols);W.el.style.height=(rows?W.pt+rows*W.rh-W.rg+W.pb:0)+"px";
  var y0=st-W.top,r0=Math.min(rows,Math.max(0,Math.floor((y0-vh)/W.rh))),r1=Math.max(r0,Math.min(rows,Math.ceil((y0+vh*2)/W.rh)));
  if(!force&&r0===W.r0&&r1===W.r1&&n===W.n)return;W.r0=r0;W.r1=r1;W.n=n;
  var a=r0*W.cols,b=Math.min(n,r1*W.cols),keep={},f=document.createDocumentFragment();
  for(var i=a;i<b;i++){var k=W.items[i].id,nd=W.nodes[k]||wvnode(W,i);keep[k]=nd;f.appendChild(nd)}
  for(var k2 in W.nodes)if(!keep[k2])wvdrop(W.nodes[k2]);W.nodes=keep;
  W.g.style.transform="translateY("+r0*W.rh+"px)";W.g.appendChild(f)})}
function wvscroll(){var m=$("view"),now=performance.now(),y=m.scrollTop,vh=m.clientHeight,sh=m.scrollHeight,dt=now-WVF.ts;if(dt>0&&dt<200)WVF.fast=Math.abs(y-WVF.y)/dt>vh*2.5/1000;WVF.y=y;WVF.ts=now;   /* 先读完布局再改 DOM，避免强制同步布局 */
 if(LMpri&&sh-y-vh<vh*1.5&&LMcur.indexOf(LMpri.key)>=0)lsload(LMpri,true);if(WV.length)wvpaint(false,y,vh);clearTimeout(WVF.t);WVF.t=setTimeout(function(){WVF.fast=false;WV.forEach(function(W){for(var k in W.nodes)lzon(W.nodes[k])})},120)}
/* 某个条目的状态变了（收藏、已读）：屏幕上它的格子就地换角标 */
function wvref(id){WV.forEach(function(W){var nd=W.nodes[id];if(!nd)return;var it=LMI[id],b=nd.querySelector(".bdw,.tlm");if(b)b.remove();if(it&&W.badge){var h=W.badge(it);if(h)nd.insertAdjacentHTML("beforeend",h)}})}
document.addEventListener("load",function(e){var im=e.target;if(im.tagName!=="IMG")return;var p=im.parentNode;
 if(p&&p.classList&&(p.classList.contains("lz")||im.classList.contains("lvp")))im.classList.add("ok");
 if(PV.lv&&p&&p.dataset&&p.dataset.lvi!=null&&p.parentNode&&p.parentNode.id==="pvs"){var it=PV.lv.items[+p.dataset.lvi];if(it&&(im.classList.contains("lvp")||it.kind==="video"))PV.shown=it.id;if(im.classList.contains("lvp"))netsample(im.currentSrc||im.src)}},true);
addEventListener("resize",function(){WV.forEach(function(W){W.cols=0});wvpaint(true)});
(function(){var lw=innerWidth,t=0,fix=function(){var w=innerWidth;if(w===lw)return;lw=w;var m=$("view");if(!m)return;var L=m.querySelectorAll(".grid");if(!L.length)return;var st=m.scrollTop;
  [].forEach.call(L,function(g){g.style.display="none"});void m.offsetHeight;[].forEach.call(L,function(g){g.style.display=""});void m.offsetHeight;m.scrollTop=st};
 var soon=function(){clearTimeout(t);t=setTimeout(fix,300)};addEventListener("resize",soon);if(window.visualViewport)visualViewport.addEventListener("resize",soon)})();
/* 网速：取一张预览图的实际下载速度（够大才算），没有就用浏览器自己的估计（navigator.connection.downlink） */
function netsample(u){try{var e=performance.getEntriesByName(u).pop();if(e&&e.transferSize>60000&&e.duration>0)NETBW=e.transferSize/e.duration}catch(_){}}
function netfast(){if(NETBW!=null)return NETBW>=1500;var c=navigator.connection;return!!(c&&c.downlink&&c.downlink>=10)}   /* 1500 字节/毫秒 ≈ 12 Mbps */
function lwantOrig(){if(!meU())return false;if(S.set.pvorig)return true;   /* 设置「优先看原图」：任何网络都加载原图 */var k=netkind();if(k==="cellular")return!!S.set.cell;if(k)return true;return netfast()}
