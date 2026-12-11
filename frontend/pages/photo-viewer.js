/* NWEB 看图与照片编辑：看图页（刷图、查看器、信息板、更多菜单、视频、Immich 查看器）页面代码。T-411（t_f30ed4cc）原样抽出，构建时 pages_inline 原位内联；各段的内容逐字节同抽出前（段标记见 pages_inline.py）。结构树见 kit-staging/handover/sdk-round-1206/NWEB-看图与照片编辑/结构树.md */
/*@@seg:swipe*/
/* ================= 刷图：套图（照「原型」的设计，Demo 定） =================
   · 程序自动分组，每套 40 张。四种模式各占书架上的一行：
       惊喜＝最多 10 张收藏过的 ＋ 至少 30 张没看过的，随机混排
       随机＝随机 40 张没看过的
       混合＝全库随机 40 张（看没看过都算）
       智能＝最多 10 张高分 ＋ 至少 25 张随机 ＋ 最多 5 张低分（AI 全库评分还没做，这一行先不开放）
   · 一套的状态：未开始 / 阅读中 / 已完成。一张照片成功显示、再离开，才记为已读；终页可以「标记为已读完」。
   · 没开始的套图由程序管理：看完一套，程序在这一行末尾补一套新的。
   · 以「套」为单位离线缓存；打开「本设备自动离线」后，没开始的套图由程序自动缓存，这时不能手动取消。
   · 已读、收藏是全局的（网格、文件夹、看图页、刷图都认同一份）。后端接 Immich 时写回 EXIF 评分：0＝未读、3＝已读、5＝收藏；
     接 Emby 时用 Emby 自己的已读记录和收藏记录。是否启用已读功能由部署的 .env 决定。 */
var MODES=[["surprise",K("swipe.mode.surprise"),K("swipe.mode.surprise.d"),{{I:sparkles}}],["random",K("swipe.mode.random"),K("swipe.mode.random.d"),{{I:shuffle}}],["mixed",K("swipe.mode.mixed"),K("swipe.mode.mixed.d"),{{I:layers}}],["smart",K("swipe.mode.smart"),K("swipe.mode.smart.d"),{{I:brain}}]],
    POOL=480,SETN=40,SETS=null;
(function(){for(var n=0;n<POOL;n++){if(n%4===1)S.read["p"+n]=1;if(n%13===5)S.fav["p"+n]=1}})();      /* 示例：约四分之一看过、三十几张收藏 */
function rng(seed){var s=seed>>>0;return function(){s=(s*1664525+1013904223)>>>0;return s/4294967296}}
function shuf(a,r){a=a.slice();for(var i=a.length-1;i>0;i--){var j=Math.floor(r()*(i+1)),t=a[i];a[i]=a[j];a[j]=t}return a}
function mkset(mode,seq){var r=rng(seq*7919+mode.length*104729+17),all=[],un=[],fv=[],used={};
 SETS[mode].forEach(function(s){if(!s.done)s.ids.forEach(function(n){used[n]=1})});                     /* 同一行里还没看完的套图之间不重复 */
 for(var n=0;n<POOL;n++){if(S.gone["p"+n]||used[n]||isv(n))continue;   /* 刷图只取照片，照片库里的视频不进套图 */all.push(n);if(S.fav["p"+n])fv.push(n);else if(!S.read["p"+n])un.push(n)}   /* 未读＝没看过也没收藏（对应评分 0）；收藏的单算 */
 var ids;
 if(mode==="surprise"){var f=shuf(fv,r).slice(0,10),inF={};f.forEach(function(n){inF[n]=1});ids=shuf(f.concat(shuf(un.filter(function(n){return!inF[n]}),r).slice(0,SETN-f.length)),r)}
 else if(mode==="random")ids=shuf(un,r).slice(0,SETN);
 else ids=shuf(all,r).slice(0,SETN);
 return ids.length?{id:mode+"-"+seq,mode:mode,seq:seq,ids:ids,pos:0,done:false,off:0}:null}
function sets(){if(SETS)return SETS;SETS={surprise:[],random:[],mixed:[]};["surprise","random","mixed"].forEach(function(m){for(var i=1;i<=6;i++){var s=mkset(m,i);if(s)SETS[m].push(s)}});
 SETS.surprise[0].pos=14;SETS.random[1].pos=27;SETS.surprise[0].off=2;SETS.surprise[1].off=2;return SETS}             /* 示例：两套看到一半、两套已离线 */
function sfind(id){var S2=sets(),m=id.split("-")[0];return S2[m].filter(function(s){return s.id===id})[0]}
function sstate(s){return s.done?"done":s.pos>0?"reading":"new"}      /* 状态码；显示时 t("swipe.state."+码) */
function soff(s){return s.done?0:s.off}
/* 离线缓存是自动的：联网时程序按书架顺序把没看完的套图一套一套存到本机，看完的那套缓存随即清掉。书架最上面的小块显示进度。 */
function offstat(){var S2=sets(),all=0,ok=0,cur=null;["surprise","random","mixed"].forEach(function(m){S2[m].forEach(function(s){if(s.done)return;all++;if(s.off===2)ok++;else if(s.off===1&&!cur)cur=s})});
 var done=ok>=all;return'<i class="'+(done?"ok":"ing")+'">'+(done?IC.okc:IC.dl)+'</i><div><b>'+t("swipe.off.title")+'</b><small>'+(done?t("swipe.off.allDone",{n:all}):t("swipe.off.progress",{ok:ok,all:all})+(cur?t("swipe.off.current",{d:cur.dl||0,n:cur.ids.length}):""))+'</small><u><em style="width:'+(all?Math.round((ok+(cur?(cur.dl||0)/cur.ids.length:0))/all*100):100)+'%"></em></u></div>'}
function offpaint(){var b=$("offb");if(!b)return;b.innerHTML=offstat();[].forEach.call(document.querySelectorAll(".bk"),function(k){if(!k.dataset.set)return;var s=sfind(k.dataset.set),o=soff(s),cv=k.querySelector(".cv"),e=cv.querySelector(".of");
  if(!o){if(e)e.remove();return}if(!e){e=document.createElement("em");cv.insertBefore(e,cv.firstChild)}var cl="of"+(o===1?" ing":"");if(e.className!==cl){e.className=cl;e.innerHTML=o===1?IC.dl:IC.okc}})}
setInterval(function(){if(!SETS)return;var t=null;["surprise","random","mixed"].some(function(m){return SETS[m].some(function(s){if(!s.done&&s.off!==2){t=s;return true}})});if(!t)return;
 t.off=1;t.dl=Math.min(t.ids.length,(t.dl||0)+8);if(t.dl>=t.ids.length)t.off=2;offpaint()},900);                       /* 示例：模拟缓存进度 */
function shelf(){var S2=sets();
 return'<div class="shelf"><div class="offb" id="offb" role="status">'+offstat()+"</div>"+MODES.map(function(M){var L=S2[M[0]];
  return'<h2 class="rowh">'+M[3]+t(M[1])+"<small>"+t(M[2])+"</small></h2>"+(L?'<div class="hrow">'+L.map(function(s){var st=sstate(s),o=soff(s),cv=s.ids[0];
    return'<div class="bk'+(s.done?" done":"")+'" data-set="'+s.id+'"><span class="stk"><i class="'+c(s.ids[2])+'"></i><i class="'+c(s.ids[1])+'"></i></span><i class="cv '+c(cv)+'" role="img" aria-label="'+t("swipe.cover")+'">'+(o?'<em class="of'+(o===1?" ing":"")+'" aria-label="'+(o===1?t("swipe.offIng"):t("swipe.offDone"))+'">'+(o===1?IC.dl:IC.okc)+"</em>":"")+(s.pos>0&&!s.done?'<u style="width:'+Math.round(s.pos/s.ids.length*100)+'%"></u>':"")+"</i><small>"+t("swipe.state."+st)+(st==="reading"?" · "+s.pos+" / "+s.ids.length:" · "+t("swipe.photos",{n:s.ids.length}))+"</small></div>"}).join("")+"</div>"
   :'<div class="soon">'+IC.lock+"<span>"+t("swipe.smartSoon")+"</span></div>")}).join("")+"</div>"}
/* 读一套：纵向一张一屏。当前这张成功显示过、再滑走，才记已读 */
var RD={s:null,i:0};
function badge(n,safe){if(!meU())return"";var id="p"+n,f=S.fav[id],r=S.read[id];return f||r?bdgw((f?'<em class="f">'+IC.heart+"</em>":"")+(r?"<em>"+IC.chk+"</em>":""),safe):""}   /* 角标＝底座 Overlay 角标槽（bdgw 在大模板）；看图页里的（pimg、pvdbl）传 safe，让开外壳 */
function reader(id){var s=sfind(id);if(!s)return;OV.f=function(){if(RD.s)reader(RD.s.id)};RD.s=s;RD.i=Math.min(s.pos,s.ids.length-1);var M=MODES.filter(function(m){return m[0]===s.mode})[0];
 ov('<section class="pg full sr" id="sr" aria-label="'+t("swipe.setLabel",{mode:t(M[1])})+'"><div class="srm" id="srm" data-c="ScrollView" data-snap="center">'+s.ids.map(function(n,j){var pid="p"+n;
   var inf=pinfo(n);
   return'<div class="sc" data-j="'+j+'" style="--a:'+ar(n)+'"><i class="'+c(n)+'">'+badge(n)+'</i><footer><button data-favp="'+pid+'" aria-pressed="'+!!S.fav[pid]+'" aria-label="'+t("photos.like")+'">'+IC.heart+'</button><div><b>'+inf.name+"</b><small>"+inf.path+"</small></div><span>"+(j+1)+" / "+s.ids.length+"</span></footer></div>"}).join("")+
   '<div class="sc end" data-j="'+s.ids.length+'"><div class="endc"><b>'+t("swipe.end.title")+'</b><span>'+(s.done?t("swipe.end.done"):t("swipe.end.note"))+'</span><button class="glass cap txt press" data-sdone="'+s.id+'">'+IC.okc+t("swipe.markDone")+'</button><button class="glass cap txt press" data-shut="1">'+t("swipe.backShelf")+'</button></div></div></div>'+
  '<div class="ptop"><button class="glass round press" data-shut="1" aria-label="'+t("swipe.backShelf")+'">'+IC.back+'</button><span class="glass cap txt" id="srt">'+t(M[1])+"</span></div></section>");
 /* 每张照片是一张卡，上下的卡会露出来；滚动停下时吸到最靠中间的那张，它就是「正在看的这张」 */
 var m=$("srm"),C=m.children;
 DQLayout.center(m,RD.i);   /* 竖向 ScrollView data-snap=center：滚到当前行、当前行跟随、停下复位都归底座（dqcenter／dqcenterend／DQLayout.center），页面不量 offsetTop／高度 */
 m.addEventListener("dqcenter",function(e){var j=e.detail.index;clearTimeout(RD.t);RD.t=setTimeout(function(){if(j===RD.i)return;
   if(RD.i<s.ids.length)sread(s.ids[RD.i]);RD.i=j;s.pos=Math.max(s.pos,Math.min(j,s.ids.length))},140)});
 m.addEventListener("dqcenterend",function(e){DQLayout.center(m,e.detail.index,true)})}

/*@data*/var PDIR=["2026/2026年旅游/7月","2026/2026年旅游/8月","2026/2026年旅游/11月","2026/2026年宠物/2","2026/2026年宠物/56","2026/2026年美食/8","2026/2026年美食/10/鸡翅/可乐鸡翅","2025/2025年旅游/春","2025/2025年旅游/秋","2025/毕业"],PLACE="Sample City";/*@end*/   /* PLACE：照片的拍摄地（媒体库反查出来的地名，算用户内容） */
function pinfo(n){return{path:PDIR[(n*7+3)%PDIR.length],name:"IMG_"+(4021+n*3)+".jpg"}}
function sread(n){var id="p"+n;if(S.read[id])return;S.read[id]=1;var el=document.querySelector('#srm .sc .scc i.'+c(n));
 [].forEach.call(document.querySelectorAll("#srm .sc"),function(x){var j=+x.dataset.j;if(RD.s&&RD.s.ids[j]===n)x.querySelector("i").innerHTML=badge(n)})}
function sdone(id){var s=sfind(id);s.ids.forEach(function(n){S.read["p"+n]=1});s.done=true;s.off=0;s.pos=s.ids.length;var L=sets()[s.mode],nx=mkset(s.mode,L[L.length-1].seq+1);if(nx)L.push(nx);   /* 看完一套：程序在这一行末尾补一套 */
 shut();draw(true);toast(nx?t("swipe.toast.doneNew"):t("swipe.toast.done"))}
function soffline(id){var s=sfind(id);if(S.set.autooff&&!s.done&&s.pos===0){toast(t("swipe.toast.auto"));return}
 if(s.off){s.off=0;toast(t("swipe.toast.unoff"))}else{s.off=1;toast(t("swipe.toast.saving",{n:s.ids.length}));setTimeout(function(){if(s.off===1){s.off=2;if($("srof"))$("srof").innerHTML=IC.okc;else if(!$("ov").firstChild)draw(true);toast(t("swipe.toast.saved"))}},1400)}
 if($("srof"))$("srof").innerHTML=s.off===2?IC.okc:IC.dl}
/* 相册树：按文件路径管理。f 是这一层自己的照片张数，d 是下一层 */
/*@data*/var TREE={n:"",d:[
 {n:"2026",d:[
  {n:"2026年旅游",d:[{n:"7月",f:6},{n:"8月",f:9},{n:"11月",f:4}]},
  {n:"2026年宠物",f:1,d:[{n:"2",f:5},{n:"3",f:3},{n:"56",f:7}]},
  {n:"2026年美食",f:1,d:[{n:"8",f:4},{n:"9",f:2},{n:"10",f:1,d:[{n:"鸡翅",d:[{n:"可乐鸡翅",f:2}]}]}]}]},
 {n:"2025",d:[{n:"2025年旅游",d:[{n:"春",f:5},{n:"秋",f:4}]},{n:"毕业",f:3}]}]};/*@end*/
(function(){var k=0;(function walk(x){x.d=x.d||[];x.ids=[];for(var j=0;j<(x.f||0);j++)x.ids.push(k++%60);x.all=x.ids.slice();x.d.forEach(function(y){walk(y);x.all=x.all.concat(y.all)})})(TREE)})();   /* all：这一层和下面所有层的照片，自己这层的排前面 */
function anode(){var x=TREE;S.path.forEach(function(n){var y=x.d.filter(function(z){return z.n===n})[0];if(y)x=y});return x}
function content(g,k){vgHost(g===1);var n=NAV[g].kids[k][0],h="",i,px=phxContent(g,k);if(px!=null)return px;
 var q=S.q.trim().toLowerCase(),hit=function(x){return!q||x.toLowerCase().indexOf(q)>=0},none=function(sub){return'<div class="empty">'+IC.find+"<b>"+t("common.noResults")+"</b><span>"+(sub||t("common.tryOther"))+"</span></div>"},tile=function(id,cl){var n=+id.slice(1),v=isv(n);if(S.gone[id]||!pok(n))return"";return'<i class="'+cl+(S.sel[id]?" on":"")+'" data-it="'+id+'" data-kind="photo"'+(v?' data-v="1"':"")+">"+badge(n)+(v?vdur(VIDN[n][0]):"")+"</i>"};   /* 视频：右下角时长角标（已读、收藏角标在右上） */
 if(g<2){var mst=mstate(g?"video":"photo");if(mst!=="ok")return mempty(g?"video":"photo");if(API.live)return g?lvcontent(NAV[1].kids[k]):lpcontent(k)}   /* 真实模式：媒体浏览下一批接通，先占位，不拿假数据冒充 */       /* 管理员没指定库、或没绑定 Emby 账号：空状态 */
 if(g===0&&k===0){if(q)return none(t("photos.search.no"));for(i=0;i<60;i++)h+=tile("p"+i,c(i));return'<div class="grid">'+h+"</div>"}
 if(g===0&&k===1){   /* 文件夹：相册按路径一层层进。每层先列下一层的相册（封面取自己这层的照片，不够或没有就往更深的层里找），再列这一层自己的照片 */
  var nd=anode(),cr="",d=nd.d.filter(function(x){return hit(x.n)});
  if(S.path.length)cr='<nav class="crumb" aria-label="'+t("photos.path")+'"><button data-path="0">'+t("photos.allAlbums")+'</button>'+S.path.map(function(x,j){return"<span>›</span>"+(j===S.path.length-1?"<b>"+x+"</b>":'<button data-path="'+(j+1)+'">'+x+"</button>")}).join("")+"</nav>";
  h=d.map(function(x){var cv=x.all.filter(function(n){return!S.gone["p"+n]}).slice(0,4);   /* 只取封面要用的前四张；不显示张数和子相册数（后端不存这些，现算太重） */
   return'<div class="alb" data-alb="'+x.n+'"><div class="cov n'+cv.length+'">'+cv.map(function(n){return'<i class="'+c(n)+'"></i>'}).join("")+"</div><b>"+x.n+"</b></div>"}).join("");
  var ph=q?"":nd.ids.map(function(n){return tile("p"+n,c(n))}).join("");
  if(!h&&!ph)return cr+none();
  return cr+(h?'<div class="albs">'+h+"</div>":"")+(ph?'<div class="grid">'+ph+"</div>":"")}
 if(g===0&&k===2)return q?none(t("swipe.search.no")):shelf();
 if(g===0&&k===3){for(i=0;i<9;i++)h+=tile("p"+(i*3+2),c(i*3+2));return'<div class="sub">'+t("photos.favSub")+'</div><div class="grid">'+h+"</div>"}
 if(g===1)return vdemo(k,q,hit,none);
 return pcontent()}
