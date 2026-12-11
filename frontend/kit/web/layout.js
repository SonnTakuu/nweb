/* layout.js —— 布局容器（web/layout.css）需要脚本的五件事；别的量位置一律不写（接口约定.md 第〇条）。量位置的事在整个 SDK 里只许出现在这里和 tier.js。
   1. 标签栏收起：按滚动方向给 <html> 加／去 .dq-tab-min（SwiftUI tabBarMinimizeBehavior(.onScrollDown)）；页面里有 [data-c=TabAccessory] 或根上写了 data-minimize 才起作用。
   2. 大标题／行内标题：IntersectionObserver 看 [data-c=NavTitle] 还在不在滚动区的视野里，只切 NavigationStack 上的 .dq-title-inline。
   3b. DQLayout.page(滚动区, 方向)：翻一屏（方向 -1 上一屏、1 下一屏，-2 回顶、2 到底），屏高在这里量，页面（PageUp／PageDown／Home／End 键）不量。\n   3. DQLayout.scrollTo(容器, id, "top"|"center")：滚到 data-scroll-id＝id 的那一项，只调 scrollIntoView（scroll-padding 已经是 inset）。
   4. --kb：外壳没有原生桥给键盘高度（window.NWEB_NATIVE 不存在）时，用 visualViewport 算键盘高度写 --kb。
   5. 转屏／改窗口大小：WebKit 没有滚动锚定，尺寸一变滚动区里上面的东西高度变了，看的那一刻就跳（Duo 内屏竖→横→竖跳约一小时）。平时记下顶上那一项（data-scroll-id）和它离顶的距离，
      尺寸变完按它复位；这一阵子由尺寸变化引起的滚动不当成用户下滚（不误触发标签栏收起）。
     6. scrollPosition 双向（横向分页）：[data-c=ScrollView][data-paging] 里带 data-scroll-id 的项，IntersectionObserver 看哪一项占了视野大半，回报成滚动区上的 data-scroll-position＝id，并派发 dqscrollposition（detail:{id}）；
      写回用 DQLayout.scrollTo(容器,id)。不读坐标。
   7. 大标题跟着「当前看得见的竖向滚动区」：NavigationStack 写 data-title-follow="visible"（看板每列各自滚、没有整页一个滚动区）时，哪个竖向滚动区在滚就用它的滚动位置切 .dq-title-inline；翻页（dqscrollposition）后改用新那一页里滚动区的位置。
   8. 保锚点 ScrollView data-anchor：keep＝内容重画（整块换掉）、图片加载撑高时，保住正在看的那一项（用 5 的记锚 note／put，按 data-scroll-id）；
      bottom-if-at-end＝原来滚在底，新内容进来就跟到底（defaultScrollAnchor(.bottom)），不在底就不动；首次出现时如果有溢出先落在底。
   9. NavigationStack data-title-follow=self：标题只认自己的 NavTitle、自己的第一个滚动区（不穿进里面嵌套的另一个 NavigationStack）。
   10. 下拉关：Sheet data-dismiss=drag、FullScreenCover data-dismiss=swipe-down——往下拖整层跟手（写 --dq-drag／--dq-s／--dq-bg，CSS 画），松手过阈值（距离 >100 或速度 >0.6px/ms）派发 dqdismiss（可取消；全屏层没人拦就去掉 data-open），否则弹回。
   11. 全屏层 data-zoomable：捏合（两指）、双击放大（2.5×）、放大后单指／鼠标拖动；写 Media 上的 --dq-z／--dq-px／--dq-py，放大着时全屏层写 data-zoomed（分页、下滑关停）；Ctrl＋滚轮（触控板捏合）也能放大。
   12. 呈现栈：DQLayout.present(层, {source}) 打开、DQLayout.dismiss(层?) 只关最上一层；每层 pushState 一条历史，系统返回、Esc、[data-dq-close]（竖轴上的关闭键）都只关最上一层；层上写 data-source-id＝缩略图上的同名 data-source-id，打开、关闭时用 View Transitions 从原图放大、缩回。
       「全屏」键 [data-dock-toggle]：切 data-dock-full。Inspector data-resizable：自动加拖柄 [data-c=InspectorResizer]，拖宽、方向键调宽，夹在 data-width-min／max 和「主内容至少留 data-min-content」之间，派发 dqresize。
   13. 哨兵 [data-c=Sentinel]（无限滚动，T-409）：放在滚动区的头或尾；IntersectionObserver 看它进了「视野外 data-margin px（默认 500）」就在它身上派发 dqnear（冒泡，detail:{edge,sentinel}，edge＝data-edge，默认 bottom）。\n       页面只听这个事件；加载中写 data-busy、没有更多了写 data-done（都不再派发）；滚动区里内容一变就自动重新判一次（还在范围内会再派发）。\n   14. 锚定 data-anchor-to（Popover .dq-po、Menu .menu 共用）：pointer＝指针最近一次按下／右键的位置｜selection＝文字选区（Range）｜CSS 选择器＝某个元素。浮层一打开（去掉 hidden）就按它摆好（固定定位、夹在屏内、放不下翻到另一侧、popover 箭头对准），\n       页面不量坐标、不写 1px 锚点。selection 模式由本脚本自己开合：选区非空（且在 data-anchor-in 选择器里，默认不限）就显示并派发 dqselect（detail:{text,range}），选区没了就收。DQLayout.anchor(浮层, 目标, {placement}) 可手动摆，目标可以是元素、Range、Selection、事件、{x,y}。\n   15. textarea[data-autogrow] 自动长高：CSS 用 field-sizing:content；不支持的浏览器由这里按内容高写 height（输入时、页面改了值调 DQLayout.grow(textarea)）。\n   16. AvatarStack data-max＋data-total：只留前 max 个头像，其余收起，末尾补「+N」（N＝total－max；不写 data-total 就按子项数）。\n   17. LazyGrid（T-411）：DQLazyGrid.mount(el,{sections:[{id,title,count}],cell,release})——按段虚拟化网格（视野附近的段变了派发 dqlazyrange，页面据此取数据；顶栏下面最靠上的那一段变了派发 dqlazytop，detail:{id,index}，页面据此写地址／标题）：容器宽量一次定列数（--dq-lg-cols）、只画视野上下各 --dq-lg-overscan 屏的格，段元素高度由 CSS 固定，段头吸顶（Section[data-sticky]）；页面只给每段条数和一格怎么画。\n   18. ScrubBar（T-411）：[data-c=ScrubBar] 竖向滑块：拖动／点轨道／键盘把滚动区滚到对应比例，写 --dq-sb-p 摆滑块、气泡写最靠顶那一项的 data-label，派发 dqscrub；DQScrubBar.set(bar,ticks) 按数据画刻度。\n   19. 近底加载（T-411）：ScrollView data-load-more[=提前量]——滚动区尾自动放一个 Sentinel（data-auto），到了就在滚动区上派发 dqnearend；data-busy／data-done 写在滚动区上。\n   20. ViewThatFits[data-fit=content]（按内容宽选候选，不看固定台阶）：候选从大到小，容器里逐个试，第一个放得下（候选自己没溢出、里面带省略号的文字没被截断）的写 data-fit-on 显示，最后一个兜底；容器宽窄、文字、字体变了自动重判（派发 dqfit，detail:{index}），页面不读 scrollWidth。\n   21. 夹取 data-avoid="选择器,选择器"（Popover／Menu，和 data-anchor-to 一起写）：浮层最大高度夹在这些兄弟控件之间——中线在屏幕上半的控件取底边、下半的取顶边（各留 data-avoid-gap px，默认 8），放不下的在浮层里滚动；控件显示／隐藏、尺寸变了自动重夹，页面不量。\n   22. 当前段回报（T-409）：竖向 ScrollView data-scroll-report=top＋data-scroll-offset=<px>——第一项底边减 offset 仍在（滚动区上沿＋scroll-padding-top）线下的 [data-scroll-id]，变了派发 dqscrollposition（detail:{id,report:"top"}），写 data-scroll-position。
   23. 压线淡出（T-409）：ScrollView[data-under="选择器"][data-under-class]，线＝上沿＋scroll-padding-top＋2px，过线的后代带类（缺省 dq-under），线上一屏内也判，只观察那一带；首帧同步定初值（data-under-init 存在两帧）。
   24. DQLayout.reveal(滚动区,项,{block:"start"|"nearest"|"end"|"center",smooth}) 认 scroll-padding／scroll-margin（第三参数是布尔＝老用法不变）；DQLayout.mark(滚动区)→{id,d}｜null、DQLayout.restore(滚动区,记录)＝5 的记锚／复位公开。
   页面不用调用别的：新出现的容器由 MutationObserver 自动接上，DQLayout.bind(根) 可手动再接一次。 */