/*@@seg:swipe2*/
/* 服务的显示顺序（b33）：CFG.nav.order 是服务键的数组；不认识的键、重复的丢掉，漏掉的按默认顺序补在后面，一个都不认识就用默认 */
var NAVDEF=["posts","photos","videos","chat"];
function navNorm(o){var ids=NAV.map(function(x){return x.id}),ok=[];if(Array.isArray(o))o.forEach(function(k){k=typeof k==="string"?k.trim():"";if(ids.indexOf(k)>=0&&ok.indexOf(k)<0)ok.push(k)});if(!ok.length)return NAVDEF.slice();NAVDEF.forEach(function(k){if(ok.indexOf(k)<0)ok.push(k)});return ok}
function navDemo(){var q=new URLSearchParams(location.search).get("navorder");return q?q.split(","):null}   /* 测试用：?navorder=chat,posts,photos,videos 盖过实例设置 */
function navOrdSet(o){CFG.nav={order:navNorm(navDemo()||o)}}
function navOrd(){var o=CFG.nav&&CFG.nav.order||NAVDEF,r=[];o.forEach(function(k){NAV.forEach(function(x,i){if(x.id===k)r.push(i)})});return r}
function navFirst(){var o=navOrd();for(var j=0;j<o.length;j++)if(svcVis(o[j]))return o[j];return-1}
/* T-112 D：按帧合并 + 视图作用域。dqFrame(key,fn)：同一帧里同一个 key 只跑最后一次（窗口、可视区事件用）；
   dqsOn / dqsIv / dqsOb 把事件、定时器、观察器登记在一个视图名下，视图退出时 dqsLeave(名) 一次全清（挂载时登记、退出时清除）。 */
var FRQ={},DQSC={};
function dqFrame(k,f){var had=FRQ[k];FRQ[k]=f;if(had)return;requestAnimationFrame(function(){var g=FRQ[k];FRQ[k]=0;if(g)g()})}
function dqFrameStop(k){FRQ[k]=0}
/*@@seg:swipe3*/
/* 按节点把已有的 DOM 改成新 html：键（id / data-cbtix / data-cbg / data-mid / data-cv）一样且内容没变的节点原样保留，变了的只改那一块；输入框、图片、图标整个换（图片沿用原 <img>） */
function dqKey(n){if(n.nodeType!==1)return"#t";var d=n.dataset||{};return n.id?"i"+n.id:d.cbtix?"x"+d.cbtix+n.tagName:d.cbg?"g"+d.cbg:d.mid?"m"+d.mid:d.cv?"c"+d.cv:n.tagName+"."+n.className}
function dqPatch(el,html){var w=document.createElement("div");w.innerHTML=html;dqKids(el,w,6)}
function dqKids(o,n,d){var old={};[].forEach.call(o.childNodes,function(c){var k=dqKey(c);(old[k]=old[k]||[]).push(c)});
 var out=[].map.call(n.childNodes,function(c){var q=old[dqKey(c)],m=q&&q.shift();return m?dqSame(m,c,d):c});
 [].slice.call(o.childNodes).forEach(function(c){if(out.indexOf(c)<0)o.removeChild(c)});
 out.forEach(function(c,i){if(o.childNodes[i]!==c)o.insertBefore(c,o.childNodes[i]||null)})}
function dqSame(m,c,d){if(m.nodeType!==1){if(m.nodeValue!==c.nodeValue)m.nodeValue=c.nodeValue;return m}
 if(m.outerHTML===c.outerHTML)return m;
 if(d<=0||m.namespaceURI!=="http://www.w3.org/1999/xhtml"||/^(TEXTAREA|INPUT|SELECT|IMG|VIDEO|AUDIO|CANVAS)$/.test(m.tagName)){imKeepImg(m,c);return c}
 [].slice.call(m.attributes).forEach(function(a){if(!c.hasAttribute(a.name))m.removeAttribute(a.name)});[].forEach.call(c.attributes,function(a){if(m.getAttribute(a.name)!==a.value)m.setAttribute(a.name,a.value)});
 dqKids(m,c,d-1);return m}
function dqsAdd(sc,off){(DQSC[sc]||(DQSC[sc]=[])).push(off)}
function dqsOn(sc,tg,ev,fn,o){tg.addEventListener(ev,fn,o);dqsAdd(sc,function(){tg.removeEventListener(ev,fn,o)})}
function dqsIv(sc,fn,ms){var id=setInterval(fn,ms);dqsAdd(sc,function(){clearInterval(id)})}
function dqsOb(sc,ob){dqsAdd(sc,function(){ob.disconnect()});return ob}
function dqsLeave(sc){var l=DQSC[sc];DQSC[sc]=null;if(l)l.forEach(function(f){try{f()}catch(_){}})}
/* Each retained page owns its main element, scroll offset and rendered children.
   Other routes still share the original main. Only the timeline stays attached
   while hidden: moving its decoded images would itself churn the image list. */
var viewSlots=new Map(),viewBase,viewMedia,viewActive;
function viewMount(key){var m=$("view");if(!viewBase)viewBase=m;
 if(viewMedia!==LMS){for(var old of viewSlots.values())if(old!==m)old.remove();viewSlots.clear();viewMedia=LMS;viewActive=null}
 var next=key?viewSlots.get(key):viewBase;if(!next){next=document.createElement("main");viewSlots.set(key,next)}
 if(m!==next){var parent=m.parentNode,anchor=m.nextSibling;m._top=m.scrollTop;m.removeAttribute("id");
  if(viewActive==="photo"&&viewSlots.get("photo")===m){m.hidden=true;m.inert=true;m.querySelectorAll('[id]').forEach(function(e){e.dataset.parkId=e.id;e.removeAttribute('id')})}else m.remove();
  if(!next.isConnected)parent.insertBefore(next,anchor);
  next.id="view";next.hidden=false;next.inert=false;next.querySelectorAll('[data-park-id]').forEach(function(e){e.id=e.dataset.parkId;delete e.dataset.parkId});
 }
 viewActive=key;return next}
/* Videos home: patch the mounted page by data-it key instead of replacing it. Unchanged cards keep their DOM nodes (and loaded images); changed, new and removed cards are replaced, inserted and dropped. */
function vkeyStamp(r){[].forEach.call(r.querySelectorAll("[data-it]"),function(e){e._h=e.outerHTML})}
function vkeyPatch(m,html){var tp=document.createElement("template");tp.innerHTML=html;var f=tp.content;
 for(var c=f.firstChild;c;c=c.nextSibling)if(c.nodeType===3&&c.nodeValue.trim())return false;
 for(var c2=m.firstChild;c2;c2=c2.nextSibling)if(c2.nodeType===3&&c2.nodeValue.trim())return false;
 var sig=function(e){return e.tagName+"."+e.className},sync=function(o,n){[].slice.call(o.attributes).forEach(function(a){if(!n.hasAttribute(a.name))o.removeAttribute(a.name)});[].forEach.call(n.attributes,function(a){if(o.getAttribute(a.name)!==a.value)o.setAttribute(a.name,a.value)})};
 var walk=function(o,n){var olds=[].slice.call(o.children),keyed={},un={},used=new Set(),ref=olds[0]||null;
  olds.forEach(function(e){var k=e.getAttribute("data-it");if(k!=null)keyed[k]=e;else(un[sig(e)]||(un[sig(e)]=[])).push(e)});
  [].slice.call(n.children).forEach(function(e){var k=e.getAttribute("data-it"),x=k!=null?keyed[k]:(un[sig(e)]||[]).shift();
   if(x&&!used.has(x)){used.add(x);if(x===ref)ref=x.nextElementSibling;else o.insertBefore(x,ref);
    if(k!=null){if(x._h!==e.outerHTML){o.replaceChild(e,x);e._h=e.outerHTML}}
    else if(x.outerHTML!==e.outerHTML){if(e.querySelector("[data-it]")&&x.querySelector("[data-it]")){sync(x,e);walk(x,e)}else o.replaceChild(e,x)}}
   else{o.insertBefore(e,ref);if(k!=null)e._h=e.outerHTML;else vkeyStamp(e)}});
  olds.forEach(function(e){if(!used.has(e)&&e.parentNode===o)o.removeChild(e)})};
 walk(m,f);return true}
function draw(keep){if(!svcVis(S.g)){var g0=navFirst();if(g0>=0)S.g=g0}if(!kvis(NAV[S.g].kids[S.k[S.g]]))S.k[S.g]=Math.max(0,NAV[S.g].kids.findIndex(kvis));
 journalVisitSync();
 if(!meU()&&R.classList.contains("sel"))R.classList.remove("sel");
 var G=NAV[S.g],k=S.k[S.g],VG=[];R.classList.toggle("photo-ro",S.g===0&&photoReadOnly());R.classList.toggle("photo-browse",S.g===0);navOrd().forEach(function(i){if(svcVis(i))VG.push(i)});
 var nsel=Object.keys(S.sel).length,sel=R.classList.contains("sel");R.classList.remove("swipe");R.classList.toggle("nobadge",!!S.nobadge[S.g+"-"+k]);
 var vo=vpgOpts(),vtop=!!(vo&&vtbOn()),vfi=S.g===1&&!sel?vfltIdx():-1;   /* T-346：视频页顶上一行 / 筛选圆钮 */
 $("tt").textContent=sel?(nsel?t("sel.count",{n:nsel}):t("sel.title")):klab(G.kids[k]);var sb0=$("selbtn"),sround=S.g===1&&!sel&&R.classList.contains("topbar");sb0.classList.toggle("round",sround);sb0.classList.toggle("cap",!sround);sb0.classList.toggle("txt",!sround);   /* T-346：宽屏顶上一行里「选择」是圆钮（图标），窄屏仍是文字胶囊 */
 if(sround){sb0.innerHTML=IC.okc;sb0.setAttribute("aria-label",t("common.select"))}else{sb0.textContent=sel?t("common.done"):t("common.select");sb0.removeAttribute("aria-label")}
 [].forEach.call($("selbar").querySelectorAll("button"),function(b){b.disabled=!nsel});
 var memp=S.g<2&&mstate(S.g?"video":"photo")!=="ok";
 /* T-314：动态这一栏的标题菜单换成横向选项条 ui.scope-chips（其他栏目的标题照旧）；照片的看法（网格／文件夹／刷图）拆成视图切换 ui.segment .dq-vs 靠右，「收藏」改成标题后的「全部／收藏」横向选项条 */
 var tposts=S.g===2&&!sel,PVK=["grid","folder","swipe"],pkey=G.kids[k]&&G.kids[k][1],pview=S.g===0&&!sel&&!memp&&(PVK.indexOf(pkey)>=0||pkey==="heart"),
  pvs=pview?G.kids.map(function(n,j){return j}).filter(function(j){return PVK.indexOf(G.kids[j][1])>=0&&kvis(G.kids[j])}):[],phj=phxK("heart"),phv=pview&&phj>=0&&kvis(G.kids[phj]);
 if(pview&&pkey!=="heart")S.pv=k;if(pview)$("tt").textContent=t("svc."+G.id);
 $("ttl").hidden=vtop;R.classList.toggle("vtb",vtop);R.classList.toggle("ttsc",false);   /* T-293 ③：动态也是「标题 ⌄」，页面列表和筛选都在标题菜单里，不再有横向选项条和顶行筛选圆钮 */
 var tsh=phv?(pkey==="heart"?scopeHtml({id:"ttpf",aria:t("common.favorites"),opts:[{t:t("common.all"),on:false,k:{"data-tpf":"all"}},{t:t("common.favorites"),on:true,k:{"data-tpf":"fav"}}]}):vsw({id:"ttpk",label:t("phs.f.type"),options:[[0,t("common.all")],[1,t("phs.f.photos")],[2,t("phs.f.videos")]].map(function(x){return{id:String(x[0]),label:x[1]}}),value:String(S.pmt||0),fit:".top",on:function(v){S.pmt=+v;menu(false);draw(true)}})):vtop?scopeHtml({id:"vpgt",aria:t("nav.navigation"),cls:"dqh-scope-host",opts:vo}):"",tse=$("ttsc");   /* T-293 ⑥：图库顶上「全部｜照片｜视频」；收藏是边栏里的一项（收藏页里仍有「全部｜收藏」回到图库） */
 if(tse._h!==tsh){tse._h=tsh;tse.innerHTML=tsh}tse.hidden=!tsh;tse.classList.toggle("pf",!tposts&&!vtop);
 var vsh=pview&&pkey!=="heart"&&pvs.length>1?vsw({id:"ttpv",label:t("pj.view"),options:pvs.map(function(j){return{id:String(j),label:klab(G.kids[j]),icon:kic(G.kids[j])}}),value:String(k),fit:".top",on:function(v){S.k[0]=+v;menu(false);draw()}}):"",tve=$("ttvs");
 if(tve._h!==vsh){tve._h=vsh;tve.innerHTML=vsh}tve.hidden=!vsh;
 R.classList.toggle("ttpv",pview);ttFit();
 $("upbtn").hidden=!((S.g===0&&k===1&&S.path.length||vfolder())&&!sel&&!memp);          /* 文件夹视图（照片的文件夹、视频里按文件夹进的库）不在顶层时：标题左边出现返回，回上一层 */
 vxTop();$("fab").hidden=S.g!==2||!meU();$("ibtn").hidden=S.g!==2||!meU();if(S.g===2&&meU()){ibcheck();scload()}$("fbtn").style.display=API.live&&S.g<2?"none":"";{var fl=$("flbtn");fl.hidden=vfi<0;if(vfi>=0){fl.dataset.tk=String(vfi);fl.setAttribute("aria-pressed",String(S.k[1]===vfi))}else delete fl.dataset.tk}   /* T-346：筛选圆钮 → 去「全部视频」那页（库、未看／已看） */if(API.live&&S.g<2&&R.classList.contains("finding"))find(false);   /* 真实模式：照片、视频的后端没有搜索，先不显示搜索 */$("selbtn").style.display=S.g===2||memp||!meU()?"none":"";$("lgbtn").textContent=t("guest.signIn");
 var scope=journalScope(),key=scope?(scope==='home'?journalVisit.mode:'journal'):(S.g===0&&k===0&&!memp&&tlOn()?'photo':S.g===1&&k===0&&!memp?'video':null),back=key&&viewActive!==key;
 if(!scope)journalShown=null;
 var m=viewMount(key),y=back?(m._top||0):m.scrollTop;if(S.g===3){if(!CH.fnd&&R.classList.contains("finding")){R.classList.remove("finding");$("fbtn").setAttribute("aria-expanded",false);$("q").value="";S.q=""}R.classList.toggle("finding",!!CH.fnd)}else if(CH.fnd){CH.fnd=false;CH.q="";R.classList.remove("finding")}
 R.classList.toggle("chatm",S.g===3);$("selbar").innerHTML=(S.g===3?IMSEL():SELB())+'<button class="fgmore" aria-haspopup="menu" hidden aria-label="'+t("common.more")+'">'+IC.more+"</button>";[].forEach.call($("selbar").querySelectorAll("button"),function(b,i,A){if(!b.classList.contains("fgmore")){b.disabled=!nsel;b.dataset.pri=String(A.length-i)}});selFold()
 if(S.g===3){if(!$("chat"))m.innerHTML='<div class="imc" id="chat"></div>';imDraw()}else{imOff();WV=[];LMcur=[];LMpri=null;var html=vpgrow()+content(S.g,k),photo=key==='photo'&&html.includes('id="tl"'),samePhoto=photo&&m._state===TL.s&&m._lang===LANG&&$("tl"),sameVideo=key==='video'&&m._html===html&&!WV.length;
 var timelineHost=key==='photo'&&html.includes('data-phxv="timeline"')&&m.firstElementChild?.dataset.phxv==='timeline';
 if(scope)journalPaint(m,html);else if(!timelineHost&&!samePhoto&&!sameVideo){if(key==='video'&&m._html&&!WV.length&&vkeyPatch(m,html)){}else{m.innerHTML=html;if(key==='video')vkeyStamp(m)}}
 if(key==='video')m._html=html;if(key==='photo'){m._state=photo?TL.s:null;m._lang=LANG;if(back&&(samePhoto||timelineHost)&&TL.s?.meta==="ok")tlLoadMeta(TL.s,true)}
 fdDraw(m);if(key)m.scrollTop=y;wvmount();if(!key)m.scrollTop=keep?y:0;if(WV.length)wvpaint(false);if(API.live&&S.g<2)setTimeout(lmnear,0)}
 var tb=$("tabs");tb.style.setProperty("--i",VG.indexOf(S.g));tb.style.setProperty("--n",VG.length);      /* 访客：只显示有公开内容的服务 */
 tb.innerHTML='<span class="pill"></span>'+VG.map(function(i){var x=NAV[i];return'<button role="tab" data-g="'+i+'" aria-selected="'+(i===S.g)+'" title="'+t("svc."+x.id)+'">'+x.icon+'<span>'+t("svc."+x.id)+"</span></button>"}).join("");
 $("tbar").innerHTML='<button class="sb" data-side="1" aria-label="'+t("nav.showSidebar")+'" aria-controls="side">'+PNL+"</button>"+VG.map(function(i){var x=NAV[i];return'<button role="tab" data-g="'+i+'" aria-selected="'+(i===S.g)+'">'+t("svc."+x.id)+"</button>"}).join("");
 $("tree").innerHTML=VG.map(function(i){var x=NAV[i],op=secOpen(i);
  /* T-293 返修 ⑩：宽屏 900 高放不下三组全展开（聊天、设置在屏外）——分组默认只展开当前所在的一组，用户点过的照它；T-293 ⑬：边栏只放能去的地方。聊天只有一项＝直接一行（不展开出唯一的「全部会话」）；动态的「推荐／最新」和页里的两段重复，不列；照片的几种看法合成一项「图库」（看法在顶栏切）；设置是一行，不钉底。
     被收起的行仍留在 DOM（data-k 照旧，各处按序号找它们的代码不受影响），只是不显示。 */
  if(i===3&&x.kids.filter(kvis).length===1){var n3=x.kids.filter(kvis)[0],j3=x.kids.indexOf(n3);return'<button class="sec lone" data-g="3" data-k="'+j3+'" aria-current="'+(S.g===3?"page":"false")+'">'+x.icon+t("svc."+x.id)+"</button>"}
  var PVK0=["grid","folder","swipe"],gal=0;
  return'<button class="sec" data-sec="'+i+'" aria-expanded="'+op+'">'+t("svc."+x.id)+CHD+'</button><div class="rows"'+(op?"":" hidden")+">"+x.kids.map(function(n,j){if(!kvis(n))return"";var lab=imesc(klab(n)),cur=i===S.g&&j===S.k[i],hid=false;
   if(i===2&&(n[5]==="foryou"||n[5]==="latest"))hid=true;
   if(i===0&&PVK0.indexOf(n[1])>=0){if(gal)hid=true;else{gal=1;lab=imesc(t("photos.view.gallery"));var kc=x.kids[S.k[0]];cur=S.g===0&&!!kc&&PVK0.indexOf(kc[1])>=0}}
   return'<button data-g="'+i+'" data-k="'+j+'"'+(hid?" hidden":"")+' aria-current="'+(cur?"page":"false")+'">'+kic(n)+lab+"</button>"}).join("")+"</div>"}).join("")+'<button class="sec lone" data-open="settings">'+IC.gear+t("settings.title")+"</button>";
 $("menu").innerHTML=G.kids.map(function(n,j){if(!kvis(n))return"";if(pview&&(PVK.indexOf(n[1])>=0||n[1]==="heart"))return j===(pvs[0]!=null?pvs[0]:k)?mrow('role="menuitemradio" data-k="'+k+'" aria-checked="true"',kic(n),t("svc."+G.id)):"";   /* 照片的看法和收藏已在顶栏：菜单里合成一行「照片」 */
  return mrow('role="menuitemradio"'+(S.g===2?' class="pgrow"':'')+' data-k="'+j+'" aria-checked="'+(j===k)+'"',kic(n),imesc(klab(n)))}).join("")+   /* 视图图标按视图键取：grid、folder、swipe、heart、star、filter、clock、pill；视频的库按库类型取 */
  (S.g===0&&k!==2&&!memp?"<hr>"+[[K("photos.show.all"),IC.login],[K("photos.show.photos"),IC.img],[K("photos.show.videos"),IC.video]].map(function(x,j){return mrow('role="menuitemradio" data-pmt="'+j+'" aria-checked="'+(S.pmt===j)+'"',x[1],t(x[0]))}).join(""):"")+   /* 显示选项：全部 / 只看照片 / 只看视频 */
  (S.g===2?pfMenuRows():"")+(S.g===2&&meU()&&(SC.items||[]).length?"<hr>"+SC.items.map(function(x){return mrow('role="menuitem" data-scgo="'+mdesc(x.id)+'"',IC.bookmark2,imesc(x.title))}).join(""):"")+(S.g===2&&rssUrl()?"<hr>"+mrow('role="menuitem" data-rsscopy="'+mdesc(rssUrl())+'"',IC.rss,t("rss.copy")):"")+
  (S.g===0&&meU()?"<hr>"+b100row()+mrow('role="menuitemcheckbox" data-badge="1" aria-checked="'+!S.nobadge[S.g+"-"+k]+'"',IC.bdg,t("photos.showBadges")):"")+"<hr>"+mrow('role="menuitem" data-open="settings"',IC.gear,t("settings.title"));
 imDot();if(S.g===3){imfit();imHead()}if(window.dqTone)dqTone()}
/* ---- 叠层：整页、面板、确认框 ---- */
function glassUp(){[].forEach.call(document.querySelectorAll(".glass"),function(el){window.dqLens&&dqLens(el)});window.dqTone&&dqTone()}
var OV={f:null};   /* OV.f：重画当前叠层的函数（换语言时用） */
function ov(html){pvStale(html);var o=$("ov"),k=html?o.querySelector(":scope>.llask"):null;o.innerHTML=html;if(k){o.appendChild(k);var kb=k.querySelector(".prim");if(kb)kb.focus()}glassUp()}
/* V0 看图层交给呈现栈（DQLayout.present）：关闭（返回键、Esc、系统返回、下滑、页面里的 shut()）都走 DQLayout.dismiss／popLayer，收尾统一在 dqclose 里做 */
function pvPresented(){var p=$("pv");return p&&window.DQLayout&&DQLayout.stack().indexOf(p)>=0?p:null}
var PVQUIET=0;
function pvStale(html){var q=pvPresented();if(q&&html&&html.indexOf('id="pv"')<0){PVQUIET=1;try{DQLayout.dismiss(q)}finally{PVQUIET=0}}}   /* 别的叠层顶掉看图层（没走 shut）：只把它从呈现栈摘掉，不做关闭收尾 */
function shut(){var p=pvPresented();if(p){DQLayout.dismiss(p);return}shutDo()}
document.addEventListener("dqclose",function(e){if(!e.target||e.target.id!=="pv"||PVQUIET)return;PVAFD=!PVPOP;shut()});   /* 系统返回（popstate）已经退过一格历史；Esc、关闭键、shut() 的 history.back() 还在路上：收尾里的 OV.after 等它退完再跑，免得 after 里 pushState 排在 back 前面 */
var PVAFD=false,PVPOP=0;addEventListener("popstate",function(){PVPOP=1;setTimeout(function(){PVPOP=0},0)},true);   /* 捕获阶段先于底座的 popstate 处理：标出「这次关闭是系统返回引起的」 */
function pvAfter(af){if(!PVAFD){af();return}PVAFD=false;var done=0,go=function(){if(done)return;done=1;removeEventListener("popstate",go);af()};addEventListener("popstate",go);setTimeout(go,400)}
function shutDo(){var af=OV.after;OV.after=null;if($("pv"))pvvoff();if(PV.lv){lvleave();PV.lv=null;PV.last=null}UB=null;if($("pv")&&PV.src)PV.last=null;if($("pv")&&PV.last!=null&&meU()){S.read["p"+PV.last]=1;PV.last=null;setTimeout(function(){draw(true)},0)}if($("sr")&&RL.id)lrclose();if($("sr")&&RD.s){if(RD.i<RD.s.ids.length)sread(RD.s.ids[RD.i]);RD.s=null;setTimeout(function(){draw(true)},0)}$("ov").innerHTML="";OV.f=null;PV.src=null;window.dqTone&&dqTone();if(af)pvAfter(af)}
function toast(t){var d=document.createElement("div");d.className="glass cap toast";d.textContent=t;$("app").appendChild(d);glassUp();setTimeout(function(){d.remove()},1600)}
/* 点行内代码胶囊／代码块复制钮：写入剪贴板；剪贴板接口不可用（非安全页、旧 Safari）时退回选中文字再 execCommand("copy") */
function cpcDo(el,src){var s=src.textContent,ok=function(){el.classList.add("ok");clearTimeout(el._t);el._t=setTimeout(function(){el.classList.remove("ok")},1400);toast(t("common.copied"))},
 fb=function(){var r=document.createRange(),sel=getSelection(),d=false;r.selectNodeContents(src);sel.removeAllRanges();sel.addRange(r);try{d=document.execCommand("copy")}catch(_){}if(d)ok()};
 if(navigator.clipboard&&navigator.clipboard.writeText&&window.isSecureContext)navigator.clipboard.writeText(s).then(ok,fb);else fb()}
window.addEventListener("click",function(e){var el=e.target&&e.target.closest&&e.target.closest("code.cpc,.mdcp");if(!el)return;e.preventDefault();e.stopImmediatePropagation();cpcAct(el)},true);
window.addEventListener("keydown",function(e){var el=e.target;if((e.key==="Enter"||e.key===" ")&&el&&el.matches&&el.matches("code.cpc")){e.preventDefault();e.stopImmediatePropagation();cpcAct(el)}},true);
function ptop(title,extra){return'<div class="ptop"><button class="glass round press" data-shut="1" aria-label="'+t("common.back")+'">'+IC.back+"</button>"+(title?'<b class="tone">'+title+"</b>":"")+'<span class="grow"></span>'+(extra||"")+"</div>"}
/* ================= 看图页（交互照原型 photo-turn / surface-gestures 的写法） =================
   白底、整屏、不裁切；左右滑翻页：新照片在下层不动，旧照片像一张纸跟手滑走；上滑拉出信息卡；下滑退出；点一下收起/显示控件。 */
var AR=[.75,1.33,1,1.78,.67,1.5,.8,1.25];function ar(n){return isv(n)?VIDN[n][1]/VIDN[n][2]:AR[n%AR.length]}
function pok(n){return!S.pmt||(S.pmt===1?!isv(n):isv(n))}          /* 显示选项：0 全部、1 只看照片、2 只看视频（界面状态，不进地址） */
function pimg(n){if(PV.src)return psimg(n);if(PV.lv)return lvimg(n);if(PE.ed["p"+n])return peImg("p"+n,n,isv(n));return'<i class="'+c(n)+'" style="--a:'+ar(n)+'"'+(isv(n)?' data-v="1"':"")+">"+(S.set.bigbadge?badge(n,1):"")+"</i>"}
/* Bucket timestamps include the capture offset. Format that wall time without applying the device zone a second time. */
function pvTimeSet(item, detail){
 var capsule=$("pvtime"), first=$("pvtplace"), second=$("pvtmeta");
 if(!capsule)return;
 item=item||{}; detail=detail||{};
 var value=detail.takenAt!=null?detail.takenAt:item.takenAt;
 var stamp=value==null?NaN:new Date(value).getTime();
 capsule.hidden=!Number.isFinite(stamp);
 if(capsule.hidden)return;
 var offset=detail.tzOffsetHours!=null?detail.tzOffsetHours:item.tzOffsetHours;
 var fixed=typeof offset==="number"&&Number.isFinite(offset);
 var date=new Date(stamp+(fixed?offset*3600000:0)), now=new Date();
 var year=fixed?date.getUTCFullYear():date.getFullYear();
 var day=Date.UTC(year,fixed?date.getUTCMonth():date.getMonth(),fixed?date.getUTCDate():date.getDate());
 var age=(Date.UTC(now.getFullYear(),now.getMonth(),now.getDate())-day)/86400000;
 var dateOptions=age>=2&&age<=6?{weekday:"long"}:{month:"long",day:"numeric"};
 if(age!==0&&age!==1&&!dateOptions.weekday&&year!==now.getFullYear())dateOptions.year="numeric";
 var clockOptions={hour:"numeric",minute:"2-digit",hourCycle:new Intl.DateTimeFormat(undefined,{hour:"numeric"}).resolvedOptions().hourCycle};
 if(fixed){dateOptions.timeZone="UTC";clockOptions.timeZone="UTC"}
 var label=age===0||age===1?new Intl.RelativeTimeFormat(LOC(),{numeric:"auto"}).format(-age,"day"):new Intl.DateTimeFormat(LOC(),dateOptions).format(date);
 if(LANG==="en")label=label.charAt(0).toUpperCase()+label.slice(1);
 var clock=new Intl.DateTimeFormat(LOC(),clockOptions).format(date);
 var location=detail.place||item.place||{};
 var city=String(location.city||item.city||"").trim();
 var area=String(location.district||location.neighborhood||location.neighbourhood||location.suburb||location.county||item.district||item.neighborhood||"").trim();
 var located=phxImm()&&city&&area&&city!==area;
 first.textContent=located?city+" - "+area:label;
 second.textContent=located?label+" "+clock:clock;
}
function plist(){var L=[];for(var i=0;i<60;i++)if(!S.gone["p"+i])L.push(i);return L}
var PV={n:0,list:[]};
/* V0：看图层挂进 #ov 并交呈现栈；已经在栈里（换语言等重画）就原地换里面的内容，不再压第二层 */
function pvMount(html){var old=pvPresented();if(old){var d=document.createElement("div");d.innerHTML=html;var nw=d.firstElementChild;old.className=nw.className;old.setAttribute("aria-label",nw.getAttribute("aria-label"));old.replaceChildren.apply(old,[].slice.call(nw.childNodes));glassUp();return}
 ov(html);DQLayout.present($("pv"))}
function viewer(n,list){OV.f=function(){viewer(PV.n,PV.list)};PV.last=null;if(!PV.lv)PV.cur=null;PV.tlo=null;PV.list=PV.src||PV.lv?list:(list||plist()).filter(function(i){return!S.gone["p"+i]&&(pok(i)||i===n)});PV.n=n;
 pvMount('<section class="pv'+(PV.src?" psrc":"")+'" id="pv" data-c="FullScreenCover" aria-label="'+t("photos.viewer")+'"><div class="pvc" id="pvc" data-turn-host><div class="pvl" id="pvu" data-turn="next"></div><div class="pvl" id="pvs" data-turn="cur"></div></div>'+
  '<div class="ptop" data-c="Toolbar" data-placement="top"><button class="glass round press" data-placement="leading" data-shut="1" aria-label="'+t("common.back")+'">'+IC.back+'</button>'+   /* V2 顶栏：返回｜时间胶囊｜计数与右侧工具 */
  '<div data-placement="principal"><div class="glass cap pvtime" id="pvtime" hidden aria-live="polite"><b id="pvtplace"></b><small id="pvtmeta"></small></div></div><span class="glass cap txt" data-placement="trailing" id="pvn"></span></div>'+
  '<div class="pbarw" data-c="Toolbar" data-placement="bottom" data-rail="column"><div data-placement="principal"><div class="glass cap pbar" data-fga="pbar">'+(PV.src?'<button data-psrc-dl="1" aria-label="'+t("common.download")+'">'+IC.dl+'</button>':"")+'<button data-act1="share" aria-label="'+t("common.share")+'">'+IC.share+'</button><button id="pvfav" aria-label="'+t("common.favorite")+'">'+IC.heart+'</button><button id="pvdel" aria-label="'+t("common.delete")+'">'+IC.trash+'</button></div></div></div>'+   /* V2′ 底部操作条：底部 Toolbar（principal 居中；竖轴里竖排靠 trailing 侧由 data-rail=column 管） */
  '<div class="pvov" data-c="Overlay" data-align="fill" data-inset="safe" data-raised="top"><span data-slot="c"><button class="glass round press pvplay" id="pvplay" data-pvv="play" aria-label="'+t("photos.playVideo")+'" hidden>'+IC.play+"</button></span>"+   /* 视频：封面上居中的播放按钮；播放后换成下面这条精简控件 */
  '<div class="pvctlw" data-slot="bc"><div class="glass cap pvctl" id="pvctl" hidden><button data-pvv="pp" id="pvpp" aria-label="'+t("video.playPause")+'">'+IC.play+'</button><span id="pvt1">0:00</span><u id="pvseek" data-c="ProgressBar" role="slider" aria-label="'+t("video.progress")+'"><b id="pvfill" data-fill></b><em id="pvknob" data-knob></em></u><span id="pvt2"></span>'+
   '<button data-pvv="mute" id="pvmu" aria-label="'+t("video.mute")+'">'+IC.vol+'</button><button data-pvv="fs" id="pvfs" aria-label="'+t("video.fullscreen")+'">'+IC.max+"</button></div></div></div>"+
  '<div class="tb" id="pvtb" data-placement="bottom" aria-label="'+t("photos.strip")+'"></div><button class="pvh" id="pvh" data-pvinfo="1" aria-label="'+t("photos.pullInfo")+'"><b></b></button>'+
  '<section class="glass pvi" id="pvi" data-c="Sheet" data-slide data-width="full" aria-label="'+t("photos.info")+'"><header id="pvih"><b></b><span>'+t("photos.infoShort")+'</span><button data-pvinfo="0" aria-label="'+t("common.close")+'">'+IC.x+'</button></header><div id="pvib"></div></section></section>');
 if(PV.lv){pvdraw();return}
 tbmake($("pvtb"),PV.list.map(function(n){var a=PV.src&&PV.src.items[n];return a?[a.cls||"pimg",PV.src.ar(n),false,pubImage(a.url)?a.thumbnailUrl||a.url:a.url]:[c(n),ar(n),isv(n)]}),function(i){PV.n=PV.list[i];pvdraw()});
 pvdraw()}