(function(){
"use strict";
var D=document,R=D.documentElement;
function qa(s,r){return[].slice.call((r||D).querySelectorAll(s))}
function inset(sc){return parseFloat(getComputedStyle(sc).scrollPaddingTop)||0}   /* scroll-padding-top＝--dq-inset-top 算出的像素，只在这里读 */
function minOn(){return!!D.querySelector("[data-c=TabAccessory],[data-minimize=onScrollDown]")}
/* 1 标签栏收起 */
var RZ=0;   /* 转屏／改窗口大小后这一刻之前引起的滚动，不是用户滚的（见 5） */
D.addEventListener("scroll",function(e){var sc=e.target;if(!sc||sc.nodeType!==1||sc.getAttribute("data-c")!=="ScrollView"||sc.getAttribute("data-axis")==="horizontal")return;
 var y=sc.scrollTop,d=y-(sc._dqy||0);sc._dqy=y;if(Date.now()<RZ)return;
 var sz=innerWidth+"x"+innerHeight;if(sc.getAttribute("data-anchor")==="keep"&&(sc._dqsz===undefined||sc._dqsz===sz)&&Date.now()-(sc._dqn||0)>80){sc._dqn=Date.now();note(sc)}sc._dqsz=sz;   /* data-anchor=keep：滚动中每 80ms 记一次锚（窗口尺寸没变才记＝不是转屏挪的），哨兵在头部插入内容时按「最新」锚点复位，不会跳回滚动开始前的位置 */
 sc._dqsc=Date.now(); clearTimeout(sc._dqf);sc._dqf=setTimeout(function(){sc._dqf=0;note(sc)},120);   /* 滚停 120ms 再记锚：转屏头一下系统自己挪的滚动不记 */
 if(!minOn()||Date.now()-(sc._dqp||0)<400)return;   /* scrollTo 自己滚的不算用户滚动 */
 if(d>6&&y>40)R.classList.add("dq-tab-min");else if(d<-6||y<=40)R.classList.remove("dq-tab-min")},true);
/* 2 大标题 */
function own(st,sel){var l=qa(sel,st);for(var i=0;i<l.length;i++)if(l[i].closest("[data-c=NavigationStack]")===st)return l[i];return null}   /* 属于这个 NavigationStack 自己的（不是里面嵌套的另一个的） */
function bindTitle(st){if(st._dqio)return;var t=own(st,"[data-c=NavTitle]"),sc=own(st,"[data-c=ScrollView]");if(!t||!sc||!window.IntersectionObserver)return;
 st._dqio=new IntersectionObserver(function(es){es.forEach(function(en){st.classList.toggle("dq-title-inline",!en.isIntersecting)})},{root:sc,rootMargin:"-"+Math.round(inset(sc))+"px 0px 0px 0px",threshold:0});
 st._dqio.observe(t)}
function unbindTitle(st){if(st._dqio){st._dqio.disconnect();st._dqio=null}}
/* 页面重画后大标题元素会换：发现 observer 盯着的已经不在文档里就重接 */
function rebind(st){var t=own(st,"[data-c=NavTitle]"),sc=own(st,"[data-c=ScrollView]"),n=sc?Math.round(inset(sc)):0;if(st._dqt!==t||st._dqn!==n){unbindTitle(st);st._dqt=t;st._dqn=n;bindTitle(st)}}
function bind(root){qa("[data-c=NavigationStack][data-title-mode=large]",root).forEach(rebind);
 if(!qa("[data-c=TabAccessory]",D).length)R.classList.remove("dq-tab-min")}
/* 3 scrollTo */
window.DQLayout={bind:bind,page:function(c,dir){if(!c)return;c._dqp=Date.now();var h=Math.max(120,c.clientHeight-2*inset(c));c.scrollTo({top:dir<0&&dir<=-2?0:dir>=2?c.scrollHeight:c.scrollTop+dir*h})},scrollTo:function(c,id,pos){var el=c&&c.querySelector('[data-scroll-id="'+id+'"]');if(el)c._dqp=Date.now();var h=c&&c.getAttribute("data-axis")==="horizontal";if(el)el.scrollIntoView({block:h?"nearest":pos==="center"?"center":"start",inline:h?(pos==="center"?"center":"start"):"nearest"});return!!el}};
/* 4 键盘高度（没有原生桥时） */
if(window.visualViewport&&!window.NWEB_NATIVE){var vv=window.visualViewport,upd=function(){R.style.setProperty("--kb",Math.max(0,Math.round(innerHeight-vv.height-vv.offsetTop))+"px")};vv.addEventListener("resize",upd);vv.addEventListener("scroll",upd)}
/* 5 转屏／改窗口：记锚、复位 */
function vtop(sc){return sc.getBoundingClientRect().top+inset(sc)}
function rec(sc){if(sc.querySelector("[data-c=Grid][data-flow=masonry]"))return null;   /* 瀑布流自己按「比例」记阅读位置（24），这里按像素记会和它打架 */
 var t=vtop(sc),el=null;var all=qa("[data-scroll-id]",sc);all.forEach(function(e){var r=e.getBoundingClientRect();if(r.top<=t+.5&&r.bottom>t+.5)el=e});if(!el&&all.length)el=all[0];   /* 滚在最顶（条下面还有空隙、没有项压线）：记第一项（离线的距离为负），头部插入内容时才保得住 */
 return el?{id:el.getAttribute("data-scroll-id"),d:t-el.getBoundingClientRect().top}:null}
function note(sc){sc._dqa=rec(sc)}
function put(sc,a){if(arguments.length<2)a=sc._dqa;var el=a&&(sc.querySelector('[data-scroll-id="'+a.id+'"]')||sc.querySelector('[data-scroll-id^="'+a.id+'-"]'));if(el){var d=el.getBoundingClientRect().top-vtop(sc)+a.d;if(Math.abs(d)>.5){sc._dqp=Date.now();sc.scrollTop+=d}}sc._dqy=sc.scrollTop}
function putAll(){qa("[data-c=ScrollView]:not([data-axis=horizontal])").forEach(function(s){put(s)})}
var rzt=[];
var RQ=0;addEventListener("resize",function(){qa("[data-c=ScrollView]").forEach(function(s){clearTimeout(s._dqf);s._dqf=0});RZ=Date.now()+1000;rzt.forEach(clearTimeout);rzt=[80,300,700,1000].map(function(ms){return setTimeout(putAll,ms)});if(!RQ){RQ=requestAnimationFrame(function(){RQ=0;document.dispatchEvent(new CustomEvent("dqresize",{detail:{w:innerWidth,h:innerHeight}}))})}});
/* 5b DQLayout.atEnd(滚动区, 容差)：是不是滚在底（页面不读 scrollHeight）；DQLayout.keep(滚动区, fn)：fn 改内容（往前面插旧消息、整块重画），改完把原来顶上那一项（data-scroll-id）放回原位 */
DQLayout.atEnd=function(sc,tol){return!sc||sc.scrollHeight-sc.scrollTop-sc.clientHeight<=(tol==null?24:tol)};
DQLayout.keep=function(sc,fn){if(!sc){fn();return}note(sc);try{fn()}finally{put(sc)}};
/* 5c DQLayout.mark(滚动区)→{id,d}｜null：记下现在压线的那一项（data-scroll-id）和离线的距离（就是 5 的记锚）；DQLayout.restore(滚动区, 记录)：把记录里那一项放回原位（换了新滚动区、整页重画后、离开再回来都能用；记录是纯对象，可存起来）。不改 data-anchor 的自动记锚，也不是 DQLayout.anchor（那是浮层摆位，14）。 */
DQLayout.mark=function(sc){return sc?rec(sc):null};
DQLayout.restore=function(sc,a){if(!sc||!a||a.id==null)return false;var ok=!!(sc.querySelector('[data-scroll-id="'+a.id+'"]')||sc.querySelector('[data-scroll-id^="'+a.id+'-"]'));put(sc,a);return ok};
/* 6 横向分页的 scrollPosition 回报 */
function bindPaging(sc){if(sc._dqpg||!window.IntersectionObserver)return;var best={};sc._dqpg=new IntersectionObserver(function(es){es.forEach(function(en){best[en.target.getAttribute("data-scroll-id")]=en.intersectionRatio});
 var id=null,m=0;for(var k in best)if(best[k]>m){m=best[k];id=k}
 if(id&&sc.getAttribute("data-scroll-position")!==id){sc.setAttribute("data-scroll-position",id);sc.dispatchEvent(new CustomEvent("dqscrollposition",{bubbles:true,detail:{id:id}}))}},{root:sc,threshold:[0,.25,.5,.75,1]});
 qa("[data-scroll-id]",sc).forEach(function(e){sc._dqpg.observe(e)})}
/* 7 大标题跟着当前看得见的竖向滚动区 */
function followTitle(sc){var st=sc.closest("[data-c=NavigationStack][data-title-follow=visible]");if(st)st.classList.toggle("dq-title-inline",sc.scrollTop>8)}
D.addEventListener("scroll",function(e){var sc=e.target;if(sc&&sc.nodeType===1&&sc.getAttribute("data-c")==="ScrollView"&&sc.getAttribute("data-axis")!=="horizontal")followTitle(sc)},true);
D.addEventListener("dqscrollposition",function(e){if(e.detail&&e.detail.report)return;var st=e.target.closest&&e.target.closest("[data-c=NavigationStack][data-title-follow=visible]");if(!st)return;var it=e.target.querySelector('[data-scroll-id="'+e.detail.id+'"]'),sc=it&&(it.matches("[data-c=ScrollView]")?it:it.querySelector("[data-c=ScrollView]"));st.classList.toggle("dq-title-inline",!!sc&&sc.scrollTop>8)});
/* 8 保锚点：重画、图片撑高 */
function atEnd(sc){return sc.scrollHeight-sc.scrollTop-sc.clientHeight<=24}
function stick(sc){var m=sc.getAttribute("data-anchor");if(m==="bottom-if-at-end"){if(sc._dqend){sc._dqp=Date.now();sc.scrollTop=sc.scrollHeight;sc._dqy=sc.scrollTop}}else if(m==="keep"){if(Date.now()-(sc._dqsc||0)<220)note(sc);else{put(sc);note(sc)}}   /* 正在滚的时候内容事件（图片加载、段里换格）只更新锚点，不往回拉 */}
function bindAnchor(sc){if(sc._dqan)return;sc._dqan=1;var m=sc.getAttribute("data-anchor");
 if(m==="bottom-if-at-end"){sc._dqend=true;sc.addEventListener("scroll",function(){if(Date.now()-(sc._dqp||0)>60)sc._dqend=atEnd(sc)});sc._dqp=Date.now();sc.scrollTop=sc.scrollHeight;sc._dqy=sc.scrollTop}
 else note(sc);
 var pend=0,go=function(){if(pend)return;pend=requestAnimationFrame(function(){pend=0;stick(sc)})};
 new MutationObserver(function(rs){if(rs.every(function(r){var n=r.target.nodeType===1?r.target:r.target.parentNode;return n&&(!n.isConnected||n.closest&&n.closest("[data-lg-sec]"))}))return;go()}).observe(sc,{childList:true,subtree:true,characterData:true});   /* LazyGrid 段里按滚动换格不算内容重画（段高固定） */
 if(window.ResizeObserver){var ro=new ResizeObserver(go);ro.observe(sc);[].forEach.call(sc.children,function(c){ro.observe(c)});sc._dqro=ro;
  new MutationObserver(function(){[].forEach.call(sc.children,function(c){ro.observe(c)})}).observe(sc,{childList:true})}
 sc.addEventListener("load",go,true)}   /* 图片、视频加载完撑高 */
function bindAnchors(){qa("[data-c=ScrollView][data-anchor]").forEach(bindAnchor)}
/* 10 下拉关 ＋ 11 缩放（触摸和鼠标共用一套：start／move／end） */
var G=null,TZ=0;   /* G＝当前手势；TZ＝最近一次触摸的时间（触摸之后浏览器补发的鼠标事件不算） */
function clamp(v,a,b){return Math.max(a,Math.min(b,v))}
function dismissReq(el,why){var ev=new CustomEvent("dqdismiss",{bubbles:true,cancelable:true,detail:{reason:why}});el.dispatchEvent(ev);
 if(!ev.defaultPrevented&&el.getAttribute("data-c")==="FullScreenCover")closeLayer(el)}
function dragSet(el,dy){el.style.setProperty("--dq-drag",dy+"px");if(el.getAttribute("data-c")==="FullScreenCover"){el.style.setProperty("--dq-s",clamp(1-dy/1400,.82,1));el.style.setProperty("--dq-bg",clamp(1-dy/520,.2,1))}}
function dragClear(el){el.classList.remove("dq-dragging");el.style.removeProperty("--dq-drag");el.style.removeProperty("--dq-s");el.style.removeProperty("--dq-bg")}
function editable(t){return!!(t.closest&&t.closest("input,textarea,select,[contenteditable=true]"))}
function scrolledInside(t,root){for(var e=t;e&&e!==root;e=e.parentElement)if(e.nodeType===1&&e.scrollTop>0&&e.scrollHeight>e.clientHeight)return true;return root.scrollTop>0}
function mediaOf(t){return t.closest&&t.closest("[data-c=Media]")}
function zimg(m){return m&&m.firstElementChild}
function zget(m){return m._dqz||{s:1,x:0,y:0}}
function zset(m,z){m._dqz=z;m.style.setProperty("--dq-z",z.s);m.style.setProperty("--dq-px",z.x+"px");m.style.setProperty("--dq-py",z.y+"px");
 var cv=m.closest("[data-c=FullScreenCover]");if(cv){if(z.s>1.02)cv.setAttribute("data-zoomed","");else if(!qa("[data-c=Media]",cv).some(function(x){return x._dqz&&x._dqz.s>1.02}))cv.removeAttribute("data-zoomed")}}
function zfit(m,z){var s=clamp(z.s,1,5),mx=(s-1)*m.clientWidth/2,my=(s-1)*m.clientHeight/2;return s<=1.02?{s:1,x:0,y:0}:{s:s,x:clamp(z.x,-mx,mx),y:clamp(z.y,-my,my)}}
function zoomAt(m,s,cx,cy){var z=zget(m),r=m.getBoundingClientRect(),ox=cx-(r.left+r.width/2),oy=cy-(r.top+r.height/2),k=s/z.s;zset(m,zfit(m,{s:s,x:ox-(ox-z.x)*k,y:oy-(oy-z.y)*k}))}
function gStart(x,y,t,n){if(G)return;
 var cv=t.closest&&t.closest("[data-c=FullScreenCover]"),sh=t.closest&&t.closest("[data-c=Sheet][data-dismiss=drag]");
 if(cv&&cv.hasAttribute("data-zoomable")){var m=mediaOf(t);if(m&&n===2){G={k:"pinch",m:m,z:zget(m)};m.classList.add("dq-gesturing");return}
  if(m&&zget(m).s>1.02){G={k:"pan",m:m,x:x,y:y,z:zget(m)};m.classList.add("dq-gesturing");return}}
 if(n>1)return;
 if(cv&&cv.getAttribute("data-dismiss")==="swipe-down"&&!cv.hasAttribute("data-zoomed")&&!editable(t)){G={k:"drag",el:cv,x:x,y:y,t:Date.now(),on:false,off:false};return}
 if(sh&&!editable(t)&&!scrolledInside(t,sh)){G={k:"drag",el:sh,x:x,y:y,t:Date.now(),on:false,off:false}}}
function gMove(x,y,ev,ps){if(!G)return;
 if(G.k==="drag"){if(G.off)return;var dx=x-G.x,dy=y-G.y;
  if(!G.on){if(Math.abs(dx)<8&&Math.abs(dy)<8)return;if(dy<=0||Math.abs(dx)>Math.abs(dy)){G.off=true;return}G.on=true;G.el.classList.add("dq-dragging")}
  G.dy=Math.max(0,dy);G.vy=(G.dy-(G.ly||0))/Math.max(1,Date.now()-(G.lt||G.t));G.ly=G.dy;G.lt=Date.now();dragSet(G.el,G.dy);if(ev.cancelable)ev.preventDefault();return}
 if(G.k==="pinch"&&ps&&ps.length>=2){var d=Math.hypot(ps[0].x-ps[1].x,ps[0].y-ps[1].y);if(!G.d0)G.d0=d||1;
  zoomAt(G.m,clamp(G.z.s*d/G.d0,1,5),(ps[0].x+ps[1].x)/2,(ps[0].y+ps[1].y)/2);if(ev.cancelable)ev.preventDefault();return}
 if(G.k==="pan"){var z=G.z;zset(G.m,zfit(G.m,{s:z.s,x:z.x+x-G.x,y:z.y+y-G.y}));if(ev.cancelable)ev.preventDefault()}}
function gEnd(){var g=G;G=null;if(!g)return;
 if(g.k==="drag"){if(!g.on)return;var go=g.dy>100||g.vy>.6;g.el.classList.remove("dq-dragging");
  if(go){dismissReq(g.el,g.el.getAttribute("data-c")==="Sheet"?"drag":"swipe-down");setTimeout(function(){dragClear(g.el)},320)}else dragClear(g.el);return}
 if(g.m){g.m.classList.remove("dq-gesturing");var z=zget(g.m);if(z.s<1.05)zset(g.m,{s:1,x:0,y:0});else zset(g.m,zfit(g.m,z))}}
function tpts(e){return[].map.call(e.touches,function(t){return{x:t.clientX,y:t.clientY}})}
D.addEventListener("touchstart",function(e){TZ=Date.now();var p=tpts(e);if(e.touches.length===2&&G&&G.k==="drag")gEnd();if(!G)gStart(p[0].x,p[0].y,e.target,e.touches.length);else if(G.k==="pan"&&e.touches.length===2){G={k:"pinch",m:G.m,z:zget(G.m)}}},{passive:true,capture:true});
D.addEventListener("touchmove",function(e){TZ=Date.now();var p=tpts(e);if(p.length)gMove(p[0].x,p[0].y,e,p)},{passive:false,capture:true});
D.addEventListener("touchend",function(e){TZ=Date.now();if(e.touches.length===0){var t=e.changedTouches[0],now=Date.now(),m=t&&mediaOf(e.target);   /* 双击 */
  if(m&&m.closest("[data-c=FullScreenCover][data-zoomable]")&&(!G||G.k==="pan")){if(m._dqt&&now-m._dqt<300&&Math.abs(t.clientX-m._dqx)<30&&Math.abs(t.clientY-m._dqy)<30){m._dqt=0;if(G){G.m.classList.remove("dq-gesturing");G=null}zoomAt(m,zget(m).s>1.02?1:2.5,t.clientX,t.clientY)}else{m._dqt=now;m._dqx=t.clientX;m._dqy=t.clientY}}
  gEnd()}else if(G&&G.k==="pinch"){G={k:"pan",m:G.m,x:e.touches[0].clientX,y:e.touches[0].clientY,z:zget(G.m)}}},true);
D.addEventListener("touchcancel",function(){gEnd()},true);
D.addEventListener("mousedown",function(e){if(Date.now()-TZ<700||e.button!==0)return;gStart(e.clientX,e.clientY,e.target,1)},true);
D.addEventListener("mousemove",function(e){if(Date.now()-TZ<700)return;if(G&&!e.buttons){gEnd();return}gMove(e.clientX,e.clientY,e,null)},true);
D.addEventListener("mouseup",function(){if(Date.now()-TZ<700)return;gEnd()},true);
D.addEventListener("dblclick",function(e){if(Date.now()-TZ<700)return;var m=mediaOf(e.target);if(m&&m.closest("[data-c=FullScreenCover][data-zoomable]"))zoomAt(m,zget(m).s>1.02?1:2.5,e.clientX,e.clientY)},true);
D.addEventListener("wheel",function(e){var m=mediaOf(e.target);if(!e.ctrlKey||!m||!m.closest("[data-c=FullScreenCover][data-zoomable]"))return;e.preventDefault();zoomAt(m,clamp(zget(m).s*Math.exp(-e.deltaY/200),1,5),e.clientX,e.clientY)},{passive:false,capture:true});
/* 12 呈现栈、从原图放大缩回、「全屏」键 */
var STACK=[],IGN=0,RM=window.matchMedia&&matchMedia("(prefers-reduced-motion:reduce)");
function srcOf(cv){var id=cv.getAttribute("data-source-id");if(!id)return null;return qa('[data-source-id="'+id+'"]').filter(function(e){return e!==cv&&!cv.contains(e)})[0]||null}
function heroImg(cv){var id=cv.getAttribute("data-source-id"),pg=id&&cv.querySelector('[data-scroll-id="'+id+'"]'),m=pg&&pg.matches("[data-c=Media]")?pg:cv.querySelector("[data-c=Media]");return zimg(m)}
function hero(from,toFn,change){if(!from||!D.startViewTransition||(RM&&RM.matches)){change();return}
 from.style.viewTransitionName="dq-hero";var to=null,vt;
 try{vt=D.startViewTransition(function(){from.style.viewTransitionName="";change();to=toFn();if(to)to.style.viewTransitionName="dq-hero"})}catch(_){from.style.viewTransitionName="";change();return}
 var fin=function(){if(to)to.style.viewTransitionName=""};vt.finished.then(fin,fin)}
function closeLayer(cv){var i=STACK.indexOf(cv);if(i>=0&&i===STACK.length-1)popLayer(true,true);else cv.removeAttribute("data-open")}
function popLayer(back,anim){var cv=STACK.pop();if(!cv)return;
 var done=function(){cv.removeAttribute("data-open");cv.removeAttribute("data-zoomed");qa("[data-c=Media]",cv).forEach(function(m){zset(m,{s:1,x:0,y:0})});cv.dispatchEvent(new CustomEvent("dqclose",{bubbles:true}))};
 if(back){IGN++;history.back()}
 var s=anim&&srcOf(cv),pulled=cv.style.getPropertyValue("--dq-drag");
 if(s&&!pulled)hero(heroImg(cv),function(){return s},done);else done()}
function present(cv,o){o=o||{};if(o.source)cv.setAttribute("data-source-id",typeof o.source==="string"?o.source:o.source.getAttribute("data-source-id")||"");
 if(STACK.indexOf(cv)>=0)return;var s=srcOf(cv);
 var open=function(){cv.setAttribute("data-open","");STACK.push(cv);history.pushState({dq:STACK.length},"")};
 hero(s,function(){return heroImg(cv)},open)}
function guarded(why){var cv=STACK[STACK.length-1];if(!cv||!cv.hasAttribute("data-guard"))return false;var ev=new CustomEvent("dqdismiss",{bubbles:true,cancelable:true,detail:{reason:why}});cv.dispatchEvent(ev);return ev.defaultPrevented}   /* data-guard：层上有没存的改动时，Esc／系统返回／关闭键先问页面（dqdismiss，可取消），取消＝层留着；程序调 DQLayout.dismiss 不问 */
addEventListener("popstate",function(){if(IGN>0){IGN--;return}if(STACK.length){if(guarded("back")){history.pushState({dq:STACK.length},"");return}popLayer(false,true)}});
D.addEventListener("keydown",function(e){if(e.key==="Escape"&&STACK.length){e.preventDefault();e.stopPropagation();if(guarded("esc"))return;popLayer(true,true)}},true);
D.addEventListener("click",function(e){var c=e.target.closest&&e.target.closest("[data-dq-close]");if(c&&STACK.length){e.preventDefault();if(guarded("close"))return;popLayer(true,true);return}
 var d=e.target.closest&&e.target.closest("[data-dock-toggle]");if(d){var cv=d.closest("[data-c=FullScreenCover]");if(cv)cv.toggleAttribute("data-dock-full")}});
DQLayout.present=present;DQLayout.dismiss=function(cv){var top=STACK[STACK.length-1];if(!top||(cv&&cv!==top))return false;popLayer(true,true);return true};DQLayout.stack=function(){return STACK.slice()};
/* Inspector 拖宽 */
function bindResize(ins){if(ins._dqrs)return;ins._dqrs=1;var h=D.createElement("div");h.setAttribute("data-c","InspectorResizer");h.setAttribute("role","separator");h.setAttribute("aria-orientation","vertical");h.setAttribute("aria-label","调整宽度");h.tabIndex=0;ins.insertBefore(h,ins.firstChild);
 var mn=+ins.getAttribute("data-width-min")||280,mx=+ins.getAttribute("data-width-max")||520,w=clamp(+ins.getAttribute("data-width")||340,mn,mx),mm={s:280,m:360,l:480}[ins.getAttribute("data-min-content")]||280;
 function set(v,fire){var par=ins.parentElement,room=par?par.clientWidth-mm-(parseFloat(getComputedStyle(ins).marginRight)||0):mx;w=clamp(Math.round(v),mn,Math.max(mn,Math.min(mx,room)));ins.style.setProperty("--dq-insp-w",w+"px");h.setAttribute("aria-valuenow",w);if(fire)ins.dispatchEvent(new CustomEvent("dqresize",{bubbles:true,detail:{width:w}}))}
 h.setAttribute("aria-valuemin",mn);h.setAttribute("aria-valuemax",mx);set(w,false);
 h.addEventListener("pointerdown",function(e){e.preventDefault();var x0=e.clientX,w0=w;h.setPointerCapture(e.pointerId);h.classList.add("dq-resizing");
  var mv=function(ev){set(w0+(x0-ev.clientX),false)},up=function(){h.removeEventListener("pointermove",mv);h.removeEventListener("pointerup",up);h.removeEventListener("pointercancel",up);h.classList.remove("dq-resizing");set(w,true)};
  h.addEventListener("pointermove",mv);h.addEventListener("pointerup",up);h.addEventListener("pointercancel",up)});
 h.addEventListener("keydown",function(e){var d=e.key==="ArrowLeft"?16:e.key==="ArrowRight"?-16:0;if(e.key==="Home")set(mn,true);else if(e.key==="End")set(mx,true);else if(d)set(w+d,true);else return;e.preventDefault()});
 addEventListener("resize",function(){set(w,false)})}
function bindResizers(){qa("[data-c=Inspector][data-resizable]").forEach(bindResize)}
/* 13 哨兵（无限滚动） */
function bindSentinel(s){if(s._dqs||!window.IntersectionObserver)return;s._dqs=1;var sc=s.closest("[data-c=ScrollView]"),m=parseFloat(s.getAttribute("data-margin")),h=sc&&sc.getAttribute("data-axis")==="horizontal";if(isNaN(m))m=500;
 s._dqio=new IntersectionObserver(function(es){es.forEach(function(en){if(!en.isIntersecting||s.hasAttribute("data-done")||s.hasAttribute("data-busy")||s.hidden||(s.hasAttribute("data-auto")&&sc&&(sc.hasAttribute("data-done")||sc.hasAttribute("data-busy"))))return;
  s.dispatchEvent(new CustomEvent("dqnear",{bubbles:true,detail:{edge:s.getAttribute("data-edge")||"bottom",sentinel:s}}))})},{root:sc||null,rootMargin:h?"0px "+m+"px":m+"px 0px",threshold:0});
 s._dqio.observe(s);
 if(sc&&!sc._dqsm){sc._dqsm=1;var t=0;new MutationObserver(function(){if(t)return;t=requestAnimationFrame(function(){t=0;qa("[data-c=Sentinel]",sc).forEach(function(x){if(x._dqio){x._dqio.unobserve(x);x._dqio.observe(x)}})})}).observe(sc,{childList:true})}}   /* 内容一变就重新判一次：还在范围里（内容没填满）会再派发 */
function bindSentinels(){qa("[data-c=Sentinel]").forEach(bindSentinel)}
/* 14 锚定：Popover／Menu 按指针、选区（Range）、元素摆位 */
var PT={x:0,y:0};
function rpt(e){var t=e.touches&&e.touches[0]||e;if(t&&t.clientX!=null&&!(t.clientX===0&&t.clientY===0&&e.detail===0&&e.type==="click")){PT.x=t.clientX;PT.y=t.clientY}}
["pointerdown","mousedown","touchstart","contextmenu","click"].forEach(function(n){D.addEventListener(n,rpt,{capture:true,passive:true})});
function rangeRect(rg,top){var rs=[].slice.call(rg.getClientRects()).filter(function(r){return r.width>0||r.height>0});if(!rs.length)return rg.getBoundingClientRect();return top?rs[0]:rs[rs.length-1]}
function rectOf(t,top){if(!t)return null;if(t.getRangeAt){if(!t.rangeCount)return null;t=t.getRangeAt(0)}
 if(t.getClientRects&&t.startContainer)return rangeRect(t,top);
 if(t.getBoundingClientRect){var r=t.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}}
 var x=t.clientX!=null?t.clientX:t.x,y=t.clientY!=null?t.clientY:t.y;if(x==null||y==null)return null;return{left:x,right:x,top:y,bottom:y,width:0,height:0}}
function cbOrigin(el){var p=D.createElement("i");p.style.cssText="position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none";(el.parentNode||D.body).appendChild(p);var r=p.getBoundingClientRect();p.parentNode.removeChild(p);return r}   /* 固定定位的参照（祖先有 transform 时不是视口） */
function visible(e){return !!(e&&e.offsetWidth&&e.getClientRects().length&&getComputedStyle(e).visibility!=="hidden")}
function avoidBounds(el,sel,vh){var g=parseFloat(el.getAttribute("data-avoid-gap")),lo=0,hi=vh;g=isNaN(g)?8:g;
 qa(sel).forEach(function(e){if(e===el||el.contains(e)||e.contains(el)||!visible(e))return;var r=e.getBoundingClientRect();if(!r.width&&!r.height)return;if((r.top+r.bottom)/2<vh/2)lo=Math.max(lo,r.bottom+g);else hi=Math.min(hi,r.top-g)});return{lo:lo,hi:hi}}
function watchAvoid(el,sel){if(el._dqav===sel)return;el._dqav=sel;if(typeof ResizeObserver==="undefined")return;if(!el._dqavro)el._dqavro=new ResizeObserver(anchorAgain);var ro=el._dqavro;ro.disconnect();ro.observe(el);qa(sel).forEach(function(e){if(e!==el&&!el.contains(e)&&!e.contains(el))ro.observe(e)})}
function anchor(el,target,o){o=o||{};var po=el.classList.contains("dq-po"),pl=o.placement||el.getAttribute("data-placement")||(po&&el.getAttribute("data-anchor-to")==="selection"?"top":"bottom");
 var r=rectOf(target,pl==="top");if(!r)return false;
 var vw=R.clientWidth||innerWidth,vh=innerHeight,m=8,lo=m,hi=vh-m,av=el.getAttribute("data-avoid");
 if(av){var b=avoidBounds(el,av,vh);lo=Math.max(lo,b.lo);hi=Math.min(hi,b.hi);var cap=Math.max(120,hi-lo);el.style.maxHeight=cap+"px";el.style.overflowY="auto";watchAvoid(el,av)}
 var w=el.offsetWidth,h=el.offsetHeight,gap=po?10:(r.width||r.height?6:2),pt=r.width||r.height?0:1;
 var cx=(r.left+r.right)/2,fa=r.top-gap-h>=lo,fb=r.bottom+gap+h<=hi,up=pl==="top"?(fa||!fb):(!fb&&fa),top=up?r.top-gap-h:r.bottom+gap,left,fx=false;
 top=clamp(top,lo,Math.max(lo,hi-h));
 if(po)left=cx-w/2;else{left=r.left;if(left+w>vw-m){left=pt?r.left-w:r.right-w;fx=true}}
 left=clamp(left,m,Math.max(m,vw-w-m));
 var cb=cbOrigin(el);el.style.left=Math.round(left-cb.left)+"px";el.style.top=Math.round(top-cb.top)+"px";
 if(po){el.classList.toggle("dq-po-up",up);el.style.setProperty("--ax",clamp(cx-left,18,Math.max(18,w-18))+"px")}
 else el.style.transformOrigin=(fx?"100% ":"0 ")+(up?"100%":"0");
 return true}
function anchorTarget(el){var v=el.getAttribute("data-anchor-to");if(v==="pointer")return{x:PT.x,y:PT.y};if(v==="selection"){var s=getSelection();return s&&s.rangeCount?s:null}return v?D.querySelector(v):null}
function autoAnchor(el){if(el.hasAttribute("hidden"))return;anchor(el,anchorTarget(el))}
var AQ=0;function anchorAgain(){if(AQ)return;AQ=requestAnimationFrame(function(){AQ=0;qa("[data-anchor-to]:not([hidden])").forEach(autoAnchor)})}
new MutationObserver(function(ms){ms.forEach(function(m){var t=m.target;if(t.nodeType===1&&t.hasAttribute("data-anchor-to")&&t.getAttribute("data-anchor-to")!=="selection"&&!t.hasAttribute("hidden"))autoAnchor(t)})}).observe(R,{attributes:true,attributeFilter:["hidden","data-open"],subtree:true});
addEventListener("resize",anchorAgain);D.addEventListener("scroll",anchorAgain,true);
/* 选区模式：选区非空就显示、没了就收（拖选中不动，松手再判） */
var DN=0;D.addEventListener("pointerdown",function(e){DN=1;var po=e.target.closest&&e.target.closest("[data-anchor-to=selection]");if(po&&!editable(e.target))e.preventDefault()},true);   /* 点浮层里的按钮不让选区消失 */
function selEval(){qa("[data-anchor-to=selection]").forEach(function(el){var s=getSelection(),ok=!!(s&&s.rangeCount&&!s.isCollapsed&&s.toString().trim()),a=ok&&s.anchorNode,rt=el.getAttribute("data-anchor-in");
 if(ok&&el.contains(a&&(a.nodeType===1?a:a.parentNode)))ok=false;
 if(ok&&rt){var n=a.nodeType===1?a:a.parentNode;ok=!!(n.closest&&n.closest(rt))}
 if(ok&&editable(a.nodeType===1?a:a.parentNode)&&!(a.nodeType===1?a:a.parentNode).closest("[contenteditable=true]"))ok=false;
 if(ok){var was=el.hidden;el.hidden=false;anchor(el,s);if(was)el.dispatchEvent(new CustomEvent("dqselect",{bubbles:true,detail:{text:s.toString(),range:s.getRangeAt(0)}}))}
 else if(!el.hidden&&!el.contains(D.activeElement)&&!el.hasAttribute("data-keep"))el.hidden=true})}
var SQ=0;function selSoon(){if(DN||SQ)return;SQ=requestAnimationFrame(function(){SQ=0;selEval()})}
D.addEventListener("selectionchange",selSoon);
D.addEventListener("pointerup",function(){DN=0;setTimeout(selEval,0)},true);D.addEventListener("pointercancel",function(){DN=0},true);D.addEventListener("keyup",function(e){if(e.shiftKey||String(e.key||"").indexOf("Arrow")===0)selSoon()},true);
DQLayout.anchor=anchor;
/* 17b ViewThatFits[data-fit=content]：按内容宽选候选（容器里量，页面不量） */
function ellip(e){return e.scrollWidth>e.clientWidth+1}
function fits(vf,c){if(ellip(c)||c.getBoundingClientRect().width>vf.clientWidth+1)return false;
 var a=c.querySelectorAll("*");for(var i=0;i<a.length;i++){if(a[i].scrollWidth>a[i].clientWidth+1&&getComputedStyle(a[i]).textOverflow==="ellipsis")return false}return true}
function fitOne(vf){var ch=[].slice.call(vf.children);if(!ch.length||!vf.clientWidth)return;var pick=ch.length-1;
 for(var i=0;i<ch.length-1;i++){ch.forEach(function(c,j){if(j===i)c.setAttribute("data-fit-on","");else c.removeAttribute("data-fit-on")});if(fits(vf,ch[i])){pick=i;break}}
 ch.forEach(function(c,j){if(j===pick)c.setAttribute("data-fit-on","");else c.removeAttribute("data-fit-on")});
 if(vf._dqfi!==pick){vf._dqfi=pick;vf.dispatchEvent(new CustomEvent("dqfit",{bubbles:true,detail:{index:pick}}))}}
function bindFit(vf){if(vf._dqfit)return;var q=0,run=function(){q=0;fitOne(vf);if(vf._dqfmo)vf._dqfmo.takeRecords()};vf._dqfit=function(){if(!q)q=requestAnimationFrame(run)};
 if(typeof ResizeObserver!=="undefined")new ResizeObserver(function(){fitOne(vf);if(vf._dqfmo)vf._dqfmo.takeRecords()}).observe(vf);
 vf._dqfmo=new MutationObserver(vf._dqfit);vf._dqfmo.observe(vf,{childList:true,characterData:true,subtree:true,attributes:true,attributeFilter:["hidden","class"]});
 fitOne(vf);if(D.fonts&&D.fonts.ready)D.fonts.ready.then(function(){fitOne(vf)})}
function bindFits(){qa("[data-c=ViewThatFits][data-fit=content]").forEach(bindFit)}
DQLayout.fit=fitOne;
/* 15 textarea 自动长高 */
var FS=!!(window.CSS&&CSS.supports&&CSS.supports("field-sizing","content"));
function grow(t){if(FS||!t||t.nodeName!=="TEXTAREA")return;var cs=getComputedStyle(t),bb=cs.boxSizing==="border-box",e=(parseFloat(cs.borderTopWidth)||0)+(parseFloat(cs.borderBottomWidth)||0),p=(parseFloat(cs.paddingTop)||0)+(parseFloat(cs.paddingBottom)||0);
 t.style.height="auto";t.style.height=(t.scrollHeight+(bb?e:-p))+"px"}
D.addEventListener("input",function(e){if(!FS&&e.target.matches&&e.target.matches("textarea[data-autogrow]"))grow(e.target)},true);
function bindGrow(){if(!FS)qa("textarea[data-autogrow]").forEach(function(t){if(!t._dqg){t._dqg=1;grow(t)}})}
addEventListener("resize",function(){if(!FS)qa("textarea[data-autogrow]").forEach(grow)});
DQLayout.grow=grow;
/* 16 头像叠放：只留前 max 个，末尾补「+N」 */
function stack(st){var mx=parseInt(st.getAttribute("data-max"),10),av=[].filter.call(st.children,function(c){return c.getAttribute("data-c")!=="AvatarMore"}),mo=st.querySelector(":scope>[data-c=AvatarMore]"),tot=parseInt(st.getAttribute("data-total"),10)||av.length;
 if(!(mx>0)||tot<=mx){av.forEach(function(a){a.hidden=false});if(mo)st.removeChild(mo);return}
 av.forEach(function(a,i){a.hidden=i>=mx});
 if(!mo){mo=D.createElement("span");mo.className="dq-av";mo.setAttribute("data-c","AvatarMore");mo.setAttribute("role","img")}
 mo.textContent="+"+(tot-mx);mo.setAttribute("aria-label","另外 "+(tot-mx)+" 个");if(st.lastElementChild!==mo)st.appendChild(mo)}
function bindStack(st){if(st._dqst)return;st._dqst=new MutationObserver(function(){stack(st);st._dqst.takeRecords()});st._dqst.observe(st,{childList:true,attributes:true,attributeFilter:["data-max","data-total"]});stack(st);st._dqst.takeRecords()}
function bindStacks(){qa("[data-c=AvatarStack][data-max]").forEach(bindStack)}
/* 17 LazyGrid：按段虚拟化的网格（T-411）。DQLazyGrid.mount(el, {sections:[{id,title,count}], cell:function(sec,i){return 元素}, release:function(节点)}) → {update(sections), refresh(id?), node(id,i), range(), el}
   只画视野上下各 --dq-lg-overscan 屏内的格；段元素（data-lg-sec，带 data-scroll-id＝id）一直在、高度由 CSS 固定，所以滚动条、保锚、DQLayout.scrollTo 照常。列数／行高只在这里量一次（容器宽变了重算），页面不量。 */
function nz(v,d){v=parseFloat(v);return isNaN(v)?d:v}
function lgGeom(g){var W=g.el.clientWidth;if(!W)return false;var cs=getComputedStyle(g.el),V=function(k,d){return nz(cs.getPropertyValue(k),d)};
 g.pad=g.sc?nz(getComputedStyle(g.sc).scrollPaddingTop,0):0;g.min=V("--dq-lg-min",100);g.gap=V("--dq-lg-gap",2);g.head=V("--dq-lg-head",44);g.asp=V("--dq-lg-aspect",1)||1;g.ov=V("--dq-lg-overscan",1);
 var cols=Math.max(1,Math.floor((W+g.gap)/(g.min+g.gap))),side=(W-(cols-1)*g.gap)/cols;g.rowH=side/g.asp+g.gap;
 if(g.cols!==cols){g.cols=cols;g.el.style.setProperty("--dq-lg-cols",cols)}g.W=W;
 var y=0;g.top=[];g.S.forEach(function(s,i){g.top[i]=y;s.h=(s.title?g.head:0)+Math.ceil(s.count/cols)*g.rowH;y+=s.h});g.H=y;return true}
function lgDrop(g,s,all){if(s.body){for(var k in s.nodes){var n=s.nodes[k];if(g.o.release)g.o.release(n);if(n.parentNode)n.parentNode.removeChild(n)}s.nodes={}}
 if(all&&s.headEl){s.headEl.remove();s.headEl=null}if(all&&s.body){s.body.remove();s.body=null}s.a=s.z=-1}
function lgFill(g,s,i,y0,y1){var cols=g.cols,hh=s.title?g.head:0,rows=Math.ceil(s.count/cols),t=y0-g.top[i]-hh,b=y1-g.top[i]-hh;
 var r0=Math.max(0,Math.floor(t/g.rowH)),r1=Math.min(rows,Math.ceil(b/g.rowH)),a=r0*cols,z=Math.min(s.count,Math.max(a,r1*cols));
 if(s.title&&!s.headEl){var h=D.createElement("div");h.setAttribute("data-c","SectionHeader");h.textContent=s.title;s.headEl=h;s.el.insertBefore(h,s.el.firstChild)}
 if(!s.body){var bd=D.createElement("div");bd.setAttribute("data-lg-body","");s.body=bd;s.el.appendChild(bd)}
 if(s.a===a&&s.z===z&&s.r0===r0)return;s.a=a;s.z=z;s.r0=r0;s.body.style.setProperty("--r0",r0);
 for(var k in s.nodes){if(k<a||k>=z){var n=s.nodes[k];if(g.o.release)g.o.release(n);if(n.parentNode)n.parentNode.removeChild(n);delete s.nodes[k]}}
 var ref=s.body.firstChild;for(var j=a;j<z;j++){var nd=s.nodes[j];if(!nd){nd=g.o.cell(s.data,j);if(typeof nd==="string"){var tp=D.createElement("template");tp.innerHTML=nd;nd=tp.content.firstElementChild}nd.setAttribute("data-i",j);s.nodes[j]=nd}
  if(nd===ref)ref=ref.nextSibling;else s.body.insertBefore(nd,ref)}}
function lgPaint(g){g.raf=0;var sc=g.sc;if(!g.cols||!g.S.length||!sc)return;var vh=sc.clientHeight||innerHeight,st=sc.scrollTop,off=g.el.getBoundingClientRect().top-sc.getBoundingClientRect().top+st,
 y0=st-off-vh*g.ov,y1=st-off+vh*(1+g.ov),lo=0,hi=g.S.length-1;
 while(lo<hi){var m=lo+hi>>1;if(g.top[m]+g.S[m].h>y0)hi=m;else lo=m+1}
 var first=lo,last=first;while(last<g.S.length&&g.top[last]<y1)last++;
 for(var i=g.lo;i<g.hi;i++)if((i<first||i>=last)&&g.S[i])lgDrop(g,g.S[i],true);
 for(i=first;i<last;i++)lgFill(g,g.S[i],i,y0,y1);var ids=[];for(i=first;i<last;i++)ids.push(g.S[i].id);var sig=ids.join("|");
 if(sig!==g.sig){g.sig=sig;g.el.dispatchEvent(new CustomEvent("dqlazyrange",{bubbles:true,detail:{ids:ids,from:first,to:last}}))}
 g.lo=first;g.hi=last;
 var yt=st-off+g.pad,a=0,z=g.S.length-1;while(a<z){var m2=a+z+1>>1;if(g.top[m2]<=yt)a=m2;else z=m2-1}
 if(g.S[a].id!==g.tid){g.tid=g.S[a].id;g.el.dispatchEvent(new CustomEvent("dqlazytop",{bubbles:true,detail:{id:g.tid,index:a}}))}}
function lgSched(g){if(!g.raf)g.raf=requestAnimationFrame(function(){lgPaint(g)})}
function lgSync(g,sections){var old={};g.S.forEach(function(s){old[s.id]=s});var next=[];
 sections.forEach(function(d,i){var s=old[d.id];delete old[d.id];if(!s){var e=D.createElement("section");e.setAttribute("data-lg-sec","");e.setAttribute("data-c","Section");e.setAttribute("data-scroll-id",d.id);s={id:d.id,el:e,nodes:{},a:-1,z:-1}}
  s.data=d;s.title=d.title||"";s.count=Math.max(0,d.count|0);s.el.style.setProperty("--n",s.count);s.el.toggleAttribute("data-titled",!!s.title);s.el.toggleAttribute("data-sticky",!!s.title);
  if(s._c!==s.count){s._c=s.count;s.a=-1}next.push(s)});
 for(var k in old){lgDrop(g,old[k],true);old[k].el.remove()}
 g.S=next;var ref=g.el.firstChild;next.forEach(function(s){if(s.el===ref)ref=ref.nextSibling;else g.el.insertBefore(s.el,ref)});g.lo=g.hi=0}
function lgMount(el,o){var sc=el.closest("[data-c=ScrollView]");if(el._dqlg){el._dqlg.update(o.sections);return el._dqlg}
 var g={el:el,sc:sc,o:o,S:[],cols:0,lo:0,hi:0};
 var ctl={el:el,update:function(sections){lgSync(g,sections);if(lgGeom(g))lgSched(g)},
  refresh:function(id){g.S.forEach(function(s){if(id==null||s.id===id){lgDrop(g,s,false);s.a=s.z=-1}});lgSched(g)},
  node:function(id,i){var s=g.S.filter(function(x){return x.id===id})[0];return s&&s.nodes[i]||null},
  range:function(){return{sections:[g.lo,g.hi],cols:g.cols,rowH:g.rowH,rendered:g.S.reduce(function(n,s){return n+Object.keys(s.nodes).length},0)}},
  destroy:function(){g.ro&&g.ro.disconnect();sc&&sc.removeEventListener("scroll",g.onsc);g.S.forEach(function(s){lgDrop(g,s,true);s.el.remove()});g.S=[];delete el._dqlg}};
 el._dqlg=ctl;g.onsc=function(){lgSched(g)};if(sc)sc.addEventListener("scroll",g.onsc,{passive:true});
 if(window.ResizeObserver){g.ro=new ResizeObserver(function(){if(g.W!==el.clientWidth||g.vh!==(sc&&sc.clientHeight)){g.vh=sc&&sc.clientHeight;g.S.forEach(function(s){s.a=-1});if(lgGeom(g))lgSched(g)}});g.ro.observe(el);if(sc)g.ro.observe(sc)}
 ctl.update(o.sections||[]);return ctl}
window.DQLazyGrid={mount:lgMount};
/* 18 ScrubBar：竖向滑块。<div data-c=ScrubBar data-for="#滚动区"><i data-tick="段id" data-label="气泡字" data-mark="轨道小字" data-weight="占比"></i>…</div>（data-for 省略＝同一父级里的 ScrollView）；DQScrubBar.set(bar, [{id,label,mark,weight}]) 按数据重画刻度。
   拖动：滚动位置＝指针在轨道里的比例（连续，不吸附），气泡写当前最靠顶的那一项（data-scroll-id）对应刻度的 data-label；派发 dqscrub（冒泡，detail:{id,label,fraction,phase:start|move|end}）。键盘：上下键、PageUp／PageDown、Home／End。 */
function sbTarget(b){var q=b.getAttribute("data-for");return q?D.querySelector(q):b.parentNode&&b.parentNode.querySelector(":scope>[data-c=ScrollView],:scope>*>[data-c=ScrollView]")}
function sbTop(sc){var t=vtop(sc),el=null;qa("[data-scroll-id]",sc).forEach(function(e){if(e.getBoundingClientRect().top<=t+.5)el=e});return el&&el.getAttribute("data-scroll-id")}
function sbLabel(b,id){var t=null;if(id!=null)qa("[data-tick]",b).forEach(function(x){var k=x.getAttribute("data-tick");if(k===id||id.indexOf(k+"-")===0)t=t&&t.getAttribute("data-tick").length>k.length?t:x});return t?(t.getAttribute("data-label")||id):(id||"")}
function sbUpd(b){var sc=b._dqtg;if(!sc)return;var max=sc.scrollHeight-sc.clientHeight,p=max>0?Math.max(0,Math.min(1,sc.scrollTop/max)):0;b.toggleAttribute("data-hidden",max<=sc.clientHeight*.5||max<=0);
 b.style.setProperty("--dq-sb-p",p.toFixed(4));b._dqth.setAttribute("aria-valuenow",Math.round(p*100));var id=sbTop(sc);b._dqid=id;b._dqlb.textContent=sbLabel(b,id);return p}
function sbEmit(b,phase,p){b.dispatchEvent(new CustomEvent("dqscrub",{bubbles:true,detail:{id:b._dqid,label:sbLabel(b,b._dqid),fraction:p,phase:phase}}))}
function sbGo(b,f){var sc=b._dqtg;f=clamp(f,0,1);sc._dqp=Date.now();sc.scrollTop=f*(sc.scrollHeight-sc.clientHeight);sc._dqy=sc.scrollTop;sbUpd(b)}
function bindScrub(b){if(b._dqsb)return;var sc=sbTarget(b);if(!sc)return;b._dqsb=1;b._dqtg=sc;
  var th=b.querySelector(":scope>[data-sb-thumb]"),lb=b.querySelector(":scope>[data-sb-label]");
 if(!th){th=D.createElement("b");th.setAttribute("data-sb-thumb","");th.className="glass";b.appendChild(th)}if(!lb){lb=D.createElement("output");lb.setAttribute("data-sb-label","");lb.className="glass";b.appendChild(lb)}b._dqlb=lb;
 th.setAttribute("role","slider");th.setAttribute("aria-orientation","vertical");th.setAttribute("aria-valuemin","0");th.setAttribute("aria-valuemax","100");th.tabIndex=0;th.setAttribute("aria-label",b.getAttribute("aria-label")||"快速滚动");b._dqth=th;   /* 控件语义放在滑块手柄上，轨道本身不是控件（透明的轨道不算盖在内容上的浮动控件） */
 var fr=function(e){var r=b.getBoundingClientRect(),h=th.getBoundingClientRect().height||44;return(e.clientY-r.top-h/2)/Math.max(1,r.height-h)},tm=0,rf=0;
 sc.addEventListener("scroll",function(){if(!rf)rf=requestAnimationFrame(function(){rf=0;sbUpd(b)});b.setAttribute("data-active","");clearTimeout(tm);tm=setTimeout(function(){b.removeAttribute("data-active")},1200)},{passive:true});
 if(window.ResizeObserver){var ro=new ResizeObserver(function(){sbUpd(b)});ro.observe(sc);[].forEach.call(sc.children,function(c){ro.observe(c)})}
 b.addEventListener("pointerdown",function(e){if(e.button>0)return;e.preventDefault();try{b.setPointerCapture(e.pointerId)}catch(_){}b.setAttribute("data-drag","");b._dqpid=e.pointerId;sbGo(b,fr(e));sbEmit(b,"start",sbUpd(b))});
 b.addEventListener("pointermove",function(e){if(b._dqpid!==e.pointerId||!b.hasAttribute("data-drag"))return;sbGo(b,fr(e));sbEmit(b,"move",sbUpd(b))});
 var end=function(e){if(!b.hasAttribute("data-drag"))return;b.removeAttribute("data-drag");b._dqpid=null;sbEmit(b,"end",sbUpd(b))};b.addEventListener("pointerup",end);b.addEventListener("pointercancel",end);
 b.addEventListener("keydown",function(e){var p=sbUpd(b),k=e.key,d={ArrowUp:-.05,ArrowDown:.05,PageUp:-.2,PageDown:.2}[k];if(k==="Home")d=-1;else if(k==="End")d=1;if(d==null)return;e.preventDefault();sbGo(b,p+d);b.setAttribute("data-active","");sbEmit(b,"end",sbUpd(b))});
 sbUpd(b)}
function bindScrubs(){qa("[data-c=ScrubBar]").forEach(bindScrub)}
window.DQScrubBar={set:function(b,ticks){qa(":scope>[data-tick]",b).forEach(function(x){x.remove()});var th=b.querySelector(":scope>[data-sb-thumb]"),f=D.createDocumentFragment();
 ticks.forEach(function(t){var i=D.createElement("i");i.setAttribute("data-tick",t.id);if(t.label!=null)i.setAttribute("data-label",t.label);if(t.mark!=null)i.setAttribute("data-mark",t.mark);i.style.setProperty("--w",t.weight>0?t.weight:1);f.appendChild(i)});
 b.insertBefore(f,b.firstChild);if(b._dqsb)sbUpd(b)},update:sbUpd};
/* 19 近底加载：ScrollView data-load-more[=提前量 px，默认 600]：离底不到提前量就在滚动区上派发 dqnearend（冒泡，detail:{scroller}）；加载中写 data-busy、没有更多写 data-done（写在滚动区上）就不再派发，去掉 data-busy 后内容还没填满会再派发。
   做法：在滚动区尾自动放一个 Sentinel（data-auto），用 13 的机制；页面不写 IntersectionObserver，也不读 scrollHeight。 */
function bindMore(sc){var s=sc.querySelector(":scope>[data-c=Sentinel][data-auto]");if(!s){s=D.createElement("div");s.setAttribute("data-c","Sentinel");s.setAttribute("data-auto","");s.setAttribute("data-edge","bottom");sc.appendChild(s)}
 var m=parseFloat(sc.getAttribute("data-load-more"));s.setAttribute("data-margin",isNaN(m)?600:m);bindSentinel(s);
 if(!sc._dqlm){sc._dqlm=1;new MutationObserver(function(){if(s._dqio){s._dqio.unobserve(s);s._dqio.observe(s)}}).observe(sc,{attributes:true,attributeFilter:["data-busy","data-done"]})}}
D.addEventListener("dqnear",function(e){var s=e.detail&&e.detail.sentinel;if(!s||!s.hasAttribute("data-auto"))return;var sc=s.closest("[data-c=ScrollView]");if(sc)sc.dispatchEvent(new CustomEvent("dqnearend",{bubbles:true,detail:{scroller:sc}}))});
function bindMores(){qa("[data-c=ScrollView][data-load-more]").forEach(bindMore)}
/* 20 Map 尺寸：[data-c=Map] 的 [data-map-host]（没有就取 Map 自己）尺寸一变，写 --dq-map-w／--dq-map-h 并派发 dqmapsize（detail:{width,height}）；页面不自己量、不监听 resize */
function bindMap(m){if(m._dqm||!window.ResizeObserver)return;m._dqm=1;var h=m.querySelector(":scope>[data-map-host]")||m,last="";
 var go=function(){var w=h.clientWidth,ht=h.clientHeight,k=w+"x"+ht;if(k===last)return;last=k;m.style.setProperty("--dq-map-w",w+"px");m.style.setProperty("--dq-map-h",ht+"px");m.dispatchEvent(new CustomEvent("dqmapsize",{bubbles:true,detail:{width:w,height:ht}}))};
 m._dqro=new ResizeObserver(go);m._dqro.observe(h);go()}
function bindMaps(){qa("[data-c=Map]").forEach(bindMap)}
/* 21 尺寸报告 [data-measure]：任何容器写 data-measure，尺寸一变（含第一次）写 --dq-box-w／--dq-box-h 并派发 dqmeasure（冒泡，detail:{width,height}）；页面里要按容器大小出图（画布、缩略）就听它，不自己量、不监听 resize */
function bindMeasure(m){if(m._dqms||!window.ResizeObserver)return;m._dqms=1;var last="";
 var go=function(){var w=m.clientWidth,ht=m.clientHeight,k=w+"x"+ht;if(k===last)return;last=k;m.style.setProperty("--dq-box-w",w+"px");m.style.setProperty("--dq-box-h",ht+"px");m.dispatchEvent(new CustomEvent("dqmeasure",{bubbles:true,detail:{width:w,height:ht}}))};
 new ResizeObserver(go).observe(m);go()}
function bindMeasures(){qa("[data-measure]").forEach(bindMeasure)}
/* 22 data-snap=center 中心取位（T-411 缩略条）：横向 ScrollView 的项停靠在视口中心。用户滚动／拖动时回报离中心最近的一项（dqcenter，detail:{index,el}；停下 140ms 再报一次 dqcenterend），
   DQLayout.center(sc,项或序号,smooth) 程序居中（居中引起的滚动不回报）；鼠标按住拖动＝滚动（触摸、触控板本来就能滚）。页面不量 offsetLeft／clientWidth。
   纵向（T-406）：没写 data-axis＝竖向 ScrollView，同一套换成 top／height／scrollTop／clientY；data-axis=horizontal 走原横向逻辑。中线＝滚动区去掉 inset-top／bottom 后那一段的中心（T-411 修正：首占位高＝中线到上沿，midV 读它；原先取几何中心会比 inset 内框中心偏下）。
   跟读、歌词、转写稿、滚轮式选择器通用；dqcenter／dqcenterend／DQLayout.center 两方向相同。 */
function isV(sc){return sc.getAttribute("data-axis")!=="horizontal"}
function midV(sc,a){var h=parseFloat(getComputedStyle(sc,"::before").height);return isNaN(h)?a.height/2:h+sc.clientTop}   /* 竖向中线到滚动区上沿的距离＝首占位高（CSS 里＝(H＋inset-top－inset-bottom)/2，即 inset 内框中心）；取不到退回几何中心 */
function ctrOff(sc,c){var a=sc.getBoundingClientRect(),b=c.getBoundingClientRect();if(isV(sc))return b.top+b.height/2-(a.top+midV(sc,a));return b.left+b.width/2-(a.left+a.width/2)}
function nearC(sc){var k=sc.children,b=-1,bd=1e9;for(var j=0;j<k.length;j++){var d=Math.abs(ctrOff(sc,k[j]));if(d<bd){bd=d;b=j}}return b}
function settle(sc){clearTimeout(sc._dqse);sc._dqse=setTimeout(function(){if(sc.classList.contains("dq-mdrag"))return;var j=nearC(sc);if(j>=0)sc.dispatchEvent(new CustomEvent("dqcenterend",{bubbles:true,detail:{index:j,el:sc.children[j]}}))},140)}   /* 用户滚动／拖动停下 140ms：dqcenterend（页面在这里把当前项复位到中心） */
function cgEnd(sc,c){sc._dqcg=0;if(!c||c.parentNode!==sc||sc.classList.contains("dq-mdrag"))return;var d=ctrOff(sc,c);if(Math.abs(d)>1){sc._dqcg=1;sc.scrollTo(isV(sc)?{top:sc.scrollTop+d,behavior:"auto"}:{left:sc.scrollLeft+d,behavior:"auto"});clearTimeout(sc._dqct);sc._dqct=setTimeout(function(){sc._dqcg=0},80)}}   /* 程序居中收尾：没到中心（被取位或布局变化截停）就直接补一下 */
function bindSnap(sc){if(sc._dqsn)return;sc._dqsn=1;
 sc.addEventListener("scroll",function(){if(sc._dqcg){var c=sc._dqcc;clearTimeout(sc._dqct);sc._dqct=setTimeout(function(){cgEnd(sc,c)},120);return}
  var j=nearC(sc);if(j>=0&&j!==sc._dqci){sc._dqci=j;sc.dispatchEvent(new CustomEvent("dqcenter",{bubbles:true,detail:{index:j,el:sc.children[j]}}))}settle(sc)},{passive:true})}
function bindSnaps(){qa("[data-c=ScrollView][data-snap=center]").forEach(bindSnap)}
DQLayout.center=function(sc,t,smooth){var c=typeof t==="number"?sc.children[t]:t;if(!sc||!c)return false;bindSnap(sc);
 sc._dqci=[].indexOf.call(sc.children,c);var d=ctrOff(sc,c);if(Math.abs(d)<.5)return true;sc._dqcg=1;sc._dqcc=c;clearTimeout(sc._dqct);sc._dqct=setTimeout(function(){cgEnd(sc,c)},smooth?400:80);
 var bh=smooth&&!(RM&&RM.matches)?"smooth":"auto";sc.scrollTo(isV(sc)?{top:sc.scrollTop+d,behavior:bh}:{left:sc.scrollLeft+d,behavior:bh});return true};
D.addEventListener("pointerdown",function(e){var sc=e.pointerType==="mouse"&&!e.button&&e.target.closest&&e.target.closest("[data-c=ScrollView][data-snap=center]");if(!sc)return;bindSnap(sc);
 var v=isV(sc),x0=v?e.clientY:e.clientX,l0=v?sc.scrollTop:sc.scrollLeft,mv=false;
 function move(ev){var dx=(v?ev.clientY:ev.clientX)-x0;if(!mv&&Math.abs(dx)>6){mv=true;sc.classList.add("dq-mdrag")}if(mv){if(v)sc.scrollTop=l0-dx;else sc.scrollLeft=l0-dx}}
 function up(){removeEventListener("pointermove",move);removeEventListener("pointerup",up);removeEventListener("pointercancel",up);if(mv){sc.classList.remove("dq-mdrag");sc._dqmv=Date.now();settle(sc)}}
 addEventListener("pointermove",move);addEventListener("pointerup",up);addEventListener("pointercancel",up)},true);
D.addEventListener("click",function(e){var sc=e.target.closest&&e.target.closest("[data-c=ScrollView][data-snap=center]");if(sc&&Date.now()-(sc._dqmv||0)<60){e.stopPropagation();e.preventDefault()}},true);
/* 23 跟手叠层翻页（T-411 看图刷图）：两层纸（top 在上、under 在下）跟着手指位移 dx 翻页。DQLayout.turnSet(host,dx,dir,o)：host 里 [data-turn=cur]（当前页）与 [data-turn=next]（要翻出的页），
   dir=1 往后翻（当前页滑走，露出下一页）、dir=-1 往前翻（上一页从旁盖回来）；o.end＝到头（只拉动一点，松手弹回），o.reduced＝减弱动效（只交叉淡入）。
   位移跨度取两页宽的平均（页面不量宽度），返回 {W,span}；DQLayout.turnClear(host) 清掉两层的位移。transform／opacity 只在这里写。 */
function turnPair(h){return[h.querySelector(":scope>[data-turn=cur]"),h.querySelector(":scope>[data-turn=next]")]}
DQLayout.turnWidth=function(h){return h.clientWidth||innerWidth};
DQLayout.turnSpan=function(h){var p=turnPair(h),a=p[0]&&p[0].firstElementChild,b=p[1]&&p[1].firstElementChild;return a&&b?Math.max(1,(a.offsetWidth+b.offsetWidth)/2):DQLayout.turnWidth(h)};
DQLayout.turnSet=function(h,dx,dir,o){o=o||{};var p=turnPair(h),s=p[0],u=p[1];if(!s||!u)return null;var W=DQLayout.turnWidth(h);
 s.style.zIndex=dir<0?"1":"";u.style.zIndex=dir<0?"2":"";
 if(o.end){var x=Math.abs(dx),b=(1-1/(x*.55/W+1))*W;s.style.transform="translateX("+(dx<0?-b:b)+"px)";s.style.opacity="";u.style.opacity="0";u.style.transform="";return{W:W,span:W}}
 var span=DQLayout.turnSpan(h),progress=Math.min(1,Math.abs(dx)/span);
 if(o.reduced){s.style.transform=u.style.transform="none";s.style.opacity=String(1-progress);u.style.opacity=String(progress);return{W:W,span:span}}
 var top=dir<0?u:s,lower=dir<0?s:u,reveal=dir<0?1-progress:progress;
 top.style.transform="translateX("+(-span*reveal)+"px)";
 top.style.opacity=String(Math.min(1,(1-reveal)*span/Math.min(span,W*.1)));
 lower.style.transform="scale("+(.96+.04*reveal)+")";
 lower.style.opacity=String(.55+.45*reveal);return{W:W,span:span}};
DQLayout.turnClear=function(h){turnPair(h).forEach(function(e){if(e){e.style.transform="";e.style.opacity="";e.style.zIndex="";e.style.transition=""}})};
DQLayout.turnTransition=function(h,ms,ease){var v=ms?"transform "+ms+"ms "+(ease||"cubic-bezier(.2,.8,.2,1)")+",opacity "+ms+"ms "+(ease||"cubic-bezier(.2,.8,.2,1)"):"none";turnPair(h).forEach(function(e){if(e)e.style.transition=v})};   /* 两层纸一起过渡（ms 为 0＝不过渡，跟手时用） */
DQLayout.turnReflow=function(h){return h.offsetWidth};   /* 先把起点位移落到布局里再开过渡 */
/* 24 瀑布流 Grid[data-flow=masonry]（T-411 动态列表组）：列是真实的列元素，卡片按顺序放进当时最矮的一列（并列取最左）。列数＝父级内容宽（扣掉父、子的左右内边距）按 --dq-ms-min／--dq-ms-gap／--dq-ms-max 算。
   已排好的卡留在原列（按 data-scroll-id 记在 key 对应的名下），只有新来的才量；列数变或 key 变才整体重排。阅读位置：滚停 150ms 记「第一张底边过了滚动区顶边的卡、顶边切掉它的比例 p、卡在顶边下的缝 d」，宽度变了（文字重排）按它放回。页面不量。 */
var MS={};
function msNum(cs,k,d){var v=parseFloat(cs.getPropertyValue(k));return isNaN(v)?d:v}
function msW(el){var p=el.parentNode,a=getComputedStyle(p),b=getComputedStyle(el);return p.clientWidth-(parseFloat(a.paddingLeft)||0)-(parseFloat(a.paddingRight)||0)-(parseFloat(b.paddingLeft)||0)-(parseFloat(b.paddingRight)||0)}
function msN(el){var cs=getComputedStyle(el),min=msNum(cs,"--dq-ms-min",300),gap=msNum(cs,"--dq-ms-gap",14),mx=msNum(cs,"--dq-ms-max",4);return Math.max(1,Math.min(mx,Math.floor((msW(el)+gap)/(min+gap))))}
function msCards(el){var L=[];[].forEach.call(el.children,function(e){if(e.hasAttribute("data-ms-col"))[].push.apply(L,e.children);else L.push(e)});return L}
function msKid(e){return e.getAttribute("data-scroll-id")||""}
function msScroller(el){for(var e=el.parentNode;e&&e!==D.body;e=e.parentNode){var o=getComputedStyle(e).overflowY;if(o==="auto"||o==="scroll")return e}return D.scrollingElement||R}
function msPut(el,C,st){var n=st.n,cols=[],pad=[],keep={},i;el.setAttribute("data-ms-n",n);
 if(n<2){st.col={};if(el.querySelector(":scope>[data-ms-col]")){el.textContent="";C.forEach(function(e){el.appendChild(e)})}return}
 el.textContent="";
 for(i=0;i<n;i++){var d=D.createElement("div");d.setAttribute("data-ms-col","");el.appendChild(d);cols.push(d);pad.push(parseFloat(getComputedStyle(d).paddingTop)||0)}
 C.forEach(function(e){var id=msKid(e),j=st.col[id];
  if(j==null||j>=n){j=0;for(i=1;i<n;i++)if(cols[i].offsetHeight-pad[i]<cols[j].offsetHeight-pad[j])j=i}
  keep[id]=j;cols[j].appendChild(e)});
 st.col=keep}
function msLay(el,id,key){var n=msN(el),st=MS[id],C=msCards(el);
 C.forEach(function(e,i){if(e._dqmi==null)e._dqmi=i});
 if(!st||st.key!==key||st.n!==n)st=MS[id]={key:key,n:n,col:{}};
 st.w=msW(el);st.el=el;msPut(el,C,st);msWatch();setTimeout(msNote,0)}
function msNote(){qa("[data-c=Grid][data-flow=masonry][data-ms-n]").forEach(function(el){var st=MS[el._dqmid];if(!st)return;st.an=null;
  var sc=msScroller(el),top=sc===D.scrollingElement||sc===R?0:sc.getBoundingClientRect().top,C,i,r;if(sc.scrollTop<=0)return;
  C=msCards(el).sort(function(a,b){return a._dqmi-b._dqmi});
  for(i=0;i<C.length;i++){r=C[i].getBoundingClientRect();if(r.bottom>top+1){st.an={id:msKid(C[i]),p:r.top<top?(top-r.top)/r.height:0,d:Math.max(0,r.top-top)};return}}})}
function msRe(){qa("[data-c=Grid][data-flow=masonry][data-ms-n]").forEach(function(el){var st=MS[el._dqmid];if(!st)return;var w=msW(el),n=msN(el);if(w===st.w)return;
  var C=msCards(el).sort(function(a,b){return a._dqmi-b._dqmi}),an=st.an,sc,r,i;st.w=w;
  if(n!==st.n){st.n=n;st.col={};msPut(el,C,st)}
  if(an)for(i=0;i<C.length;i++)if(msKid(C[i])===an.id){sc=msScroller(el);r=C[i].getBoundingClientRect();sc.scrollTop+=r.top+an.p*r.height-an.d-(sc===D.scrollingElement||sc===R?0:sc.getBoundingClientRect().top);break}})}
function msWatch(){if(!window.ResizeObserver)return;if(!MS._ro){MS._ro=new ResizeObserver(msRe);D.addEventListener("scroll",function(){clearTimeout(MS._t);MS._t=setTimeout(msNote,150)},{capture:true,passive:true})}
 qa("[data-c=Grid][data-flow=masonry]").forEach(function(el){var p=el.parentNode;if(p&&!p._dqmo){p._dqmo=1;MS._ro.observe(p)}})}
function bindMasonry(el,o){o=o||{};if(el._dqms&&!o.force)return;el._dqms=1;var id=o.id||el.getAttribute("data-flow-id")||el.parentNode.id||"dq",key=o.key!=null?o.key:(el.getAttribute("data-flow-key")||"");el._dqmid=id;msLay(el,id,key)}
DQLayout.masonry=function(el,o){if(el)bindMasonry(el,o)};
function bindMasonries(){qa("[data-c=Grid][data-flow=masonry]").forEach(function(el){bindMasonry(el)})}
/* 26 悬浮工具组 Overlay[data-align=trailing]（T-406 t_a758a777）：这一组占的宽高写到父级 --dq-ov-w／--dq-ov-h（px），同一父级里的非模态 Sheet 据此让位（layout.css 26）；页面不量 */
function bindOv(o){if(o._dqov||!window.ResizeObserver)return;o._dqov=1;var last="";
 var go=function(){var p=o.parentElement;if(!p)return;var w=o.offsetWidth,ht=o.offsetHeight,k=w+"x"+ht;if(k===last)return;last=k;p.style.setProperty("--dq-ov-w",w+"px");p.style.setProperty("--dq-ov-h",ht+"px")};
 new ResizeObserver(go).observe(o);go()}
function bindOvs(){qa("[data-c=Overlay][data-align=trailing]").forEach(bindOv)}
/* 28 K1 竖向 ScrollView 回报「当前段」：data-scroll-report=top＋data-scroll-offset=<px>（缺省 0）。找第一项 [data-scroll-id]（data-scroll-items 可改选择器）：底边减 offset 仍在条下沿（滚动区上沿＋scroll-padding-top）以下的那一项，变了就在滚动区写 data-scroll-position＝id 并派发 dqscrollposition（冒泡，detail:{id,report:"top"}）。绑定时、滚动、窗口变了、内容变了都重判。 */
function repEval(sc){sc._dqrq=0;if(!sc.isConnected)return;var off=parseFloat(sc.getAttribute("data-scroll-offset"))||0,line=sc.getBoundingClientRect().top+inset(sc),its=qa(sc.getAttribute("data-scroll-items")||"[data-scroll-id]",sc),id=null;
 for(var i=0;i<its.length;i++){if(its[i].getBoundingClientRect().bottom-off>line+.5){id=its[i].getAttribute("data-scroll-id");break}}
 if(id==null&&its.length)id=its[its.length-1].getAttribute("data-scroll-id");
 if(id!=null&&sc.getAttribute("data-scroll-position")!==id){sc.setAttribute("data-scroll-position",id);sc.dispatchEvent(new CustomEvent("dqscrollposition",{bubbles:true,detail:{id:id,report:"top"}}))}}
function repAsk(sc){if(!sc._dqrq)sc._dqrq=requestAnimationFrame(function(){repEval(sc)})}
function bindReport(sc){if(sc._dqrp)return;sc._dqrp=1;sc.addEventListener("scroll",function(){repAsk(sc)},{passive:true});new MutationObserver(function(){repAsk(sc)}).observe(sc,{childList:true,subtree:true});if(window.ResizeObserver)new ResizeObserver(function(){repAsk(sc)}).observe(sc);repAsk(sc)}
function bindReports(){qa("[data-c=ScrollView][data-scroll-report=top]:not([data-axis=horizontal])").forEach(bindReport)}
/* 29 K2 压线淡出：ScrollView[data-under="<选择器>"]（data-under-class 改类名，缺省 dq-under）。线＝滚动区上沿＋scroll-padding-top＋2px：匹配的后代上沿已过线（压在条下面）就带这个类；往上多看一屏（线以上 clientHeight 内的也判，快速往回滚时从上面进来的已经是对的）。
   只观察与「线上一屏」到线这一带相交的元素（IntersectionObserver，一带之外的不量、保持原样）；进出带和滚动时只量带里的，先量完再一起改。
   首帧同步定初值：绑定那一刻同步把类算好，并在滚动区上写 data-under-init 到下两帧之后——样式里 [data-under-init] *{transition:none} 即可让初值不走过渡（淡出的 transition 由页面写）。 */
function underLine(sc){return sc.getBoundingClientRect().top+inset(sc)+2}
function underCls(sc){return sc.getAttribute("data-under-class")||"dq-under"}
function underFlush(sc){sc._dqur=0;if(!sc.isConnected)return;var ln=underLine(sc),cls=underCls(sc),a=[];sc._dqus.forEach(function(e){if(!e.isConnected){sc._dqus.delete(e);return}a.push(e)});
 var m=a.map(function(e){return e.getBoundingClientRect().top<ln});a.forEach(function(e,i){if(e.classList.contains(cls)!==m[i])e.classList.toggle(cls,m[i])})}
function underAsk(sc){if(!sc._dqur)sc._dqur=requestAnimationFrame(function(){underFlush(sc)})}
function underObs(sc){if(!window.IntersectionObserver)return;if(sc._dqio)sc._dqio.disconnect();var h=sc.clientHeight||innerHeight,below=Math.max(0,h-inset(sc)-2);
 sc._dqio=new IntersectionObserver(function(es){var ln=underLine(sc),cls=underCls(sc);es.forEach(function(en){var e=en.target;if(en.isIntersecting)sc._dqus.add(e);else{sc._dqus.delete(e);e.classList.toggle(cls,e.getBoundingClientRect().top<ln)}});underAsk(sc)},{root:sc,rootMargin:h+"px 0px -"+below+"px 0px"});
 sc._dqun2.forEach(function(e){sc._dqio.observe(e)})}
function underScan(sc){var sel=sc.getAttribute("data-under");if(!sel)return;qa(sel,sc).forEach(function(e){if(!sc._dqun2.has(e)){sc._dqun2.add(e);if(sc._dqio)sc._dqio.observe(e)}});sc._dqun2.forEach(function(e){if(!e.isConnected){sc._dqun2.delete(e);sc._dqus.delete(e);if(sc._dqio)sc._dqio.unobserve(e)}})}
function bindUnder(sc){if(sc._dqun)return;sc._dqun=1;sc._dqun2=new Set;sc._dqus=new Set;
 sc.setAttribute("data-under-init","");underScan(sc);
 var ln=underLine(sc),cls=underCls(sc),a=[];sc._dqun2.forEach(function(e){a.push(e)});var m=a.map(function(e){return e.getBoundingClientRect().top<ln});a.forEach(function(e,i){e.classList.toggle(cls,m[i])});   /* 首帧：全量同步量一次，不走过渡 */
 underObs(sc);
 requestAnimationFrame(function(){requestAnimationFrame(function(){sc.removeAttribute("data-under-init")})});
 sc.addEventListener("scroll",function(){underAsk(sc)},{passive:true});
 new MutationObserver(function(){underScan(sc);underAsk(sc)}).observe(sc,{childList:true,subtree:true});
 if(window.ResizeObserver){var lh=sc.clientHeight;new ResizeObserver(function(){if(sc.clientHeight!==lh){lh=sc.clientHeight;underObs(sc)}underAsk(sc)}).observe(sc)}}
function bindUnders(){qa("[data-c=ScrollView][data-under]:not([data-axis=horizontal])").forEach(bindUnder)}
/* 新容器自动接上 */
/* 27 条高并入滚动留白 */
function barSync(sc){var t=0,b=0;[].forEach.call(sc.children,function(c){if(c.getAttribute("data-c")!=="SafeAreaInset")return;var h=c.getBoundingClientRect().height;if(c.getAttribute("data-edge")==="bottom")b+=h;else if(c.getAttribute("data-edge")==="top")t+=h});
 t=Math.round(t*100)/100;b=Math.round(b*100)/100;if(sc._dqbt===t&&sc._dqbb===b)return;var first=sc._dqbt===undefined;sc._dqbt=t;sc._dqbb=b;sc.style.setProperty("--dq-bar-top",t+"px");sc.style.setProperty("--dq-bar-bottom",b+"px");
 if(!first&&sc.getAttribute("data-anchor")==="keep")put(sc)}   /* 条变高：留白变了，按记着的锚点复位 */
function bindBars(sc){if(sc._dqbr||!window.ResizeObserver)return;var go=function(){barSync(sc)};
 var ro=new ResizeObserver(go),seen=[];sc._dqbr=ro;
 var sub=function(){[].forEach.call(sc.children,function(c){if(c.getAttribute("data-c")==="SafeAreaInset"&&seen.indexOf(c)<0){seen.push(c);ro.observe(c)}});go()};
 new MutationObserver(sub).observe(sc,{childList:true});sub()}
function bindAllBars(){qa("[data-c=ScrollView]:not([data-axis=horizontal])").forEach(bindBars)}
var raf=0;new MutationObserver(function(){if(!raf)raf=requestAnimationFrame(function(){raf=0;bind(D);bindAnchors();bindResizers();bindSentinels();bindGrow();bindStacks();bindAllBars();bindFits();bindScrubs();bindMores();bindMaps();bindMeasures();bindSnaps();bindMasonries();bindOvs();bindReports();bindUnders();qa("[data-c=ScrollView][data-paging]").forEach(bindPaging)})}).observe(R,{childList:true,subtree:true});
qa("[data-c=ScrollView][data-paging]").forEach(bindPaging);bind(D);bindAnchors();bindResizers();bindSentinels();bindGrow();bindStacks();bindAllBars();bindFits();bindScrubs();bindMores();bindMaps();bindMeasures();bindSnaps();bindMasonries();bindOvs();bindReports();bindUnders();
})();
/* 24 ProgressBar：DQLayout.fill(条, 0～1) 写 --dq-fill（已播比例）；条的画法在 layout.css 25，页面不写 width／left */
DQLayout.fill=function(el,f){if(!el)return false;f=Math.max(0,Math.min(1,+f||0));el.style.setProperty("--dq-fill",String(f));return true};
/* 25 DQLayout.reveal(滚动区, 项, smooth｜{block,smooth})：只滚这一个滚动区（不连带外层）。第三个参数是布尔＝老用法（项上沿对齐滚动区上沿，不认留白）；是对象＝认滚动区的 scroll-padding-top／bottom 和项的 scroll-margin-top／bottom：block "start"（缺省）上沿到留白线｜"nearest" 已完整在视野内就不动，否则滚最短一段｜"end"｜"center"。页面不量 offsetTop */
DQLayout.reveal=function(sc,el,o){if(!sc||!el)return false;var cs0=getComputedStyle(sc),bt=parseFloat(cs0.borderTopWidth)||0,sr=sc.getBoundingClientRect(),er=el.getBoundingClientRect();
 if(!o||typeof o!=="object"){var d0=er.top-sr.top-bt;sc.scrollTo({top:sc.scrollTop+d0,behavior:o?"smooth":"auto"});return true}
 var ec=getComputedStyle(el),pt=parseFloat(cs0.scrollPaddingTop)||0,pb=parseFloat(cs0.scrollPaddingBottom)||0,mt=parseFloat(ec.scrollMarginTop)||0,mb=parseFloat(ec.scrollMarginBottom)||0,
  vt=sr.top+bt+pt,vb=sr.top+bt+sc.clientHeight-pb,et=er.top-mt,eb=er.bottom+mb,b=o.block||"start",d;
 if(b==="nearest"){d=et<vt?et-vt:eb>vb?Math.min(eb-vb,et-vt):0}else if(b==="end")d=eb-vb;else if(b==="center")d=(et+eb)/2-(vt+vb)/2;else d=et-vt;
 sc._dqp=Date.now();sc.scrollTo({top:sc.scrollTop+d,behavior:o.smooth&&!(window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches)?"smooth":"auto"});return true};