function pvdraw(){if(PV.src){pvsrcdraw();return}if(PV.lv){lvdraw();return}if(meU()&&PV.last!=null&&PV.last!==PV.n)S.read["p"+PV.last]=1;PV.last=PV.n;   /* 上一张显示过、现在离开了：记已读 */
 var n=PV.n,id="p"+n,a=ar(n),w=a>=1?4032:3024,h=Math.round(w/a);
 $("pvs").innerHTML=pimg(n);DQLayout.turnClear($("pvc"));$("pvu").innerHTML="";
 $("pvn").textContent=(PV.list.indexOf(n)+1)+" / "+PV.list.length;
 pvTimeSet(null,{takenAt:isv(n)&&clip("p"+n)?clip("p"+n).at:ptaken(n)});
 $("pvfav").dataset.favp=id;$("pvfav").setAttribute("aria-pressed",!!S.fav[id]);$("pvdel").dataset.del1=id;
 var cm=isv(n)&&clip(id),F=cm?[[t("photos.f.duration"),fsec(cm.sec)],[t("photos.f.res"),cm.w+" × "+cm.h],[t("photos.f.fps"),t("photos.f.fpsV",{n:cm.fps})],[t("photos.f.codec"),cm.codec+" · AAC"],[t("photos.f.bytes"),funit(cm.mb,"megabyte")],[t("photos.f.taken"),fdate(cm.at,{dateStyle:"long",timeStyle:"short"})],[t("photos.f.path"),imesc(cm.path)],[t("photos.f.name"),cm.name]]   /* 视频：时长、分辨率、帧率、编码、大小、拍摄时间、路径与文件名 */
   :[[t("photos.f.name"),"IMG_"+(4100+n)+".HEIC"],[t("photos.f.size"),w+" × "+h],[t("photos.f.bytes"),funit(2.1+n%7*.4,"megabyte")],[t("photos.f.taken"),fdate(ptaken(n),{dateStyle:"long",timeStyle:"short"})],[t("photos.f.camera"),"iPhone 17 Pro · 24 mm · ƒ1.78"],[t("photos.f.place"),PLACE]];
 $("pvib").innerHTML='<div class="grp">'+F.map(function(x){return'<div class="li">'+x[0]+"<small>"+x[1]+"</small></div>"}).join("")+"</div>";
 $("pvi").setAttribute("aria-label",cm?t("photos.infoV"):t("photos.info"));
 tbgo($("pvtb"),PV.list.indexOf(n));pvvset(n);
 window.dqTone&&dqTone();rsync()}
/* ---- 看图页里的视频：同一个查看器里播（不跳视频模块）。进来是封面和居中的播放按钮，不自动播（设置里能改成静音自动播）；
   控件只有播放/暂停、进度、时间、静音、全屏；播放时 3 秒没操作就和其他控件一起收起；翻走就停。已读规则和照片一样：显示过、离开才记 ---- */
var PVV={el:null,t:0};
function fsec(sec){try{if(Intl.DurationFormat)return new Intl.DurationFormat(LOC(),{style:"short"}).format(sec>=60?{minutes:Math.floor(sec/60),seconds:sec%60}:{seconds:sec})}catch(_){}return(sec>=60?funit(Math.floor(sec/60),"minute")+" ":"")+funit(sec%60,"second")}
function pvvoff(){var v=PVV.el;if(v&&v._lit)pvprogClose(v);PVV.el=null;clearTimeout(PVV.t);if(v){try{v.pause()}catch(_){}vattach(v,null);v.remove()}var p=$("pv");if(p)p.classList.remove("vplay","th","rot","mv")}
function pvvset(n){if(PV.lv)return;pvvoff();var v=isv(n),p=$("pv");if(!p)return;p.classList.toggle("isv",v);$("pvplay").hidden=!v;$("pvctl").hidden=true;
 if(v){$("pvt1").textContent="0:00";$("pvt2").textContent=fmt(VIDN[n][0]);DQLayout.fill($("pvseek"),0);if(b100vauto())pvvplay(true)}}
function pvvplay(auto){var host=$("pvs").firstChild,v=PVV.el,lit=PV.lv&&PV.lv.items[PV.n];if(!host||!(lit?lit.kind==="video":isv(PV.n)))return;
 if(!v){v=document.createElement("video");v.id="pvv";v.setAttribute("playsinline","");v.preload="metadata";v.muted=!!auto;if(lit)lvvsrc(v,lit);else{v.src=asset("sample.mp4");v.style.filter="hue-rotate("+(PV.n*47)+"deg)"}host.insertBefore(v,host.firstChild);PVV.el=v;
  ["play","pause","volumechange"].forEach(function(ev){v.addEventListener(ev,pvvsync)});v.addEventListener("timeupdate",pvvtick);v.addEventListener("loadedmetadata",pvvtick);
  v.addEventListener("ended",function(){var p=$("pv");if(p)p.classList.remove("q");pvvsync()});if(lit)pvprogArm(v,lit)}
 var pr=v.play();pr&&pr.catch(function(){});$("pvplay").hidden=true;$("pvctl").hidden=false;$("pv").classList.add("vplay");glassUp();pvvsync();pvvarm()}
function pvvsync(){var v=PVV.el;if(!v||!$("pvpp"))return;$("pvpp").innerHTML=v.paused?IC.play:IC.pause;$("pvmu").innerHTML=v.muted?IC.mute:IC.vol;$("pvfs").innerHTML=$("pv").classList.contains("th")?IC.min:IC.max;if(v.paused){clearTimeout(PVV.t);$("pv").classList.remove("q")}else pvvarm()}
function pvvtick(){var v=PVV.el;if(!v||!$("pvfill"))return;var d=v.duration||(PV.lv?(PV.lv.items[PV.n]||{}).duration||0:VIDN[PV.n][0]),f=d?v.currentTime/d:0;DQLayout.fill($("pvseek"),f);$("pvt1").textContent=fmt(v.currentTime);$("pvt2").textContent=fmt(d)}
function pvvarm(){clearTimeout(PVV.t);var v=PVV.el;if(!v||v.paused)return;PVV.t=setTimeout(function(){var p=$("pv");if(p&&PVV.el&&!PVV.el.paused&&!p.classList.contains("info"))p.classList.add("q")},3000)}   /* 播放时 3 秒没操作：控件收起 */
function pvvact(a){var v=PVV.el;
 if(a==="play"){pvvplay(!B100V.sound);return}
 if(!v)return;
 if(a==="pp"){if(v.paused){var pr=v.play();pr&&pr.catch(function(){})}else v.pause()}
 else if(a==="mute"){v.muted=!v.muted;B100V.sound=!v.muted;if(v.muted)v.setAttribute("muted","");else{v.removeAttribute("muted");if(v.paused){var pr2=v.play();pr2&&pr2.catch(noop)}}b100vsync()}
 else if(a==="fs"){fsToggle($("pv"),v);pvvsync()}
 pvvarm()}
/* ---- 缩略条（照片查看页和剧照大图共用） ---- */
function tbmake(el,items,pick){el.setAttribute("data-c","ScrollView");el.setAttribute("data-axis","horizontal");el.setAttribute("data-snap","center");   /* V3：底座横向 ScrollView＋中心取位（data-snap=center），位置、拖动、取位都归底座 */
 el.innerHTML=items.map(function(x,j){var pub=pubImage(x[3]);return'<i class="'+x[0]+(x[2]?" tv":"")+'" style="--a:'+x[1]+(x[3]&&!pub?';background:center/cover url(&quot;'+mdesc(x[3])+'&quot;)':"")+'" data-tb="'+j+'">'+(pub?'<img '+pubThumbAttr(x[3])+' alt="">':'')+'</i>'}).join("");   /* x[2]：视频，缩略图上带一个小播放标记 */el._pick=pick;el._i=-1;
 if(!el._tbb){el._tbb=1;
  el.addEventListener("dqcenter",function(e){el.classList.add("drag");   /* 滚动／拖动中：离中线最近的那张成为当前（拖动中 .drag：缩略条窗口不重建） */
   el._drag=true;try{el._pick(e.detail.index)}finally{el._drag=false}});
  el.addEventListener("dqcenterend",function(){el.classList.remove("drag");tbgo(el,el._i)});   /* 停下：当前项复位到中心 */
  el.addEventListener("click",function(e){var t=e.target.closest("[data-tb]");if(t&&+t.dataset.tb!==el._i)el._pick(+t.dataset.tb)})}}
function tbgo(el,i,keep){if(!el||!el.firstChild)return;var T=el.children,first=el._i<0;if(el._i!==i){if(T[el._i])T[el._i].classList.remove("on");if(T[i])T[i].classList.add("on");el._i=i}
 if(keep||el._drag||!T[i])return;DQLayout.center(el,T[i],!first)}
document.addEventListener("pointerdown",function(e){if(e.target.closest&&e.target.closest(".tb"))e.stopPropagation()},true);   /* 缩略条上的按下不再传给看图／剧照的翻页手势 */
function pvdbl(){if(photoReadOnly())return;if(PV.src)return;if(PV.lv){lvdbl();return}var n=PV.n,id="p"+n,im=$("pvs").firstChild;if(!im)return;if(mrog()){if(!meU())return;toast(t("media.needBind"));return}S.fav[id]=!S.fav[id];$("pvfav").setAttribute("aria-pressed",!!S.fav[id]);
 var o=im.querySelector(".bdw");if(o)o.remove();if(S.set.bigbadge)im.insertAdjacentHTML("beforeend",badge(n,1));var hp=document.createElement("span");hp.className="hpop"+(S.fav[id]?"":" off");hp.innerHTML=IC.heart;im.appendChild(hp);setTimeout(function(){hp.remove()},720)}
document.addEventListener("pointerdown",function(e){var ct=e.target.closest&&e.target.closest("#pvctl");if(!ct)return;clearTimeout(PVV.t);var sk=e.target.closest("#pvseek"),v=PVV.el;
 if(!sk||!v){var up0=function(){removeEventListener("pointerup",up0);pvvarm()};addEventListener("pointerup",up0);return}
 e.preventDefault();var rot=$("pv").classList.contains("rot"),mv=function(ev){var r=sk.getBoundingClientRect(),f=rot?(ev.clientY-r.top)/r.height:(ev.clientX-r.left)/r.width;if(v.duration)v.currentTime=Math.max(0,Math.min(1,f))*v.duration;pvvtick()};mv(e);
 var up=function(){removeEventListener("pointermove",mv);removeEventListener("pointerup",up);pvvarm()};addEventListener("pointermove",mv);addEventListener("pointerup",up)});   /* 拖进度条：和翻页手势互不相干 */
window.addEventListener("keydown",function(e){if(e.key!=="Escape")return;var p=pvPresented();if(!p||document.querySelector("#ov .a3"))return;   /* 呈现栈的 Esc 在 document 捕获阶段关层；看图页自己的几格先在 window 捕获阶段退 */
 var go=function(f){e.preventDefault();e.stopPropagation();f()};
 if(p.classList.contains("th"))go(function(){fsToggle(p,PVV.el);pvvsync()});else if(p.classList.contains("info"))go(function(){pvinfo(false)});else if(p.classList.contains("q"))go(function(){p.classList.remove("q")})},true);
function pvinfo(open){var p=$("pv");if(!p)return;p.classList.toggle("info",open);$("pvi").toggleAttribute("data-open",!!open);pviDrag("")}
/* 上拉／下拉信息板的手势位移：手指位置换成面板的内联位移（底座 Sheet 的 --dq-drag 只管「已打开往下拖」，没有「从收起态跟手上拉」）；松手、翻开、收起时传空串清掉。手势例外登记在 tools/measure-exceptions.json */
function pviDrag(v){$("pvi").style.transform=v}
function pvend(dir){var i=PV.list.indexOf(PV.n)+dir;return i<0||i>=PV.list.length}          /* 到头了：第一张不能再往前，最后一张不能再往后，不循环 */
var PV_TAPNAV=false;   /* b103: tap the left / right 30% of the picture = previous / next. Off by product decision; swipe and arrow keys still switch. */
document.addEventListener("load",function(e){
 var im=e.target;if(!PV.lv||!im.matches||!im.matches(".pvl > .lvi > img.lvp,.pvl > .lvi > img.lvt"))return;
 var box=im.parentNode,it=PV.lv.items[+box.dataset.lvi];
 if(!it||PE.ed[it.id]||!im.naturalHeight)return;
 // A late thumbnail cannot replace the decoded preview or the playing video's dimensions.
 if(box.dataset.b100ar==="video")return;
 if(!im.classList.contains("lvt")||!PSW.ar[it.id])pswNote(it,im);
 var r=pswAr(it);
 if(parseFloat(box.style.getPropertyValue("--a"))!==r){box.style.setProperty("--a",r)}
 if(!PSW.a&&$("pv")&&$("pv").classList.contains("mv")&&PSW.gd<0&&$("pvu").firstElementChild===box)pswSet(PSW.gx,-1);   /* a late natural size changes both the box and its edge alignment in this frame */
 box.removeAttribute("data-psw-pending");
},true);
addEventListener("pointercancel",function(){var p=$("pv");if(p&&p.classList.contains("mv")&&!PSW.a)pswCancel(PSW.gx||0,PSW.gd||1)});
/* desktop trackpad: a two-finger horizontal swipe pages like a finger drag; one page per swipe (momentum after the decision is swallowed). Vertical wheel: untouched */
addEventListener("wheel",function(e){var p=$("pv");if(!p||!e.target.closest||!e.target.closest("#pv")||e.target.closest("#pvi,#pvtb,#pvctl")||e.ctrlKey||p.classList.contains("th")||p.classList.contains("info"))return;
 if(Math.abs(e.deltaX)<=Math.abs(e.deltaY))return;e.preventDefault();var now=e.timeStamp;if(PSW.wl&&now-PSW.wl<300){PSW.wl=now;return}PSW.wl=0;
 var w=PSW.w,W=pswW();if(!w){pswStop();w=PSW.w={dx:0,dir:0,t:0};pswTr(0);p.classList.add("mv")}
 w.dx-=e.deltaX*(e.deltaMode===1?16:1);w.dx=Math.max(-W,Math.min(W,w.dx));var dir=w.dx<0?1:-1;if(dir!==w.dir){w.dir=dir;pswPrep(dir)}pswSet(w.dx,dir);clearTimeout(w.t);
 if(!pvend(dir)&&Math.abs(w.dx)>Math.min(W*.2,160)){PSW.w=null;PSW.wl=now;pvturn(dir,w.dx);return}
 w.t=setTimeout(function(){if(PSW.w!==w)return;PSW.w=null;pswCancel(w.dx,w.dir)},160)},{passive:false});
/* ---- b114 photo paging: the current photo slides away, the next one is revealed in place beneath it ---- */
var PSW={a:null,ar:{},keep:{},v:0,w:null,wl:0,gx:0,gd:0};
function pswRed(){return matchMedia("(prefers-reduced-motion:reduce)").matches}
function pswW(){var c=$("pvc");return c?DQLayout.turnWidth(c):1}   /* V1：宽度、翻页位移、透明度都由底座 DQLayout.turn* 给（宿主 #pvc，两层纸 data-turn=cur|next） */
function pswAr(it){var k=PSW.ar[it.id];return k||(it.w&&it.h?it.w/it.h:it.ratio||1)}   /* the decoded picture's own aspect wins over list metadata (Immich sends 1 when it does not know) */
function pswUnknown(it){return !(it.w>0&&it.h>0)||(it.w===1000&&it.h===1000)}
function pswNote(it,im){
 if(!im.naturalWidth||!im.naturalHeight)return;
 var r=im.naturalWidth/im.naturalHeight;
 if(pswUnknown(it)||Math.abs(Math.log(r/(it.w/it.h)))>.04)PSW.ar[it.id]=r;
 else delete PSW.ar[it.id];
}
function pswOk(u){var k=PSW.keep[u];return!!(k&&k.ok)}
/* keep the previous and next photo decoded at display size (preview), warm the one after; nothing else is held */
function pswNear(n){var A=PV.lv;if(!A)return;var want={};
 var ahead=typeof netPrefetchAhead==="function"?netPrefetchAhead():3,ord=[];for(var z=1;z<=ahead;z++)ord.push(n+z);ord.push(n-1);
 ord.forEach(function(j,ix){var x=A.items[j];if(!x)return;var u=x.kind==="photo"&&!x._c?lpprev(x):x.thumb;if(!u||x._c)return;
  if(j===n+1||j===n-1)want[u]=1;if(PSW.keep[u])return;var im=new Image(),rec={im:im,ok:false};im.decoding="async";
  im.onload=function(){pswNote(x,im);(im.decode?im.decode():Promise.resolve()).then(function(){rec.ok=true},function(){rec.ok=true})};
  if(j===n+1||j===n-1)PSW.keep[u]=rec;if(typeof netWarm==="function")netWarm(im,u);else im.src=u});
 Object.keys(PSW.keep).forEach(function(u){if(!want[u])delete PSW.keep[u]})}
function pswPrep(dir){var L=PV.list,i=L.indexOf(PV.n),u=$("pvu");if(!u)return;
 if(pvend(dir)){u.innerHTML="";u.dataset.n="";return}var t=L[i+dir];
 if(u.dataset.n!==String(t)){u.innerHTML=pimg(t);u.dataset.n=t}}
/* The centred image boxes touch after half the sum of their widths. Read layout widths:
   scale and translation belong to the gesture and must not feed back into the measurement. */
function pswSpan(){var c=$("pvc");return c?DQLayout.turnSpan(c):pswW()}
function pswSet(dx,dir){var s=$("pvs"),u=$("pvu"),c=$("pvc");if(!s||!u||!c)return;
 PSW.gx=dx;PSW.gd=dir;
 DQLayout.turnSet(c,dx,dir,{end:pvend(dir),reduced:pswRed()})}
function pswTr(ms,ease){var c=$("pvc");if(c)DQLayout.turnTransition(c,ms,ease)}
function pswClear(){var c=$("pvc"),u=$("pvu"),p=$("pv");if(c)DQLayout.turnClear(c);if(u){u.innerHTML="";u.dataset.n=""}if(p)p.classList.remove("mv")}
function pswCancel(dx,dir){var W=pswW(),red=pswRed(),ms=red?160:Math.round(Math.max(160,Math.min(280,280*Math.abs(dx)/W+80)));pswStop();
 pswTr(ms);pswSet(0,dir);var u=$("pvu");if(u)u.style.opacity="0";
 var a=PSW.a={fin:function(){if(PSW.a===a)PSW.a=null;clearTimeout(a.tm);pswClear()}};a.tm=setTimeout(a.fin,ms+20)}
function pswStop(){var a=PSW.a;if(a)a.fin()}   /* a new touch / key / wheel finishes the running settle at once (interruptible) */
function pvturn(dir,from){pswStop();var v=PSW.v;PSW.v=0;var L=PV.list,i=L.indexOf(PV.n),s=$("pvs"),u=$("pvu"),p=$("pv");if(!s||!u)return;
 if(pvend(dir)){pswCancel(from||0,dir);return}
 var t=L[i+dir],W=pswW(),dx=from||0,red=pswRed();pswPrep(dir);p.classList.add("mv");
 if(!from){pswTr(0);pswSet(0,dir);void DQLayout.turnReflow($("pvc"))}
 var E=pswSpan(),rem=Math.max(0,E-Math.abs(dx));
 var ms=red?160:Math.round(Math.max(170,Math.min(330,v&&Math.abs(v)>.2?rem/Math.abs(v)*1.6:120+200*rem/W)));
 pswTr(ms);pswSet(dir<0?E:-E,dir);
 var a=PSW.a={t:t,fin:function(){if(PSW.a!==a)return;PSW.a=null;clearTimeout(a.tm);if(!$("pv"))return;
  var old=u.firstElementChild;PV.n=t;pvdraw();pswClear();
  var nl=document.querySelector("#pvs .lvp");if(old&&nl&&!(nl.complete&&nl.naturalWidth)){u.appendChild(old);var off=function(){if(old.parentNode)old.remove()};nl.addEventListener("load",off);setTimeout(off,1500)}}};   /* until the new sharp copy paints, the revealed one stays underneath: no blank frame */
 a.tm=setTimeout(a.fin,ms+20)}
function pswRelease(k,dx,e){var h=k.hs||[],now=e.timeStamp,v=0,o=null;
 for(var z=h.length-1;z>=0;z--){o=h[z];if(now-h[z][0]>120)break}   /* velocity over the last ~120 ms of the drag */
 if(o&&now>o[0])v=(dx-o[1])/(now-o[0]);if(h.length&&now-h[h.length-1][0]>80)v=0;   /* finger held still before lifting: no momentum */
 var W=pswW(),proj=dx+v*120,go=dx!==0&&!pvend(k.dir)&&(Math.abs(proj)>Math.min(W*.5,320)||(Math.abs(v)>.3&&v*dx>0&&Math.abs(dx)>12));
 if(go){PSW.v=v;pvturn(k.dir,dx)}else pswCancel(dx,k.dir)}

(function(){var g=null;
 document.addEventListener("pointerdown",function(e){var cvs=e.target.closest("#pvc"),hd=e.target.closest("#pvih");if(!cvs&&!hd)return;
  pswStop();g={x:e.clientX,y:e.clientY,m:null,hd:!!hd,moved:false,th:$("pv").classList.contains("th"),hs:[]};$("pvs").style.transition="none";$("pvu").style.transition="none";$("pvi").style.transition="none"});
 function pvPtrMove(e){if(!g||!$("pv"))return;var dx=e.clientX-g.x,dy=e.clientY-g.y,H=innerHeight,W=pswW(),info=$("pv").classList.contains("info");
  if(Math.abs(dx)>10||Math.abs(dy)>10)g.moved=true;if(g.th)return;                  /* 视频全屏时不翻页、不拉信息卡 */
  if(!g.m){if(Math.max(Math.abs(dx),Math.abs(dy))<18)return;                       /* 移动超过 18 点才定方向 */
   g.m=g.hd?"card":Math.abs(dx)>=Math.abs(dy)*.75?"h":Math.abs(dy)>Math.abs(dx)*1.8?(dy<0?"up":"down"):"x";
   if(g.m==="h"&&info)g.m="x";
   if(g.m==="h"){g.dir=dx<0?1:-1;pswPrep(g.dir);$("pv").classList.add("mv")}}
  if(g.m==="h"){if(dx&&(dx<0?1:-1)!==g.dir){g.dir=dx<0?1:-1;pswPrep(g.dir)}g.hs.push([e.timeStamp,dx]);if(g.hs.length>8)g.hs.shift();pswSet(Math.max(-W,Math.min(W,dx)),g.dir)}                 /* 到头：只能拉动一点，松手弹回 */
  else if(g.m==="up"&&!info){pviDrag("translateY(calc(100% - "+Math.min(-dy*.75,180)+"px))")}
  else if(g.m==="down"&&!info){$("pvs").style.transform="translateY("+Math.min(dy*.8,260)+"px) scale("+(1-Math.min(dy/H*.3,.15))+")"}}
 document.addEventListener("pointermove",pvPtrMove);
 function pvPtrUp(e){if(!g||!$("pv")){g=null;return}var dx=e.clientX-g.x,dy=e.clientY-g.y,H=innerHeight,W=pswW(),info=$("pv").classList.contains("info"),sh=$("pvs"),k=g;g=null;
  $("pvi").style.transition="";$("pv").classList.remove("mv");
  if(k.th&&k.moved)return;
  if(!k.moved){if(k.hd)return;if(info){pvinfo(false);return}
   var im=sh.firstChild,r=im&&im.getBoundingClientRect(),inside=r&&e.clientY>=r.top&&e.clientY<=r.bottom&&e.clientX>=r.left&&e.clientX<=r.right;   /* 点图片左边 30%：上一张；右边 30%：下一张；中间：收起或显示控件 */
   if(PV_TAPNAV&&inside&&!k.th){var f=(e.clientX-r.left)/r.width,pi=PV.list.indexOf(PV.n);if(f<.3){if(pi>0)pvturn(-1);return}if(f>.7){if(pi<PV.list.length-1)pvturn(1);return}}   /* 第一张不再往前、最后一张不再往后，不循环。视频的控件不在这块画面里，所以点控件不会翻页 */
   if(sh.querySelector(".imph[role=status]"))return;   /* 读图失败时保留返回键 */
   var now=Date.now();clearTimeout(PV.tt);
   if(inside&&PV.tap&&now-PV.tap<300){PV.tap=0;pvdbl();return}                     /* 双击画面：收藏或取消收藏（照片、视频一样） */
   PV.tap=inside?now:0;PV.tt=setTimeout(function(){PV.tap=0;var p=$("pv");if(!p)return;p.classList.toggle("q");if(!p.classList.contains("q"))pvvarm()},inside?300:0);return}      /* 点一下：信息卡开着就关；否则收起或显示控件 */
  if(k.m==="h"){pswRelease(k,dx,e);return}
  if(k.m==="card"||info){if(dy>60)pvinfo(false);else pviDrag("");return}
  if(k.m==="up"){pvinfo(-dy>=Math.max(72,Math.min(120,H*.14)));return}
  if(k.m==="down"){if(dy>=Math.max(80,Math.min(140,H*.2))&&dy>Math.abs(dx)*1.8){shut();return}
   sh.style.transition="transform 180ms ease-out";sh.style.transform="none";return}
  sh.style.transition="transform 180ms ease-out";sh.style.transform="none";pviDrag("")}
 document.addEventListener("pointerup",pvPtrUp);
 document.addEventListener("keydown",function(e){var p=$("pv");if(p){
   if(e.key==="ArrowRight")pvturn(1);else if(e.key==="ArrowLeft")pvturn(-1);else if(e.key==="ArrowUp")pvinfo(true);else if(e.key==="ArrowDown")pvinfo(false);
   else if(e.key===" "&&PVV.el){e.preventDefault();pvvact("pp")}
   return}   /* Esc：全屏播放、信息板、收起的控件先退一格（见下 window 捕获监听），都没有才由呈现栈关看图层 */
  if(R.classList.contains("watching")&&!$("ov").firstElementChild){if(e.key===" "){e.preventDefault();wact("pp")}else if(e.key==="Escape"){var w=$("watch");if(w.classList.contains("th"))w.classList.remove("th");else if(w.classList.contains("q"))w.classList.remove("q");else wact("back")}
   else if(e.key==="ArrowRight")skip(false,true);else if(e.key==="ArrowLeft")skip(true,true)}})})();
/*@@seg:immich*/
/* ================= b61 (FI4, 2026-11-17): photo viewer on Immich =================
   Only for the live-item viewer (PV.lv) while Photos uses Immich; the Emby viewer and the demo prototype viewer are untouched.
   - Actions follow PhotoDetail.can (13 section 6.2): favourite only on your own photos (button and double tap), add to album, download,
     move to trash only when the source has a trash and can.delete; a photo used in a post is refused with "used in a post" before asking.
     Until the detail arrives, GridItem.mine decides (a partner's photo never flashes a heart).
   - Info sheet: one "Owner" row first, only for a photo that is not yours (Immich app: asset_owner_details); place names; file type and size; description.
   - Full size: after the preview, the "original" step loads `full` when the browser can't show the original (HEIC / RAW), otherwise `original`.
   - Live Photo: press and hold the picture (touch or mouse) plays the motion part muted while held; the LIVE button plays it once.
   - Stacks: phase 2 (docs/12 4.8), not shown. */
IC.pxlive={{I:circle-dot}};IC.pxinfo={{I:info}};
var PXL={t:0,v:null,hold:false,x:0,y:0};
function phxPvOn(){return!!(PV.lv&&$("pv")&&phxImm())}
function pxPvCan(it,k){var d=LPD[it.id];if(d&&d.can&&k in d.can)return!!d.can[k];return pxCan(it,k)}
function phxCanFav(it){return!photoReadOnly()&&(!phxImm()||!it||pxPvCan(it,"fav"))}
function pxIsLive(it){var d=LPD[it.id];return d?!!d.live:!!it.live}
/* called by lvdraw() for every shown item (rep in b61-viewer-ext-patch.py) */
function phxPv(it){var p=$("pv");if(!p)return;var on=phxPvOn();p.classList.toggle("pxv",on);if(!on)return;pxLiveOff();
 var bar=p.querySelector(".pbar"),mk=function(k,ic,lab,x){var b=bar.querySelector('[data-pxpv="'+k+'"]');if(!b){b=document.createElement("button");b.dataset.pxpv=k;if(x)for(var a in x)b.dataset[a]=x[a];b.setAttribute("aria-label",lab);b.innerHTML=ic;bar.appendChild(b)}return b};
 mk("album",IC.pxbook,t("pxb.album"));mk("dl",IC.pxdl,t("common.download"));mk("del",IC.trash,t("common.delete"));mk("info",IC.pxinfo,t("photos.info"),{pvinfo:"1"});
 var tp=p.querySelector(".ptop"),lb=$("pxlv");if(!lb){lb=document.createElement("button");lb.id="pxlv";lb.className="glass round press pxlv";lb.setAttribute("data-placement","trailing");lb.setAttribute("aria-pressed","false");lb.setAttribute("aria-label",t("b100.live"));lb.innerHTML=IC.pxlive;tp.insertBefore(lb,$("pvn"));glassUp()}
 if(it._c)PV.shown=it.id;pxPvSync(it);lpdet(it.id).then(function(){if(PV.lv&&PV.lv.items[PV.n]===it)pxPvSync(it)},noop)}
function pxPvSync(it){var p=$("pv");if(!p)return;var f=phxFeat(),show=function(el,v){if(el)el.style.display=v?"":"none"},q=function(k){return p.querySelector('[data-pxpv="'+k+'"]')},ro=mrog();
 show($("pvfav"),!ro&&pxPvCan(it,"fav"));show(q("album"),!ro&&f.albums&&f.albumsWrite&&pxPvCan(it,"album"));show(q("dl"),!ro);show(q("del"),!ro&&f.trash&&pxPvCan(it,"delete"));
 var lv=$("pxlv");if(lv)lv.hidden=!pxIsLive(it);p.classList.toggle("pxlive",pxIsLive(it))}
/* info sheet rows (rep inside lvinfo: F = phxInfo(F, d)) */
function phxInfo(F,d){if(!phxImm()||!d)return F;var pl=t("photos.f.place"),bn=t("photos.f.bytes"),al=t("photos.f.album"),o=[];
 if(d.owner&&d.owner.name){var nm=String(d.owner.name),ini=Array.from(nm.trim())[0]||"?";o.push([t("pxv.owner"),'<span class="pxown">'+(d.owner.avatar?'<img alt="" src="'+mdesc(d.owner.avatar)+'">':'<i aria-hidden="true">'+imesc(ini.toUpperCase())+"</i>")+imesc(nm)+"</span>"])}
 F=o.concat(F);var nm2=t("photos.f.name"),at=0;F.forEach(function(x,j){if(x[0]===nm2)at=j+1});
 if(d.size||d.mime){var ty=d.mime?String(d.mime).split("/")[1].replace(/^x-/,"").replace("quicktime","mov").toUpperCase():"";F.splice(at,0,[bn,imesc([ty,d.size?fsize(d.size):""].filter(Boolean).join(" · "))])}
 var P=d.place;if(P&&(P.city||P.state||P.country)){var nmP=imesc([P.city,P.state,P.country].filter(Boolean).filter(function(x,j,A){return A.indexOf(x)===j}).join(", ")),hit=false;F.forEach(function(x){if(x[0]===pl){x[1]=nmP+"<br>"+x[1];hit=true}});if(!hit)F.push([pl,nmP])}
 var A=Array.isArray(d.albums)?d.albums:(d.album?[d.album]:[]),N=A.map(function(x){return typeof x==="string"?x:x&&x.name}).filter(function(x){return typeof x==="string"&&x.trim()}).filter(function(x,j,L){return L.indexOf(x)===j});
 if(N.length)F.push([al,N.map(function(x){return imesc(x)}).join("<br>")]);
 if(d.description)F.push([t("pxv.desc"),imesc(d.description)]);
 return F}
/* the "original" step (rep in lporig): full when the original can't be shown by the browser */
function phxOrig(it){if(!phxImm()||!it)return null;var d=LPD[it.id];return d?d.full||d.original||null:null}
function phxDImg(it,n,a){return'<i class="lvi '+it._c+'" style="--a:'+a+'" data-lvi="'+n+'"'+(it.kind==="video"?' data-v="1"':"")+">"+(S.set.bigbadge?lpbadge(it,1):"")+"</i>"}   /* demo items: a colour tile, no image files */
function phxOrigDemo(it){var d=LPD[it.id],p=document.querySelector("#pvs .lvi");if(!p||!d)return;p.dataset.orig=d.full?"full":"original";p.dataset.osrc=d.full||d.original||""}   /* demo: no image files; record which one would be loaded */
/* ---- Live Photo ---- */
function pxLiveSrc(it){var d=LPD[it.id];if(it._c)return asset("sample.mp4");return d&&d.live&&d.live.video||null}
function pxLiveOn(once){if(!phxPvOn())return;var it=PV.lv.items[PV.n],host=document.querySelector("#pvs .lvi");if(!it||!host||!pxIsLive(it))return;var u=pxLiveSrc(it);if(!u)return;pxLiveOff();
 var v=document.createElement("video");v.className="pxlvv";v.muted=true;v.setAttribute("muted","");v.setAttribute("playsinline","");v.preload="auto";if(it._c)v.style.filter="hue-rotate("+(PV.n*47)+"deg)";v.src=u;host.appendChild(v);PXL.v=v;PXL.once=!!once;$("pv").classList.add("pxlvp");
 v.addEventListener("ended",function(){if(PXL.v===v)pxLiveOff()});var pr=v.play();pr&&pr.catch(function(){if(PXL.v===v)pxLiveOff()});var b=$("pxlv");if(b)b.setAttribute("aria-pressed","true")}
function pxLiveOff(){var v=PXL.v;PXL.v=null;if(v){try{v.pause()}catch(_){}v.remove()}var p=$("pv");if(p)p.classList.remove("pxlvp");var b=$("pxlv");if(b)b.setAttribute("aria-pressed","false")}
addEventListener("pointerdown",function(e){if(!phxPvOn()||B88.ocr||e.button>0||!e.target.closest||!e.target.closest("#pvc"))return;var it=PV.lv.items[PV.n];if(!it||!pxIsLive(it)||$("pv").classList.contains("info"))return;
 PXL.x=e.clientX;PXL.y=e.clientY;PXL.hold=false;clearTimeout(PXL.t);
 PXL.t=setTimeout(function(){PXL.t=0;PXL.hold=true;pxLiveOn(false);
  /* the viewer's own pointerup would read the release as a tap (page turn / hide controls): mark its gesture as "moved" so the release does nothing */
  document.dispatchEvent(new PointerEvent("pointermove",{clientX:PXL.x+11,clientY:PXL.y,bubbles:true,pointerId:e.pointerId,pointerType:e.pointerType}))},300)},true);
addEventListener("pointermove",function(e){if(!e.isTrusted||!PXL.t)return;if(Math.abs(e.clientX-PXL.x)+Math.abs(e.clientY-PXL.y)>10){clearTimeout(PXL.t);PXL.t=0}},true);
["pointerup","pointercancel"].forEach(function(ev){addEventListener(ev,function(){clearTimeout(PXL.t);PXL.t=0;if(PXL.hold){PXL.hold=false;pxLiveOff()}},true)});
document.addEventListener("contextmenu",function(e){if(phxPvOn()&&e.target.closest&&!e.target.closest(".b88ocr")&&e.target.closest("#pvc"))e.preventDefault()});
/* ---- viewer actions ---- */
function pxPvCur(){return phxPvOn()?PV.lv.items[PV.n]||null:null}
function pxPvGone(id){var A=PV.lv;if(!A)return;var L=A.items,i=-1;L.forEach(function(x,j){if(x.id===id)i=j});if(i<0)return;L.splice(i,1);if(!L.length){shut();pxaMount();return}PV.list=lvidx(L.length);PV.n=Math.min(i,L.length-1);PV.tlo=null;pvdraw();pxaMount()}
function pxPvDel(it){var d=LPD[it.id];if(d&&d.protected&&d.protected.byPost){pxNote(t("pxb.usedT1"),t("pxb.usedX1"));return}
 ask2(t("pxv.delT"),t("pxb.delX"),t("common.delete"),function(){pxTrash([it.id],function(tr){if(tr.indexOf(it.id)>=0)pxPvGone(it.id)})})}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("button");if(!b||!phxPvOn())return;var it=pxPvCur();if(!it)return;
 if(b.id==="pxlv"){e.stopPropagation();b100play();return}
 var k=b.dataset.pxpv;if(!k||k==="info")return;e.stopPropagation();
 if(k==="album"){pxPick([it]);return}
 if(k==="dl"){pxDl([it]);return}
 if(k==="del")pxPvDel(it)},true);
/* Deliberate demo bridge, never active in live mode or a real shell. */
(function(){var q=new URLSearchParams(location.search),scene=q.get("backup"),n=window.NWEB_NATIVE;if(API.live||!scene||!n||!n.demo||window.NWEB_NATIVE_CALL)return;
 var s={supported:true,enabled:true,paused:false,permission:"full",account:{id:"demo",name:"Demo"},phase:"uploading",blockedBy:null,counts:{total:12840,done:12790,skipped:30,queued:12,uploading:2,failed:6},current:[{localId:"photo-1",name:"IMG_0001.HEIC",sent:1048576,size:3145728}],bytesPerSec:2400000,background:{refreshSetting:"on",lastRunAt:"2026-11-16T15:30:00Z",lastRunKind:"process",lastRunUploaded:3},settings:{include:["all"],exclude:[],wifiOnly:true,photosCellular:false,videosCellular:false,chargingOnly:false},extension:{enabled:false},lastError:null};
 if(scene!=="failed"){s.counts.done+=s.counts.failed;s.counts.failed=0;}
 if(scene==="undetermined"||scene==="denied"){s.permission=scene;s.phase="blocked";s.blockedBy="permission";s.current=[]}
 if(scene==="limited")s.permission="limited";
 if(scene==="network"){s.phase="waiting-network";s.current=[]}
 if(scene==="power"){s.phase="waiting-power";s.current=[]}
 if(scene==="account"||scene==="login"||scene==="unbound"){s.phase="blocked";s.blockedBy=scene==="account"?"account_changed":scene==="login"?"not_logged_in":"not_bound";s.current=[]}
 if(scene==="off")s.enabled=false;if(scene==="paused")s.paused=true;
 if(scene==="done"){s.phase="idle";s.counts={total:12840,done:12810,skipped:30,queued:0,uploading:0,failed:0};s.current=[]}
 if(scene==="refresh-off")s.background.refreshSetting="off";
 n.caps=n.caps||{};n.caps.backup={version:1,driver:["foreground","bgtask"],extension:scene!=="no-extension"};
 var albums=[{id:"all",title:"All Photos",kind:"smart",count:12840},{id:"family",title:t("backup.demoFamily"),kind:"user",count:234},{id:"travel",title:t("backup.demoTravel"),kind:"user",count:1856}];
 window.BK_DEMO={calls:[],status:s,emit:function(){dispatchEvent(new CustomEvent("nwebnative",{detail:{type:"backup.status",payload:JSON.parse(JSON.stringify(s))}}))}};
 window.NWEB_NATIVE_CALL=function(type,p){p=p||{};BK_DEMO.calls.push([type,JSON.parse(JSON.stringify(p))]);var r=s;
 if(type==="backup.albums")r={albums:albums.map(function(a){return Object.assign({},a,{selection:s.settings.include.indexOf(a.id)>=0?"include":"none"})})};
 if(type==="backup.configure"){if(p.enabled!=null)s.enabled=p.enabled;if(p.chargingOnly!=null)s.settings.chargingOnly=p.chargingOnly;if(p.network)Object.assign(s.settings,p.network);if(p.albums){s.settings.include=p.albums.include;s.settings.exclude=p.albums.exclude}}
 if(type==="backup.pause")s.paused=true;if(type==="backup.resume")s.paused=false;
 if(type==="backup.permission.request"){s.permission="full";s.blockedBy=null;r={permission:"full"}}
 if(type==="backup.start"||type==="backup.retry"){s.phase="uploading";r={queued:12}}
 if(type==="backup.reset"){s.blockedBy=null;s.phase="scanning";s.counts={total:s.counts.total,done:0,skipped:0,queued:0,uploading:0,failed:0};s.current=[]}
 if(type==="backup.extension.enable"||type==="backup.extension.disable"){s.extension.enabled=type==="backup.extension.enable";r={ok:true,extension:s.extension}}
 if(type==="backup.items"){var failed=scene==="failed"?Array.from({length:6},function(_,i){return{localId:"failed-"+i,name:"IMG_000"+i+".HEIC",state:"failed",error:i%2?"unsupported_format":"quota_exceeded"}}):[];r={items:failed.slice(p.offset,p.offset+p.limit),total:failed.length}};
 if(type==="backup.lookup")r={local:(p.assetIds||[]).slice(0,1)};
 return Promise.resolve(JSON.parse(JSON.stringify(r)))};
})();
/* 360° viewer: Immich's current web behavior treats EQUIRECTANGULAR as a
   photosphere. CUBEMAP/CUBESTRIP/CYLINDER (and the OpenAPI aliases
   CUBEFACE/CYLINDRICAL) stay flat with a clear limitation notice. */
function pvxProjectionKind(it,d){
 if(it&&PVX.failed&&PVX.failed[it.id])return"";
 var p=String(d&&d.projectionType||it&&it.projectionType||"").toUpperCase().replace(/[- ]/g,"_");
 if(!API.live&&PXQ&&PXQ.get("photos360")==="1"&&it&&it.kind==="photo")return"equirect";
 if(p==="EQUIRECTANGULAR")return"equirect";
 if(p&&(/CUBEMAP|CUBEFACE|CUBESTRIP|CYLINDER|CYLINDRICAL|STEREO/.test(p)))return"unsupported";
 return"";
}
function pvxDemoPano(it){
 if(API.live||!PXQ||PXQ.get("photos360")!=="1"||!it||it.kind!=="photo")return null;
 var hue=(parseInt(String(it.id).replace(/[^0-9a-f]/gi,"").slice(-4)||"1",16)%360);
 var svg='<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="800"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="hsl('+hue+',70%,45%)"/><stop offset=".52" stop-color="#7aa5c8"/><stop offset="1" stop-color="#1b3a53"/></linearGradient></defs><rect width="1600" height="800" fill="url(#g)"/><path d="M0 560 Q180 410 360 560 T720 560 T1080 560 T1440 560 T1800 560 V800 H0Z" fill="#17354c" opacity=".82"/><path d="M0 580 Q200 470 400 580 T800 580 T1200 580 T1600 580" fill="none" stroke="#d6eef7" stroke-width="8" opacity=".55"/></svg>';
 return"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(svg)
}
function pvxPanUnmount(){
 var z=PVX.pan;if(!z)return;z.running=false;if(z.raf)cancelAnimationFrame(z.raf);
 var vv=z.video||(z.host&&z.host.querySelector&&z.host.querySelector("#pvv"));if(vv){vv.style.opacity="";vv.style.pointerEvents=""}
 if(z.canvas&&z.canvas.isConnected)z.canvas.remove();if(z.stage&&z.stage.isConnected)z.stage.remove();
 if(z.host&&z.host.isConnected){var rb=z.host.querySelector(".pvx360-resetw");if(rb)rb.remove();z.host.classList.remove("pvx360-host");[].forEach.call(z.host.querySelectorAll("img"),function(im){im.style.visibility=""})}
 PVX.pan=null
}
function pvxPanReset(){var z=PVX.pan;if(!z)return;z.yaw=0;z.pitch=0;z.zoom=1;pvxPanFrame(z)}
function pvxPanBind(z){
 var c=z.canvas,g=null;
 c.addEventListener("pointerdown",function(e){e.preventDefault();e.stopPropagation();g={x:e.clientX,y:e.clientY,yaw:z.yaw,pitch:z.pitch};try{c.setPointerCapture(e.pointerId)}catch(_){}});
 c.addEventListener("pointermove",function(e){if(!g)return;e.preventDefault();e.stopPropagation();z.yaw=g.yaw-(e.clientX-g.x)*.25/z.zoom;z.pitch=Math.max(-75,Math.min(75,g.pitch+(e.clientY-g.y)*.2/z.zoom));pvxPanFrame(z)});
 ["pointerup","pointercancel","lostpointercapture"].forEach(function(k){c.addEventListener(k,function(e){if(g)e.stopPropagation();g=null})});
 c.addEventListener("wheel",function(e){e.preventDefault();e.stopPropagation();z.zoom=Math.max(.65,Math.min(4,z.zoom*(e.deltaY<0?1.12:.89)));pvxPanFrame(z)},{passive:false});
 c.addEventListener("dblclick",function(e){e.preventDefault();e.stopPropagation();pvxPanReset()})
}
function pvxPanCanvas(host){
 var c=document.createElement("canvas");c.className="pvx360-canvas";host.appendChild(c);
 var w=document.createElement("div");w.className="pvx360-resetw";w.setAttribute("data-c","Overlay");w.setAttribute("data-align","fill");w.setAttribute("data-inset","safe");   /* 复位钮＝Overlay 的 tr 槽（让开外壳由底座给） */
 var s=document.createElement("span");s.setAttribute("data-slot","tr");var b=document.createElement("button");b.type="button";b.className="glass round press pvx360-reset";b.dataset.pvx="pan-reset";b.setAttribute("aria-label",pvxT("panReset"));b.textContent="360°";s.appendChild(b);w.appendChild(s);host.appendChild(w);return c
}
function pvxPanGLInit(z){
 if(!z||!z.canvas)return false;
 var gl=z.canvas.getContext("webgl",{alpha:false,antialias:true,preserveDrawingBuffer:false})||z.canvas.getContext("experimental-webgl",{alpha:false,antialias:true});
 if(!gl)return false;
 var vs="attribute vec2 p;varying vec2 uv;void main(){uv=p*.5+.5;gl_Position=vec4(p,0.0,1.0);}";
 var fs="precision mediump float;varying vec2 uv;uniform sampler2D tex;uniform vec2 res;uniform float yaw;uniform float pitch;uniform float fov;const float PI=3.14159265359;void main(){float aspect=res.x/res.y;float t=tan(fov*.5);vec3 ray=normalize(vec3((uv.x-.5)*2.0*aspect*t,(.5-uv.y)*2.0*t,-1.0));float cp=cos(pitch),sp=sin(pitch);ray=vec3(ray.x,ray.y*cp-ray.z*sp,ray.y*sp+ray.z*cp);float cy=cos(yaw),sy=sin(yaw);ray=vec3(ray.x*cy+ray.z*sy,ray.y,-ray.x*sy+ray.z*cy);float lon=atan(ray.x,-ray.z);float lat=asin(clamp(ray.y,-1.0,1.0));vec2 st=vec2(fract(.5+lon/(2.0*PI)),.5-lat/PI);gl_FragColor=texture2D(tex,st);}";
 function sh(type,src){var h=gl.createShader(type);gl.shaderSource(h,src);gl.compileShader(h);return gl.getShaderParameter(h,gl.COMPILE_STATUS)?h:null}
 var a=sh(gl.VERTEX_SHADER,vs),b=sh(gl.FRAGMENT_SHADER,fs);if(!a||!b)return false;var pr=gl.createProgram();gl.attachShader(pr,a);gl.attachShader(pr,b);gl.linkProgram(pr);if(!gl.getProgramParameter(pr,gl.LINK_STATUS))return false;
 var buf=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buf);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
 var tex=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,tex);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
 z.gl={ctx:gl,program:pr,buf:buf,tex:tex,pos:gl.getAttribLocation(pr,"p"),res:gl.getUniformLocation(pr,"res"),yaw:gl.getUniformLocation(pr,"yaw"),pitch:gl.getUniformLocation(pr,"pitch"),fov:gl.getUniformLocation(pr,"fov"),uploaded:null};return true
}
function pvxPanGLFrame(z){
 var g=z&&z.gl;if(!g)return false;var gl=g.ctx,c=z.canvas,r=c.getBoundingClientRect(),dpr=Math.max(1,Math.min(2,window.devicePixelRatio||1)),w=Math.max(1,Math.floor(r.width*dpr)),h=Math.max(1,Math.floor(r.height*dpr));if(c.width!==w||c.height!==h)c.width=w,c.height=h;
 gl.viewport(0,0,w,h);gl.clearColor(.02,.02,.02,1);gl.clear(gl.COLOR_BUFFER_BIT);var src=z.video&&z.video.readyState>=2?z.video:z.img,iw=src&&(src.videoWidth||src.naturalWidth),ih=src&&(src.videoHeight||src.naturalHeight);if(!iw||!ih)return true;
 gl.useProgram(g.program);gl.bindBuffer(gl.ARRAY_BUFFER,g.buf);gl.enableVertexAttribArray(g.pos);gl.vertexAttribPointer(g.pos,2,gl.FLOAT,false,0,0);gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,g.tex);if(g.uploaded!==src||z.video){try{gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,src);g.uploaded=src}catch(_){return false}}
 gl.uniform2f(g.res,r.width,r.height);gl.uniform1f(g.yaw,(z.yaw||0)*Math.PI/180);gl.uniform1f(g.pitch,(z.pitch||0)*Math.PI/180);gl.uniform1f(g.fov,Math.max(.42,Math.min(2.42,1.5708/Math.max(.65,z.zoom||1))));gl.drawArrays(gl.TRIANGLE_STRIP,0,4);return true
}
function pvxPanFail(z){
 if(!z||!PVX.pan||PVX.pan!==z)return;PVX.failed[z.id]=true;pvxPanUnmount();if(PV.lv&&PV.lv.items[PV.n]&&PV.lv.items[PV.n].id===z.id)pvdraw()
}
function pvxPanFrame(z){
 if(z&&z.gl){if(pvxPanGLFrame(z))return}
 if(!z||!z.canvas||!z.canvas.isConnected)return;
 var c=z.canvas,r=c.getBoundingClientRect(),dpr=Math.max(1,Math.min(2,window.devicePixelRatio||1)),w=Math.max(1,Math.floor(r.width*dpr)),h=Math.max(1,Math.floor(r.height*dpr));if(c.width!==w||c.height!==h)c.width=w,c.height=h;
 var ctx=c.getContext("2d");ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,r.width,r.height);
 var src=z.video&&z.video.readyState>=2?z.video:z.img,iw=src&&(src.videoWidth||src.naturalWidth),ih=src&&(src.videoHeight||src.naturalHeight);
 if(!iw||!ih){var grd=ctx.createLinearGradient(0,0,0,r.height);grd.addColorStop(0,"#20354d");grd.addColorStop(1,"#050505");ctx.fillStyle=grd;ctx.fillRect(0,0,r.width,r.height);return}
 var cropW=Math.min(iw,Math.max(1,iw/(2.6*z.zoom))),cropH=Math.min(ih,Math.max(1,cropW*r.height/Math.max(1,r.width)));
 var cx=((z.yaw%360+360)%360)/360*iw,sx=cx-cropW/2,sy=(.5-z.pitch/180)*ih-cropH/2;sy=Math.max(0,Math.min(ih-cropH,sy));
 function part(x,sw,dx){ctx.drawImage(src,x,sy,sw,cropH,dx,0,sw*r.width/cropW,r.height)}
 if(sx<0){part(iw+sx,-sx,0);part(0,cropW+sx,(-sx)*r.width/cropW)}else if(sx+cropW>iw){part(sx,iw-sx,0);part(0,cropW-(iw-sx),(iw-sx)*r.width/cropW)}else part(sx,cropW,0)
}
function pvxPanVideoLoop(z){
 if(!z||!z.videoLoop||z.running)return;z.running=true;var loop=function(){if(PVX.pan!==z||!z.running)return;var v=document.getElementById("pvv");if(v){z.video=v;v.style.opacity="0";v.style.pointerEvents="none";if(!z.videoBound){z.videoBound=true;v.addEventListener("error",function(){pvxPanFail(z)})}}pvxPanFrame(z);z.raf=requestAnimationFrame(loop)};z.raf=requestAnimationFrame(loop)
}
function pvxPanMount(it,d){
 var p=$("pvs");if(!p)return;if(PVX.pan&&PVX.pan.id===it.id){if(PVX.pan.kind==="video")pvxPanVideoLoop(PVX.pan);else pvxPanFrame(PVX.pan);return}
 pvxPanUnmount();var z={id:it.id,kind:it.kind,yaw:0,pitch:0,zoom:1,img:null,video:null,videoLoop:false,host:null,stage:null,canvas:null,raf:0};PVX.pan=z;
 if(it.kind==="video"){var host=p.querySelector(".lvi");if(!host){pvxPanUnmount();return}z.host=host;host.classList.add("pvx360-host");[].forEach.call(host.querySelectorAll("img"),function(im){im.style.visibility="hidden"});z.canvas=pvxPanCanvas(host);if(!pvxPanGLInit(z)){pvxPanFail(z);return}pvxPanBind(z);z.videoLoop=true;pvxPanVideoLoop(z);return}
 var stage=document.createElement("div");stage.className="pvx360-stage";z.stage=stage;z.canvas=pvxPanCanvas(stage);p.innerHTML="";p.appendChild(stage);if(!pvxPanGLInit(z)){pvxPanFail(z);return}pvxPanBind(z);
 var im=new Image();im.decoding="async";im.onload=function(){if(PVX.pan===z){z.img=im;pvxPanFrame(z)}};im.onerror=function(){pvxPanFail(z)};z.img=im;var u=d&&d.original||d&&d.full||d&&d.preview||it.preview||it.thumb||pvxDemoPano(it);if(u)im.src=u;else pvxPanFail(z)
}
function pvxViewerItem(it){
 if(!it||typeof phxPvOn!=="function"||!phxPvOn()){pvxPanUnmount();return}
 var token=++PVX.view,d=LPD[it.id],kind=pvxProjectionKind(it,d);
 if(kind==="unsupported"){pvxPanUnmount();if(PVX.unsupported!==it.id){PVX.unsupported=it.id;toast(pvxT("projectionUnsupported"))}return}
 if(kind==="equirect"){if(d||(!API.live&&PXQ&&PXQ.get("photos360")==="1"))pvxPanMount(it,d||{});else pvxPanUnmount();return}
 pvxPanUnmount();if(d)return;
 lpdet(it.id).then(function(x){if(token!==PVX.view||!PV.lv||PV.lv.items[PV.n]!==it)return;it._pvxDetail=x;var k=pvxProjectionKind(it,x);if(k==="equirect")pvxPanMount(it,x);else if(k==="unsupported"){PVX.unsupported=it.id;toast(pvxT("projectionUnsupported"))}},noop)
}
 (function(){var s=document.createElement("style");s.id="pvx-pan-style";s.textContent="#pv .pvx360-stage,#pv .lvi.pvx360-host{position:relative;overflow:hidden;background:#050505;isolation:isolate}#pv .pvx360-stage{width:100%;height:100%;display:block}#pv .pvx360-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab;background:#050505}#pv .pvx360-canvas:active{cursor:grabbing}#pv .pvx360-host>img{visibility:hidden}#pv .pvx360-resetw{z-index:4}#pv .pvx360-reset{pointer-events:auto;min-width:44px;min-height:44px;border:0;border-radius:99px;background:#0009;color:#fff;display:grid;place-items:center;font:inherit;cursor:pointer}";if(!document.getElementById("pvx-pan-style"))document.head.appendChild(s)})();
/*@@seg:ocr*/
/* b88: opt-in OCR and bounded, reusable Live Photo preloads. */
var B88 = {ocr: false, seq: 0, view: null, item: null, reader: null,
  cache: [], set: null, index: -1, hold: 0, smartShelf: false};
function b88reduce() { return matchMedia('(prefers-reduced-motion: reduce)').matches }
function b88clear() {
  B88.seq++;
  B88.ocr = false;
  var layer = document.querySelector('.b88ocr'), button = $('b88ocr');
  if (layer) layer.remove();
  if (B88.resize) { B88.resize.disconnect(); B88.resize = null }
  if (button) button.setAttribute('aria-pressed', 'false');
  if ($('pv')) $('pv').classList.remove('b88select');
}
function b88button(it) {
  var p = $('pv');
  if (!p) return;
  var b = $('b88ocr'), on = phxPvOn() && it.kind === 'photo' && !!phxFeat().ocr;
  if (!b && on) {
    b = document.createElement('button');
    b.id = 'b88ocr';
    b.className = 'glass round press';
    b.innerHTML = {{I:scan-text}};
    b.setAttribute('aria-label', t('b88.ocr'));
    b.setAttribute('aria-pressed', 'false');
    /* b100: sits right after the Live button, so the two photo tools are one pair in the top bar */
    var tp = p.querySelector('.ptop'), lv = $('pxlv');
    if (lv && lv.parentNode === tp) tp.insertBefore(b, lv.nextSibling);
    else tp.appendChild(b);
    glassUp();
  }
  if (b) b.hidden = !on;
}
function b88text(items) {
  var host = document.querySelector('#pvs .lvi');
  if (!host) return;
  var layer = document.createElement('div');
  layer.className = 'b88ocr';
  layer.setAttribute('aria-label', t('b88.ocr'));
  var layouts = [];
  host.appendChild(layer);
  /* The lvi box has the photo's aspect ratio, including while zooming. */
  items.slice(0, 2000).forEach(function(x) {
    var coords = [x.x1, x.y1, x.x2, x.y2, x.x3, x.y3, x.x4, x.y4];
    if (typeof x.text !== 'string' || coords.some(function(v) {
      return !Number.isFinite(v);
    })) return;
    var dx = x.x2 - x.x1, dy = x.y2 - x.y1;
    var s = document.createElement('span');
    s.textContent = x.text;
    /* Map the quadrilateral's horizontal/vertical axes to the photo box. */
    s.style.left = '0';
    s.style.top = '0';
    s.style.width = '100%';
    s.style.height = '100%';
    s.style.transformOrigin = '0 0';
    layer.appendChild(s);
    layouts.push(function() {
      var width = host.clientWidth, height = host.clientHeight;
      if (!width || !height) return;
      s.style.width = 'auto';
      s.style.fontSize = height + 'px';
      var textWidth = s.scrollWidth;
      s.style.width = textWidth + 'px';
      if (!textWidth) return;
      var X = [x.x1, x.x2, x.x3, x.x4].map(function(v) { return v * width });
      var Y = [x.y1, x.y2, x.y3, x.y4].map(function(v) { return v * height });
      var dx1 = X[1] - X[2], dx2 = X[3] - X[2];
      var dy1 = Y[1] - Y[2], dy2 = Y[3] - Y[2];
      var dx3 = X[0] - X[1] + X[2] - X[3];
      var dy3 = Y[0] - Y[1] + Y[2] - Y[3];
      var det = dx1 * dy2 - dx2 * dy1;
      if (Math.abs(det) < 1e-8) { s.hidden = true; return }
      var g = (dx3 * dy2 - dx2 * dy3) / det;
      var h = (dx1 * dy3 - dx3 * dy1) / det;
      var a = X[1] - X[0] + g * X[1], b = X[3] - X[0] + h * X[3];
      var d = Y[1] - Y[0] + g * Y[1], e = Y[3] - Y[0] + h * Y[3];
      s.style.transform = 'matrix3d(' + [a / textWidth, d / textWidth, 0, g / textWidth,
        b / height, e / height, 0, h / height, 0, 0, 1, 0, X[0], Y[0], 0, 1].join(',') + ')';
    });
  });
  var layout = function() { layouts.forEach(function(fn) { fn() }) };
  layout();
  B88.resize = new ResizeObserver(layout);
  B88.resize.observe(host);
}
document.addEventListener('click', function(e) {
  var button = e.target.closest && e.target.closest('#b88ocr');
  if (!button) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (B88.ocr) { b88clear(); return }
  var it = pxPvCur(), view = PV.lv;
  if (!it || !phxFeat().ocr) return;
  B88.ocr = true;
  pxLiveOff();
  clearTimeout(PXL.t);
  $('pv').classList.add('b88select');
  var seq = ++B88.seq;
  button.setAttribute('aria-pressed', 'true');
  API.photosx.ocr(it.id).then(function(d) {
    if (seq !== B88.seq || PV.lv !== view || pxPvCur() !== it) return;
    if (!d.items || !d.items.length) {
      toast(t('b88.noText'));
      b88clear();
      return;
    }
    b88text(d.items);
  }, function() {
    if (seq === B88.seq) { toast(t('err.loadFail')); b88clear() }
  });
}, true);
API.photosx.ocr = function(id) {
  return fetch('/api/photos/' + encodeURIComponent(id) + '/ocr', {
    credentials: 'same-origin', cache: 'no-store'
  }).then(function(r) {
    if (!r.ok) throw Error('ocr');
    return r.json();
  });
};
var b88pv = phxPv;
phxPv = function(it) {
  /* b100: "arriving" is keyed on the photo id, so a list refresh or a redraw that hands over a new
     object for the same photo never counts as a new arrival (no second autoplay). */
  var view = PV.lv, changed = !B88.item || B88.item !== it && B88.item.id !== it.id;
  if (changed || B88.ocr && !document.querySelector('.b88ocr')) b88clear();
  var playing = !changed && !B88.ocr ? PXL.v : null;
  if (playing) PXL.v = null;
  B88.view = view;
  B88.item = it;
  b88pv(it);
  b88button(it);
  if (playing) {
    var host = document.querySelector('#pvs .lvi');
    if (host) {
      host.appendChild(playing);
      PXL.v = playing;
      $('pv').classList.add('pxlvp');
      if ($('pxlv')) $('pxlv').setAttribute('aria-pressed', 'true');
    } else b88drop(playing);
  }
  if (!changed || !phxPvOn() || it.kind !== 'photo' || b88reduce() || !b100auto()) return;
  var seq = B88.seq;
  lpdet(it.id).then(function() {
    if (seq === B88.seq && pxPvCur() && pxPvCur().id === it.id &&
        !B88.ocr && !b88reduce() && b100auto() && pxIsLive(it) && !PXL.v) pxLiveOn(true);
  }, noop);
};
function b88drop(v) {
  v.pause();
  v.remove();
  v.removeAttribute('src');
  v.load();
}
function b88release() {
  clearTimeout(B88.hold);
  B88.cache.forEach(function(entry) { b88drop(entry.video) });
  B88.cache = [];
  B88.reader = null;
  B88.set = null;
  B88.index = -1;
}
function b88reader() {
  if (!phxImm() || !RL.d || RL.d.mode !== 'live' || !$('srm')) {
    b88release();
    return;
  }
  if (B88.set !== RL) { b88release(); B88.set = RL }
  if (B88.index === RL.i) return;
  clearTimeout(B88.hold);
  B88.index = RL.i;
  if (B88.reader) { B88.reader.pause(); B88.reader.remove() }
  B88.reader = null;
  var items = RL.d.items, i = RL.i;
  /* At most current + next three videos. Reuse a prefetched element on entry. */
  var keep = items.slice(i, i + 4).filter(function(it) { return it.live });
  B88.cache = B88.cache.filter(function(entry) {
    if (keep.some(function(it) { return it.id === entry.id })) return true;
    b88drop(entry.video);
    return false;
  });
  keep.forEach(function(it) {
    if (B88.cache.some(function(entry) { return entry.id === it.id })) return;
    var v = document.createElement('video');
    v.className = 'b88video';
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = '/api/photos/' + encodeURIComponent(it.id) + '/live';
    v.load();
    B88.cache.push({id: it.id, video: v});
  });
  var entry = B88.cache.filter(function(x) { return items[i] && x.id === items[i].id })[0];
  var host = document.querySelector('#srm [data-lsi="' + i + '"]');
  if (!entry || !host) return;
  var v = entry.video;
  v.currentTime = 0;
  v.loop = false;
  var auto = !b88reduce() && b100auto();
  v.hidden = !auto;
  host.appendChild(v);
  B88.reader = v;
  v.onended = function() { if (B88.reader === v) v.hidden = true };
  if (auto) b88play(v);
}
function b88play(v) {
  v.hidden = false;
  if (v.ended) v.currentTime = 0;
  var p = v.play();
  if (p) p.catch(function() { if (B88.reader === v) v.hidden = true });
}
var b88draw = lrdraw;
lrdraw = function() {
  var result = b88draw.apply(this, arguments);
  var host = document.querySelector('#srm [data-lsi="' + RL.i + '"]');
  if (B88.set === RL && B88.index === RL.i && B88.reader && host) {
    host.appendChild(B88.reader);
  } else b88reader();
  return result;
};
var b88go = lrgo;
lrgo = function() {
  var result = b88go.apply(this, arguments);
  b88reader();
  return result;
};
var b88close = lrclose;
lrclose = function() { b88release(); return b88close.apply(this, arguments) };
var b88shut = shut;
shut = function() {
  b88clear();
  B88.view = null;
  B88.item = null;
  pxLiveOff();
  clearTimeout(PXL.t);
  b88release();
  return b88shut.apply(this, arguments);
};
var b88translate = t;
t = function(key, values) {
  if (key === 'photos.view.swipe' && phxImm() && B88.smartShelf) key = 'swipe.mode.smart';
  return b88translate(key, values);
};
/* T-423: on Immich the normal 刷图 shelf has the same ordinary rows as Emby
   (surprise / random / mixed) plus a 实况 row that is only shown when the library
   has Live Photos.  The Library page keeps its second, existing-row-shaped entry
   for the smart shelf; both paths reuse NAV[0].kids[2] and lsshelf(). */
var b88phxGo = phxGo;
phxGo = function(key) {
  if (key !== 'swipe') B88.smartShelf = false;
  return b88phxGo.apply(this, arguments);
};
var b88ShelfDraw = draw;
draw = function(keep) {
  var n = NAV[0] && NAV[0].kids[S.k[0]];
  if (B88.smartShelf && !(S.g === 0 && n && n[1] === 'swipe')) B88.smartShelf = false;
  return b88ShelfDraw.apply(this, arguments);
};
document.addEventListener('click', function(e) {
  var b = e.target.closest && e.target.closest('[data-g="0"][data-k]');
  if (b && b.dataset.k === String(phxK('swipe'))) B88.smartShelf = false;
}, true);
var b88libRows = phxLibRows;
phxLibRows = function() {
  var rows = b88libRows.apply(this, arguments);
  if (API.live && phxImm() && phxOk() && !rows.some(function(x) { return x.key === 'smartShelf' })) {
    rows.push({key: 'smartShelf', icon: IC.swipe, label: t('swipe.mode.smart'), act: function() {
      B88.smartShelf = true;
      phxGo('swipe');
    }});
  }
  return rows;
};
var b88shelf = lsshelf;
lsshelf = function() {
  if (!MODES.some(function(x) { return x[0] === 'live' })) {
    MODES.push(['live', 'b88.live', 'b88.liveDesc', IC.pxlive]);
  }
  var modes = LSM;
  if (phxImm()) LSM = B88.smartShelf ? ['smart'] : ['surprise', 'random', 'mixed', 'live'];
  try { return b88shelf.apply(this, arguments) }
  finally { LSM = modes }
};
/* Capture before the viewer's tap/swipe recognizers, but allow browser selection. */
['pointerdown', 'pointermove', 'pointerup', 'click', 'dblclick'].forEach(function(k) {
  document.addEventListener(k, function(e) {
    if (e.target.closest && e.target.closest('.b88ocr')) e.stopPropagation();
  }, true);
});
addEventListener('pointerdown', function(e) {
  if (!B88.reader || e.button > 0 || !e.target.closest ||
      !e.target.closest('#srm .sc.cur .lsi')) return;
  clearTimeout(B88.hold);
  var v = B88.reader, x = e.clientX, y = e.clientY;
  B88.holdX = x;
  B88.holdY = y;
  B88.hold = setTimeout(function() {
    B88.hold = 0;
    if (B88.reader === v) b88play(v);
  }, 300);
}, true);
addEventListener('pointermove', function(e) {
  if (B88.hold && Math.abs(e.clientX - B88.holdX) + Math.abs(e.clientY - B88.holdY) > 10) {
    clearTimeout(B88.hold);
    B88.hold = 0;
  }
}, true);
['pointerup', 'pointercancel'].forEach(function(k) {
  addEventListener(k, function() {
    clearTimeout(B88.hold);
    B88.hold = 0;
    if (b88reduce() && B88.reader) { B88.reader.pause(); B88.reader.hidden = true }
  }, true);
});
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', function(e) {
  if (e.matches) {
    pxLiveOff();
    if (B88.reader) { B88.reader.pause(); B88.reader.hidden = true }
  }
});

/*@@seg:video*/
/* ================= b100 (feedback on the b88 prototype) =================
   1. Live button: icon only (accessible name instead of the "LIVE" text).
   2. Select-text button: icon only (unchanged), placed right after Live; the Immich demo now reports OCR
      and has a printed sample sign on its colour tiles, so the button exists and does something there.
   3. Playback: once on arrival, once per press (a press during playback restarts it from the start, like
      the LIVE button that replays a Live Photo on the Mac), never loops, still photo right after the end.
   4. "Autoplay Live Photos" in the photo page's title menu, right above the badge item: default on,
      remembered on this device (S.set + PREFK like the other photo prefs; the demo has no saved prefs,
      so the demo keeps its own key). Off = nothing autoplays; the Live button still plays once.
   Reduced motion: no autoplay whatever the setting; the button still plays. */
var B100 = {dq: {}, dl: 0};
var B100K = 'nweb-demo-pvlive';
IC.pxlive = '<svg class="ic b100lp" viewBox="0 0 24 24" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/>' +
  '<circle cx="12" cy="12" r="5.6"/>' +
  '<circle cx="12" cy="12" r="9.4" stroke-dasharray="0.01 2.94"/></svg>';
if (S.set.pvlive === undefined) S.set.pvlive = true;
if (typeof PREFK !== 'undefined' && PREFK.indexOf('pvlive') < 0) PREFK.push('pvlive');
function b100auto() {
  if (window.API && !API.live && !B100.dl) {
    B100.dl = 1;
    try {
      var x = localStorage.getItem(B100K);
      if (x === '1' || x === '0') S.set.pvlive = x === '1';
    } catch (_) {}
  }
  return S.set.pvlive !== false;
}
function b100set(on) {
  b100auto();
  S.set.pvlive = !!on;
  if (API.live) API.prefs.save();
  else try { localStorage.setItem(B100K, on ? '1' : '0') } catch (_) {}
  if (!on) {
    pxLiveOff();
    if (B88.reader) { B88.reader.pause(); B88.reader.hidden = true }
  }
}
/* the menu row (spliced in right before the read/favourite badge row; Live Photos exist only with Immich) */
function b100row() {
  if (!phxImm()) return '';
  return mrow('role="menuitemcheckbox" data-pvlive="1" aria-checked="' + b100auto() + '"', IC.pxlive, t('b100.auto'));
}
/* Live button: play once from the start; during playback restart from the start (same element, no flash) */
function b100play() {
  if (B88.ocr) b88clear();
  var v = PXL.v;
  if (v && !PXL.hold && v.isConnected) {
    PXL.once = true;
    v.loop = false;
    try { v.currentTime = 0 } catch (_) {}
    var pr = v.play();
    if (pr) pr.catch(function() { if (PXL.v === v) pxLiveOff() });
    return;
  }
  pxLiveOn(true);
}
var b100on = pxLiveOn;
pxLiveOn = function(once) {
  var r = b100on.apply(this, arguments), v = PXL.v, it = pxPvCur();
  if (v) {
    v.loop = false;
    v.removeAttribute('loop');
    /* demo only: the shared sample clip is 30 s; a Live Photo is about 3 s, so the demo stops there */
    if (it && it._c) v.addEventListener('timeupdate', function() {
      if (PXL.v === v && v.currentTime >= 3) { v.pause(); v.dispatchEvent(new Event('ended')) }
    });
  }
  return r;
};
/* ---- demo: OCR feature on, and a sign printed on the colour tiles that the demo OCR "recognises" ---- */
if (typeof PXFI !== 'undefined' && !('ocr' in PXFI)) {
  PXFI.ocr = true;
  try { PXS.featI = null } catch (_) {}
}
var B100T = 'NWEB Sample 2026';
function b100quad(a) {
  a = a > 0 ? a : 1;
  var w = Math.min(.6, .7 / a), h = w * a / 9.5 * 1.15, x = .5 - w / 2, y = .66;
  return {x1: x, y1: y, x2: x + w, y2: y, x3: x + w, y3: y + h, x4: x, y4: y + h};
}
/* the demo colour tiles come from lvimg (an earlier demo wrapper paints them, not phxDImg) */
var b100img = lvimg;
lvimg = function(n) {
  var s = b100img.apply(this, arguments), it = PV.lv && PV.lv.items[n];
  if (!it || !it._c || it.kind === 'video' || !phxImm() || !phxFeat().ocr) return s;
  var a = it.w && it.h ? it.w / it.h : 1;
  var q = b100quad(a), W = 1000 * (a > 0 ? a : 1), H = 1000, fs = (q.x2 - q.x1) * W / 9.5;
  B100.dq[it.id] = q;
  var sign = '<svg class="b100sign" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">' +
    '<rect x="' + (q.x1 * W - fs * .3) + '" y="' + (q.y1 * H - fs * .25) + '" width="' + ((q.x2 - q.x1) * W + fs * .6) +
    '" height="' + ((q.y3 - q.y1) * H + fs * .5) + '" rx="' + fs * .25 + '" fill="rgba(255,255,255,.88)"/>' +
    '<text x="' + q.x1 * W + '" y="' + (q.y1 * H + fs * .95) + '" font-family="Arial,sans-serif" font-weight="700" font-style="normal" font-size="' + fs +
    '" textLength="' + (q.x2 - q.x1) * W + '" lengthAdjust="spacingAndGlyphs" fill="#1c1c1e">' + B100T + '</text></svg>';
  var i = s.lastIndexOf('</i>');
  return i < 0 ? s : s.slice(0, i) + sign + s.slice(i);
};
var b100ocr = API.photosx.ocr;
API.photosx.ocr = function(id) {
  var it = pxPvCur();
  if (phxMode() === 'demo' && it && it.id === id && it._c && B100.dq[id]) {
    var q = B100.dq[id], x = {id: id + '-t1', assetId: id, text: B100T, boxScore: .99, textScore: .99};
    for (var k in q) x[k] = q[k];
    return new Promise(function(ok) { setTimeout(function() { ok({id: id, items: [x]}) }, 120) });
  }
  return b100ocr.apply(this, arguments);
};

/* ================= b100v (batch 2 of the viewer): videos in the photo viewer =================
   1. Size: a video takes exactly the rectangle a photo of the same aspect ratio takes (largest fit, centred).
      Cause of the bug: the item box uses --a = w / h and falls back to 1 (a square) when the item has no size;
      Emby video items in the Photos module arrive without w / h, so a 9:16 video sat in a square grey box at 56 % width.
      Order of trust: item w / h (or ratio / aspect) -> the poster's own size -> the video's own size at loadedmetadata.
      The poster or the video corrects a missing size, and a size that is the transpose of the real one
      (phone videos with rotation metadata); a size that already matches never changes, so nothing jumps.
   2. Arriving at a video plays it MUTED and inline when "autoplay" is on (one option for Live Photos and videos);
      the speaker button turns sound on (and starts playback from the current position) or off again.
      Sound is per item: every new item starts muted. Plays through once, stops on the last frame, no loop.
      Reduced motion: no autoplay. Leaving the item stops it and drops the request (src removed + load()).
      Only the current item ever gets a <video>; neighbours, the filmstrip and the grid stay posters. */
var B100V = {sound: false, ar: {}, cur: null};
function b100vauto() { return b100auto() && !b88reduce() }
function b100vnum(x) { return typeof x === 'number' && isFinite(x) && x > 0 ? x : 0 }
/* the aspect ratio we trust for an item before anything has loaded (0 = unknown) */
function b100var(it) {
  if (!it) return 0;
  if (B100V.ar[it.id]) return B100V.ar[it.id];
  var w = b100vnum(it.w), h = b100vnum(it.h);
  if (w && h) return w / h;
  return b100vnum(it.ratio) || b100vnum(it.aspect) || 0;
}
var b100vimg = lvimg;
lvimg = function(n) {
  var s = b100vimg.apply(this, arguments), it = PV.lv && PV.lv.items[n];
  if (!it || it.kind !== 'video') return s;
  var a = B100V.ar[it.id] || PSW.ar[it.id] || b100var(it);
  /* unknown size: say so, the poster sets it as soon as it has loaded */
  s = s.replace(/^<i class="([^"]*)" style="--a:[^";]*/, function(m, c) {
    return '<i class="' + c + '" style="--a:' + (a || 1);
  });
  return s.replace(/^<i /, '<i data-b100ar="' + (a ? 'item' : 'none') + '" ');
};
function b100vset(box, a, why) {
  if (!box || !(a > 0)) return;
  var cur = parseFloat(box.style.getPropertyValue('--a')) || 0, src = box.getAttribute('data-b100ar');
  var near = function(x, y) { return Math.abs(x - y) / y < .03 };
  /* poster: fixes an unknown size or a transposed one; the video's own size always wins */
  if (why === 'poster' && src === 'item' && (near(a, cur) || !near(a, 1 / cur))) return;
  if (why === 'poster' && src === 'video') return;
  if (!near(a, cur)) box.style.setProperty('--a', a);
  box.setAttribute('data-b100ar', why);
  var it = PV.lv && PV.lv.items[+box.getAttribute('data-lvi')];
  if (it) B100V.ar[it.id] = a;
}
document.addEventListener('load', function(e) {
  var im = e.target;
  if (!im || im.tagName !== 'IMG' || !im.classList.contains('lvt')) return;
  var box = im.closest('#pvs .lvi[data-v]');
  if (box && im.naturalWidth && im.naturalHeight) b100vset(box, im.naturalWidth / im.naturalHeight, 'poster');
}, true);
document.addEventListener('loadedmetadata', function(e) {
  var v = e.target;
  if (!v || v.tagName !== 'VIDEO' || v.id !== 'pvv') return;
  var box = v.closest('#pvs .lvi[data-v]');
  if (box && v.videoWidth && v.videoHeight) b100vset(box, v.videoWidth / v.videoHeight, 'video');
}, true);
/* a poster that was already in the cache can finish before the listener sees it */
function b100vposter() {
  var im = document.querySelector('#pvs .lvi[data-v] > img.lvt');
  if (im && im.complete && im.naturalWidth) b100vset(im.parentNode, im.naturalWidth / im.naturalHeight, 'poster');
}
/* ---- playback rules ---- */
var b100vplay = pvvplay;
pvvplay = function(muted) {
  var had = PVV.el, r = b100vplay.apply(this, arguments), v = PVV.el;
  if (v && v !== had) {
    if (!v._lit) v._lit = PV.lv ? PV.lv.items[PV.n] || null : null;
    v.loop = false;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    if (v.muted) v.setAttribute('muted', '');
    v.disablePictureInPicture = false;
  }
  b100vsync();
  return r;
};
function b100vreset() { B100V.sound = false; B100V.cur = null }
var b100vlvset = lvvset;
lvvset = function(it) {
  if (!it || B100V.cur !== it.id) b100vreset();
  B100V.cur = it && it.id;
  var r = b100vlvset.apply(this, arguments);
  b100vposter();
  b100vsync();
  return r;
};
var b100vpvset = pvvset;
pvvset = function(n) {
  if (!PV.lv) b100vreset();
  return b100vpvset.apply(this, arguments);
};
/* speaker: icon-only, 44 pt, name says what a tap does, aria-pressed = sound on */
/* native shell audio focus: only when the shell says it can (NWEB_NATIVE.caps.audioFocus); a no-op today.
   on = this page is making sound (unmuted and playing) -> the shell may take non-mixing audio (pauses other apps);
   off = muted / paused / ended / left -> the shell goes back to mixing and lets other apps resume. */
function b100vfocus(on) {
  on = !!on;
  if (B100V.focus === on) return;
  B100V.focus = on;
  var c = window.NWEB_NATIVE && NWEB_NATIVE.caps;
  if (c && c.audioFocus && typeof natCall === 'function') natCall('audio.focus', {on: on}).then(noop, noop);
}
function b100vsync() {
  var b = $('pvmu'), v = PVV.el;
  b100vfocus(!!v && !v.muted && !v.paused && !v.ended);
  if (!b) return;
  var on = !!v && !v.muted;
  b.setAttribute('aria-label', t(on ? 'b100.mute' : 'b100.unmute'));
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.innerHTML = on ? IC.vol : IC.mute;
}
var b100vsync0 = pvvsync;
pvvsync = function() { var r = b100vsync0.apply(this, arguments); b100vsync(); return r };
/* the stop/abort on leave is pvvoff (pause, src removed, load(), element removed); make sure nothing loops */
document.addEventListener('play', function(e) {
  var v = e.target;
  if (v && v.tagName === 'VIDEO' && v.id === 'pvv') v.loop = !!S.set.pvvloop;
}, true);
/* ---- leaving a video (swipe, close, navigate away, page hide): abort the element; tell the backend to stop an HLS
   transcode (DELETE /api/photos/{id}/hls, fire-and-forget, repeat-safe). Direct streams need only the abort. ---- */
function b100vrelease(v) {
  if (!v) return;
  var src = v._src, it = v._lit;
  if (src && src.hls && it && it.id && phxMode() !== 'demo') {
    try {
      fetch('/api/photos/' + encodeURIComponent(it.id) + '/hls', {method: 'DELETE', keepalive: true, credentials: 'same-origin'}).catch(noop);
    } catch (_) {}
  }
}
var b100voff = pvvoff;
pvvoff = function() {
  var v = PVV.el;
  b100vrelease(v);
  b100vfocus(false);
  var r = b100voff.apply(this, arguments);
  if (v && v.getAttribute('src')) { v.removeAttribute('src'); try { v.load() } catch (_) {} }
  return r;
};
addEventListener('pagehide', function() { if (PVV.el) pvvoff() });
/* remember which item an element belongs to (pvprogArm sets v._lit only for live items) */
document.addEventListener('loadstart', function(e) {
  var v = e.target;
  if (v && v.tagName === 'VIDEO' && v.id === 'pvv' && !v._lit) v._lit = pxPvCur ? pxPvCur() || PV.lv && PV.lv.items[PV.n] : null;
}, true);
/* ---- HLS errors: the backend ends a transcode session when he moves on (hls_session_ended, 404). A <video> cannot
   read the error body, so the rule is by element: an element that is no longer the current item is ignored (no UI,
   no request); for the current item an HLS source is re-requested ONCE (the master playlist), never in a loop.
   Direct-stream errors are left to the existing handling. ---- */
function b100vcur(v) { return !!v && PVV.el === v && v.isConnected }
document.addEventListener('error', function(e) {
  var v = e.target;
  if (!v || v.tagName !== 'VIDEO' || v.id !== 'pvv') return;
  if (!b100vcur(v)) return;
  var src = v._src;
  if (!src || !src.hls || v._b100again) return;
  v._b100again = 1;
  vattach(v, src);
  var p = v.play(); p && p.catch(noop);
}, true);
/* the option row in the quick settings panel writes S.set.pvlive directly: keep the demo copy in step */
document.addEventListener('click', function(e) {
  var b = e.target.closest && e.target.closest('[data-sw="pvlive"]');
  if (b) setTimeout(function() { b100set(S.set.pvlive !== false) }, 0);
});

/* The live editor always starts from the current Immich asset at the revision shown
   in the dialog. The synthetic demo, its recipes and its thumbnails stay separate. */

/* ---- T-475 step 4: a video in the photo viewer goes to the shell's native player (same path as the video page).
   The page keeps showing the poster + play button, so swiping, zooming and closing the viewer behave as before; a tap
   on play opens the shell player full screen (AVPlayer, mpv only where AVPlayer cannot play). No <video>, no web glass
   control bar over the picture. Autoplay is off here: a native surface over the page would swallow the paging swipe.
   Without the shell capability (browser, old shell) everything below is skipped and the web <video> path above runs. ---- */
var PVN = {id: null, it: null, src: null, at: 0, bound: false, seq: 0};
/* which address the shell gets: Immich's prepared file when there is one (no live transcode), else what the web player would pick */
function pvnSrc(pb, video) {
  if (!pb) return null;
  if (video && video.source === 'immich' && pb.auto) return {u: pb.auto, hls: false};
  return lvpick(pb, video);
}
function pvnOn() { return typeof natVideoOn === 'function' && natVideoOn() && API.live && !PV.src; }
function pvnLeave(src, it) {   /* the backend stops the HLS session it started for this item */
  if (!src || !src.hls || !it || !it.id) return;
  try {
    if (src.closePhotoSession) fetch(src.closePhotoSession, {method: 'DELETE', credentials: 'same-origin', keepalive: true}).catch(noop);
    else fetch('/api/photos/' + encodeURIComponent(it.id) + '/hls', {method: 'DELETE', keepalive: true, credentials: 'same-origin'}).catch(noop);
  } catch (_) {}
}
function pvnEnd(toast_) {
  var it = PVN.it, src = PVN.src;
  if (!PVN.id) return;
  PVN.id = null; PVN.it = null; PVN.src = null;
  pvnLeave(src, it);
  var p = $('pv'); if (p) p.classList.remove('vplay', 'q');
  var pl = $('pvplay'); if (pl && p && p.classList.contains('isv')) pl.hidden = false;
  if (toast_) toast(t('video.err.play'));
}
function pvnBind() {
  if (PVN.bound) return; PVN.bound = true;
  /* the viewer has no mini window: collapsing the full-screen player (down swipe, collapse button) closes it and returns to the viewer */
  NWPL.on('mode', function(p) {
    if (PVN.id && p && String(p.id) === PVN.id && p.mode === 'mini' && p.by === 'user') { NWPL.close(); pvnEnd(false) }
  });
  natOn('video.state', function(p) {
    var id = p && p.id != null ? String(p.id) : '';
    if (id.indexOf('pv-') !== 0 || id !== PVN.id) return;
    var st = p.state, it = PVN.it, pos = +p.position || 0, dur = +p.duration || 0;
    if (st === 'ready') return;
    if (st === 'failed') { pvnEnd(true); return; }
    var fin = st === 'ended', gone = st === 'closed' || st === 'stopped' || st === 'replaced';
    if (st === 'playing' || st === 'paused' || fin || gone) {
      var now = Date.now();
      if (st === 'playing' && now - (PVN.rt || 0) < 9000) return;
      PVN.rt = now;
      pvprog(it, {ended: fin || gone, close: gone, paused: st === 'paused',
        v: {currentTime: pos, duration: dur, _src: PVN.src}});
    }
    if (fin || gone) pvnEnd(false);
  });
}
function pvnPlay(it) {
  pvnBind();
  var seq = ++PVN.seq;
  lpdet(it.id).then(function(d) {
    if (seq !== PVN.seq || !d.video || !PV.lv || PV.lv.items[PV.n] !== it) return;
    var src = pvnSrc(d.video.playback, d.video);
    if (!src) { toast(t('video.err.play')); return; }
    var m = d.video, ct = String(m.container || '').toLowerCase().split(',')[0].trim();
    var pl = {id: 'pv-' + it.id, url: natAbs(src.u), title: it.title || d.title || '', poster: natAbs(it.thumb || ''),
      startAt: 0, headers: {}, container: /\.m3u8(\?|$)/.test(src.u) ? 'hls' : ct};
    if (m.videoCodec) pl.videoCodec = String(m.videoCodec);
    if (m.audioCodec) pl.audioCodec = String(m.audioCodec);
    PVN.id = pl.id; PVN.it = it; PVN.src = src;
    NWPL.open(null, pl, {mode: 'full', gone: function() { return true }});
    var p = $('pv'); if (p) p.classList.add('vplay');
    $('pvplay').hidden = true;
  }, function(e) { toast(errText(e)) });
}
var pvnPlay0 = pvvplay;
pvvplay = function(muted) {
  var it = PV.lv && PV.lv.items[PV.n];
  if (it && it.kind === 'video' && !it.localOnly && !it._c && !PE.ed[it.id] && pvnOn()) { pvnPlay(it); return; }
  return pvnPlay0.apply(this, arguments);
};
var pvnOff0 = pvvoff;
pvvoff = function() {
  if (PVN.id) { PVN.seq++; if (NWPL.st.on) NWPL.close(); pvnEnd(false); }
  return pvnOff0.apply(this, arguments);
};
