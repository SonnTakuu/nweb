/*@@seg:lv*/
/* ================= 视频 ================= */
function lvurl(u,w){return u?u+(u.indexOf("?")<0?"?":"&")+"w="+Math.round(w*Math.min(2,devicePixelRatio||1)):""}
function lvimc(u,w){return u?lvim(u,w):vov('<span class="cwph" data-slot="c">'+IC.film+"</span>")}   /* T-346：横封面卡没有图时中间放影片图标（继续观看、收藏、筛选、库页大卡同一规则） */
function lvim(u,w){return u?'<img alt="" decoding="async" data-src="'+mdesc(lvurl(u,w))+'">':""}
/* T-411：视频页的宿主。main#view 本来就是页面的滚动区（自己留了侧栏、右列的内边距），借成 ScrollView[data-bare]：里面的横滚行、库条、网格读到的 --dq-inset-* 才是内容区的（不含右列），页面不再读 --sl／--sr。其他页的 content() 一进来先收掉 */
function vgHost(on){var m=$("view");if(!m)return;if(on){m.setAttribute("data-c","ScrollView");m.setAttribute("data-bare","")}else if(m.hasAttribute("data-bare")&&!m.hasAttribute("data-anchor")){m.removeAttribute("data-c");m.removeAttribute("data-bare")}}
/* T-411：封面上的叠层＝底座 Overlay 槽（br 时长、tr 角标、bar 进度条、fill 模糊底、c 居中）；页面只写谁进哪个槽，位置、边距、层次全由容器给 */
/* 横图视频的模糊底和前景图在 Overlay 槽里（不是 .lz 的直接子项），外壳的全局 load 监听认不出：这里补上淡入用的 .ok */
document.addEventListener("load",function(e){var im=e.target;if(im&&im.tagName==="IMG"&&im.closest&&im.closest(".vb4ls [data-slot]"))im.classList.add("ok")},true);
function vov(s){return s?'<s data-c="Overlay" data-align="fill">'+s+"</s>":""}
function vbar(p){return p?'<u data-slot="bar" style="width:'+Math.round(p*100)+'%"></u>':""}
function vdurs(sec){return sec?'<b class="vdur" data-slot="br" data-sel-slot="bl">'+fmt(sec)+"</b>":""}
function lvprog(x){return meU()&&x.progress&&!x.played?vbar(x.progress):""}
function lvkind(x){return x.kind==="series"?"series":x.kind==="folder"?"folder":"video"}
function lvsub(x){if(x.kind==="episode")return(x.season!=null&&x.episode!=null?t("video.seasonEp",{s:x.season,e:x.episode})+" · ":"")+imesc(x.seriesName||"");if(x.kind==="series"||x.kind==="movie")return x.year?String(x.year):"";
 if(x.kind==="folder")return"";return x.durationSec?fmt(x.durationSec):""}
function lvon(x){return S.sel[x.id]?" on":""}
function lvdur(x){return(x.kind==="video"||x.kind==="episode")&&x.durationSec?vdurs(x.durationSec):""}
function lvpo(x){return'<div class="po'+lvon(x)+'" data-it="'+mdesc(x.id)+'" data-kind="'+lvkind(x)+'"><i class="lz">'+lvim(x.poster||x.thumb,120)+vov(lvprog(x))+"</i><b>"+imesc(x.title)+"</b><small>"+lvsub(x)+"</small></div>"}
function lvcw(x,sub){return'<div class="cw'+lvon(x)+'" data-it="'+mdesc(x.id)+'" data-kind="'+lvkind(x)+'"><i class="lz">'+lvimc(x.thumb||x.poster,240)+vov(lvdur(x)+lvprog(x))+"</i><b>"+imesc(x.kind==="episode"&&x.seriesName?x.seriesName:x.title)+"</b><small>"+(sub||lvsub(x))+"</small></div>"}
function lvpc(x){return'<div class="pc'+(x.kind==="video"?" cl":"")+lvon(x)+'" data-it="'+mdesc(x.id)+'" data-kind="'+lvkind(x)+'"><i class="lz">'+lvimc(x.thumb||x.poster,200)+vov(lvdur(x)+lvprog(x))+"</i><div><b>"+imesc(x.title)+"</b><small>"+lvsub(x)+"</small></div></div>"}
function lvbig(x){return'<div class="vb'+lvon(x)+'" data-it="'+mdesc(x.id)+'" data-kind="'+lvkind(x)+'"><i class="lz">'+lvimc(x.thumb||x.poster,400)+vov(lvdur(x)+lvprog(x))+"</i><div><b>"+imesc(x.title)+"</b><small>"+lvsub(x)+"</small></div></div>"}
function lvfold(x){LVN[x.id]=x.title;return'<div class="alb" data-valb="'+mdesc(x.id)+'"><div class="cov n'+(x.poster?1:0)+'">'+(x.poster?'<i class="lz">'+lvim(x.poster,160)+"</i>":IC.folder)+"</div><b>"+imesc(x.title)+"</b></div>"}
/* T-293 ⑨：区块标题右边写「全部」。继续观看／为你推荐没有专属页，去现成的「全部视频」列表（视频的 filter 页）；每个库的「最新」行去那个库 */
function vhall(tt){return'<span class="rowt">'+tt+'</span><button class="rowb rowall" data-vall="all">'+t("common.all")+"</button>"}
/* T-293 ⑨：标题下一行「推荐｜电影｜剧集｜收藏」（视频的各库），跟着页面滚；边栏固定（iPad 横屏、电脑）时库已在边栏里，页内不重复 */
function vpgOpts(){if(S.g!==1||R.classList.contains("pin")||R.classList.contains("sel"))return null;var G=NAV[1],o=[];if(G.kids[S.k[1]]&&kkey(G.kids[S.k[1]])==="filter")return null;   /* 「全部视频」页自带库选项条，不再叠一行 */
G.kids.forEach(function(n,j){if(kkey(n)==="filter"||!kvis(n))return;o.push({t:imesc(klab(n)),on:j===S.k[1],k:{"data-tk":String(j)}})});return o.length<2?null:o}
/* T-346：视频分类。宽屏（上方栏 html.topbar）和导航胶囊同在顶上一行（draw 里装进 #ttsc，玻璃条）；窄屏（手机、折叠屏外屏和内屏竖放的底栏形态）在标题下一行，无玻璃底、铺到屏幕边（ui.scope-chips plain:true＋bleed:host），跟着内容滚走 */
function vpgrow(){var o=vpgOpts();if(!o||vtbOn())return"";return'<div class="chips vplain">'+scopeHtml({id:"vpg",aria:t("nav.navigation"),cls:"dqh-scope-host",plain:true,opts:o})+"</div>"}
function vfltIdx(){return NAV[1].kids.findIndex(function(n){return kkey(n)==="filter"&&kvis(n)})}
function lvrow(tt,inner){return inner?'<h2 class="rowh">'+tt+'</h2><div class="hrow" data-c="ScrollView" data-axis="horizontal" data-bleed="host">'+inner+"</div>":""}
function lvcontent(kid){var kk=kid[1];if(kk==="lib")return lvlib(mlib(kid[3]));if(kk==="heart")return lvfavs();if(kk==="filter")return lvfilter();return lvhome()}
function lvresume(ex){return meU()&&ex.resume&&ex.resume.length?lvrow(vhall(t("video.continue")),ex.resume.map(function(x){x=lmput(x);return lvcw(x,(x.kind==="episode"&&x.season!=null?t("video.seasonEp",{s:x.season,e:x.episode})+" · ":"")+t("video.watchedTo",{t:fmt(x.positionSec)}))}).join("")):""}
function lvhome(){var L=lsget("vh|"+lmuid(),function(cur){return cur&&L.extra&&L.extra.library?API.videos.library(L.extra.library.id,{cursor:cur}):API.videos.home()});LMcur.push(L.key);LMpri=L;lsload(L,false);
 var ex=L.extra;if(!ex){if(L.err)return lmerrbox(L);return lmwait()}
 var h=lvresume(ex)+rcrows(!!(meU()&&ex.resume&&ex.resume.length));
 if(ex.layout==="single"&&ex.library){var lb=ex.library;   /* 只有一个库：不分栏，整页竖向的大卡片 */
  h+='<h2 class="rowh"><span class="rowt">'+t("videos.latestIn",{name:imesc(lb.name)})+'</span><button class="rowb rowall" data-golib="'+mdesc(lb.id)+'">'+t("common.all")+"</button></h2>";
  return h+(L.items.length?wv({items:L.items,cls:"vlist",cell:lvbig})+lmfoot(L):lmempty(IC.film,"video.lib.empty"))}
 (ex.latest||[]).forEach(function(g){var po=g.type==="movies"||g.type==="tvshows";
  h+=lvrow('<span class="rowt">'+t("videos.latestIn",{name:imesc(g.libraryName)})+'</span><button class="rowb rowall" data-golib="'+mdesc(g.libraryId)+'">'+t("common.all")+"</button>",(g.items||[]).map(function(x){x=lmput(x);return g.type==="mixed"?vb4latestpo(x):po&&(x.kind==="movie"||x.kind==="series")?lvpo(x):lvcw(x)}).join(""))});
 return h||lmempty(IC.film,"video.home.empty")}
function lvpath(Lb){return S.vpath[Lb.id]||(S.vpath[Lb.id]=[])}
function lvlib0(Lb){if(!Lb)return lmempty(IC.film,"video.lib.empty");var fm=Lb.ty==="mixed"||Lb.ty==="homevideos",P=fm?lvpath(Lb):[],pid=P.length?P[P.length-1]:null;
 var L=lsget("vl|"+lmuid()+"|"+Lb.id+"|"+(pid||""),function(cur){return API.videos.library(Lb.id,{parentId:pid,cursor:cur,limit:100})});LMcur.push(L.key);LMpri=L;lsload(L,false);
 var cr="";if(P.length){cr='<nav class="crumb" aria-label="'+t("photos.path")+'"><button data-vpath="0">'+imesc(Lb.n)+"</button>"+P.map(function(id,j){var nm=LVN[id];if(nm==null){LVN[id]="…";API.videos.item(id).then(function(d){LVN[id]=d.title||"…";if(S.g===1)draw(true)},noop)}
   return"<span>›</span>"+(j===P.length-1?"<b>"+imesc(LVN[id])+"</b>":'<button data-vpath="'+(j+1)+'">'+imesc(LVN[id])+"</button>")}).join("")+"</nav>"}
 if(!L.items.length){if(L.err)return cr+lmerrbox(L);if(L.busy||!L.started)return cr+lmwait();return cr+lmempty(fm&&P.length?IC.folder:IC.film,fm&&P.length?"photos.emptyFolder":"video.lib.empty")}
 if(!fm)return cr+wv({items:L.items,cls:"pgrid",cell:lvpo})+lmfoot(L);   /* 电影、剧集：竖版海报 */
 var fd=[],po=[],cl=[];L.items.forEach(function(x){(x.kind==="folder"?fd:x.kind==="movie"||x.kind==="series"?po:cl).push(x)});   /* 混合内容、家庭视频：文件夹卡片 / 竖版海报 / 横版卡片，各一段 */
 L.parts=[fd,po,cl];
 return cr+(fd.length?'<div class="albs">'+fd.map(lvfold).join("")+"</div>":"")+(po.length?wv({items:po,cls:"pgrid",cell:lvpo}):"")+(cl.length?wv({items:cl,cls:"pcards",cell:lvpc}):"")+lmfoot(L)}
function lvfavs(){var L=lsget("vf|"+lmuid(),function(cur){return API.videos.favorites(cur)});LMcur.push(L.key);LMpri=L;lsload(L,false);
 if(!L.items.length){if(L.err)return lmerrbox(L);if(L.busy||!L.started)return lmwait();return lmempty(IC.heart,"common.noFav","video.favEmpty")}
 return wv({items:L.items,cls:"pcards",cell:lvpc})+lmfoot(L)}
/* 筛选：先选库；剧集、电影、家庭视频库还能按「未看 / 已看」筛（后端的 played 参数）。混合内容库是按文件夹列的，不给筛选条件 */
function lvfilter(){var act=mvlibs();if(!act.length)return lmempty(IC.film,"video.lib.empty");if(!act.some(function(Lb){return"lib:"+Lb.id===S.chip}))S.chip="lib:"+act[0].id;
 var Lb=mlib(S.chip.slice(4)),cond=meU()?["all","unplayed","played"]:["all"];if(cond.indexOf(S.lcond)<0)S.lcond="all";
 var h='<div class="chips">'+scope({id:"vlib",aria:t("common.filter"),opts:act.map(function(x){return{k:{"data-chip":"lib:"+x.id},t:imesc(x.n),on:"lib:"+x.id===S.chip}}),
  follow:cond.length>1?segm({id:"vcond",aria:t("common.filter"),opts:cond.map(function(c0){return{k:{"data-lcond":c0},t:t(c0==="all"?"common.all":c0==="played"?"video.flt.watched":"video.flt.unwatched"),on:c0===S.lcond}})}):""})+"</div>";
 var o={sort:Lb.ty==="homevideos"?"date":"added",order:"desc",limit:100,view:"all"};if(S.lcond!=="all")o.played=S.lcond==="played"?"true":"false";
 var L=lsget("vq|"+lmuid()+"|"+Lb.id+"|"+S.lcond,function(cur){o.cursor=cur;return API.videos.library(Lb.id,o)});LMcur.push(L.key);LMpri=L;lsload(L,false);
 var its=L.items.filter(function(x){return x.kind!=="folder"});L.parts=[its];
 if(!its.length){if(L.err)return h+lmerrbox(L);if(L.busy||!L.started)return h+lmwait();return h+lmempty(IC.find,"common.noResults")}
 return h+wv({items:its,cls:"pcards",cell:lvpc})+lmfoot(L)}
/*@@seg:rc*/
/* ================= b104 第二批：推荐页按类型分行（契约：VIDEO-LIBRARY-VIEWS-CONTRACT.md「Recommended page rows」，第四轮） =================
   页面从上到下：继续观看 → 助手为你挑的（不变）→ 按类型的几行（GET /api/videos/reco?surface=home 的 rows，按后端顺序；标题是类型名，兜底行用「为你推荐」）→ 最新 · 库名。
   「猜你现在想看」取消（surface=now 不再请求）。类型行用和混合库海报墙同一种竖版海报卡片（标题最多两行），一行横向滑动（现有 .hrow）；卡片右上角「…」照旧（不感兴趣 / 为什么推荐）。
   去重由后端保证；前端只把助手那一行里已经出现的从类型行里拿掉（契约里写的「可选」）。一行被「不感兴趣」拿到不足 3 张就整行藏起来，撤销时回来。 */
/* T-346：「为你推荐」一行里只要有一张没有竖海报的（剧集只有横图、短视频、没图），整行用横卡（同「继续观看」的 .cw，图完整、不用模糊图凑高）；全是竖海报的类型行照旧竖卡。没有图：同大小横卡，中间放影片图标 */
function rcport(x){return(x.kind==="series"||x.kind==="movie")&&(!API.live||!!x.poster)}
function rcpo(x,sf,hz){if(hz)return rcwide(x,sf);var ep=x.kind==="episode",land=ep||x.kind==="video",ttl=ep&&x.seriesName?x.seriesName:x.title,sub=ep?(x.season!=null&&x.episode!=null?t("video.seasonEp",{s:x.season,e:x.episode}):""):(x.year?String(x.year):""),cl,im="";
 if(API.live){var u=land?x.thumb||x.poster:x.poster||x.thumb;if(!u){cl="lz vb4ph";im=vov(vb4ph(x.kind,ttl,x.year))}else if(land){cl="lz vb4ls";var su=mdesc(lvurl(u,240));im=vov('<img class="vb4bg" data-slot="fill" alt="" decoding="async" data-src="'+su+'"><span data-slot="c"><img class="vb4fg" alt="" decoding="async" data-src="'+su+'"></span>')}else{cl="lz";im=lvim(u,140)}}
 else{var ci=c(rcci(x));if(land){cl="vb4ls";im=vov('<span class="vb4bg '+ci+'" data-slot="fill"></span><span data-slot="c"><span class="vb4fg '+ci+'"></span></span>')}else cl=ci}
 var pr=x.progress&&!x.played?vbar(x.progress):"";
 return'<div class="po vb4p rcw rcp'+(S.sel[x.id]?" on":"")+'" data-it="'+mdesc(x.id)+'" data-kind="'+(x.kind==="series"?"series":"video")+'" data-rc="'+mdesc(sf)+'" aria-label="'+mdesc((ttl||"")+(sub?", "+sub:""))+'"><i class="'+cl+'">'+im+vov((land&&x.durationSec?vdurs(x.durationSec):"")+pr)+"</i><b>"+imesc(ttl||"")+"</b><small>"+sub+"</small>"+
  '<button type="button" class="rcm" data-rcm="'+mdesc(x.id)+'" data-rcf="'+mdesc(sf)+'" aria-haspopup="menu" aria-label="'+t("common.more")+'">'+IC.more+"</button></div>"}
function rcwide(x,sf){var ep=x.kind==="episode",ttl=ep&&x.seriesName?x.seriesName:x.title,sub=ep?(x.season!=null&&x.episode!=null?t("video.seasonEp",{s:x.season,e:x.episode}):""):(x.year?String(x.year):""),u=API.live?x.thumb||x.poster:"",
  im=API.live?'<i class="lz">'+lvimc(u,240):'<i class="'+c(rcci(x))+'">',
  dur=(x.kind==="video"||ep)&&x.durationSec?vdurs(x.durationSec):"",pr=x.progress&&!x.played?vbar(x.progress):"";
 return'<div class="cw rcw'+(S.sel[x.id]?" on":"")+'" data-it="'+mdesc(x.id)+'" data-kind="'+(x.kind==="series"?"series":"video")+'" data-rc="'+mdesc(sf)+'" aria-label="'+mdesc((ttl||"")+(sub?", "+sub:""))+'">'+im+vov(dur+pr)+"</i><b>"+imesc(ttl||"")+"</b><small>"+sub+"</small>"+
  '<button type="button" class="rcm" data-rcm="'+mdesc(x.id)+'" data-rcf="'+mdesc(sf)+'" aria-haspopup="menu" aria-label="'+t("common.more")+'">'+IC.more+"</button></div>"}
function rcrows(hasCont){if(!rcon())return"";rcload();var h="",seen={};void hasCont;
 var es=rcent("sora");if(es&&es.st==="ok"){var si=(es.items||[]).filter(rcvis);si.forEach(function(x){seen[x.id]=1});
  if(si.length)h+='<h2 class="rowh" data-rch="sora">'+vhall(t("video.reco.row.sora"))+'</h2><div class="hrow rcr" data-c="ScrollView" data-axis="horizontal" data-bleed="host" data-rcs="sora">'+si.map(function(x){return rccard(x,"sora")}).join("")+"</div>"}
 var e=rcent("home");if(!e)return h;if(e.st==="wait")return h+rcskel("home");if(e.st==="err")return h+rcna("home");if(e.st!=="ok")return h;
 (e.rows||[{key:"fallback",kind:"fallback",title:null,items:e.items||[]}]).forEach(function(w){var hz,all=w.items||[],its=all.filter(function(x){return rcvis(x)&&!seen[x.id]});
  if(!its.length||its.length<Math.min(3,all.length))return;   /* 被「不感兴趣」拿到不足 3 张（原来就不足 3 张的兜底行：拿掉一张就藏）：整行不画 */
  h+='<h2 class="rowh" data-rch="'+mdesc(w.key)+'">'+vhall(w.title!=null&&w.title!==""?imesc(w.title):t("video.reco.row.home"))+'</h2><div class="hrow rcr rcg" data-c="ScrollView" data-axis="horizontal" data-bleed="host" data-rcs="'+mdesc(w.key)+'" data-rcmin="'+Math.min(3,all.length)+'">'+(hz=w.kind==="fallback"||!its.every(rcport),its.map(function(x){return rcpo(x,"home",hz)}).join(""))+"</div>"});
 return h}
/*@@seg:demo*/
function vci(id){var c0=id.charAt(0),n=+id.slice(1);return c0==="m"?n*2:c0==="s"?n*3+1:c0==="h"?n*5+3:n}
function vtitle(id){var c0=id.charAt(0);return c0==="m"?MOV[+id.slice(1)].t:c0==="s"?SER[+id.slice(1)].t:clip(id).name}
function vstarted(id){if(id.charAt(0)==="s"){var x=SER[+id.slice(1)];return x.seas.some(function(se,i){return eps(id,i).some(function(e){return V.pos[e]>1})})}return V.pos[id]>1}
function vdur(sec){return'<b class="vdur">'+fmt(sec)+"</b>"}
/* 视频的卡片：vpo 竖版海报（电影、剧集）；vcw 横版（推荐页的横排）；vpc 横版网格卡（收藏、筛选、普通视频） */
function vpo(id){var ser=id.charAt(0)==="s",x=ser?SER[+id.slice(1)]:MOV[+id.slice(1)],pr=ser?0:prog(id);
 return'<div class="po'+(S.sel[id]?" on":"")+'" data-it="'+id+'" data-kind="'+(ser?"series":"video")+'"><i class="'+c(vci(id))+'">'+vov(vbar(pr))+"</i><b>"+x.t+"</b><small>"+(ser?t("video.seasons",{n:x.seas.length}):x.y)+"</small></div>"}
function vmeta(id){var c0=id.charAt(0);if(c0==="s"){var x=SER[+id.slice(1)];return[x.t,t("video.seasons",{n:x.seas.length})]}if(c0==="m"){var m=MOV[+id.slice(1)];return[m.t,String(m.y)]}var k=clip(id);return[imesc(k.name),fdate(k.at,{year:"numeric",month:"short",day:"numeric"})]}
function vcw(id){var c0=id.charAt(0),M=vmeta(id),pr=c0==="s"?0:prog(id);
 return'<div class="cw'+(S.sel[id]?" on":"")+'" data-it="'+id+'" data-kind="'+(c0==="s"?"series":"video")+'"><i class="'+c(vci(id))+'">'+vov((/[hp]/.test(c0)?vdurs(clip(id).sec):"")+vbar(pr))+"</i><b>"+M[0]+"</b><small>"+M[1]+"</small></div>"}
function vpc(id){var c0=id.charAt(0),M=vmeta(id),pr=c0==="s"?0:prog(id);
 return'<div class="pc'+(/[hp]/.test(c0)?" cl":"")+(S.sel[id]?" on":"")+'" data-it="'+id+'" data-kind="'+(c0==="s"?"series":"video")+'"><i class="'+c(vci(id))+'">'+vov((/[hp]/.test(c0)?vdurs(clip(id).sec):"")+vbar(pr))+"</i><div><b>"+M[0]+"</b><small>"+M[1]+"</small></div></div>"}
/* 进到一个库：电影、剧集库是竖版海报网格；混合内容、家庭视频库按文件夹一层层进（非根层时标题左边出现返回圆钮，和照片的「文件夹」同一套） */
function vbig(id){var c0=id.charAt(0),M=vmeta(id),pr=c0==="s"||!meU()?0:prog(id);
 return'<div class="vb'+(S.sel[id]?" on":"")+'" data-it="'+id+'" data-kind="'+(c0==="s"?"series":"video")+'"><i class="'+c(vci(id))+'">'+vov((/[hp]/.test(c0)?vdurs(clip(id).sec):"")+vbar(pr))+"</i><div><b>"+M[0]+"</b><small>"+M[1]+"</small></div></div>"}
function vlibpage(L,hit,none){var vb4r=vb4demo(L,hit,none);if(vb4r!=null)return vb4r;var C=LIBC[L.id];
 if(L.ty==="movies"||L.ty==="tvshows"){var ids=C.it.filter(function(id){return!S.gone[id]&&hit(vtitle(id))});return ids.length?'<div class="pgrid">'+ids.map(vpo).join("")+"</div>":none()}
 var nd=vnode(L),P=S.vpath[L.id],cr="";
 if(P.length)cr='<nav class="crumb" aria-label="'+t("photos.path")+'"><button data-vpath="0">'+imesc(L.n)+"</button>"+P.map(function(x,j){return"<span>›</span>"+(j===P.length-1?"<b>"+imesc(x)+"</b>":'<button data-vpath="'+(j+1)+'">'+imesc(x)+"</button>")}).join("")+"</nav>";
 var fd=nd.d.filter(function(x){return hit(x.n)}).map(function(x){var cv=x.all.filter(function(id){return!S.gone[id]}).slice(0,4);   /* 文件夹封面：最多 4 张缩略图拼起来 */
   return'<div class="alb" data-valb="'+imesc(x.n)+'"><div class="cov n'+cv.length+'">'+cv.map(function(id){return'<i class="'+c(vci(id))+'"></i>'}).join("")+"</div><b>"+imesc(x.n)+"</b></div>"}).join(""),
  its=nd.it.filter(function(id){return!S.gone[id]&&hit(vtitle(id))}),pos=its.filter(function(id){return/^[ms]/.test(id)}),cl=its.filter(function(id){return/^[hp]/.test(id)});
 if(!fd&&!its.length)return cr+none();
 return cr+(fd?'<div class="albs">'+fd+"</div>":"")+(pos.length?'<div class="pgrid">'+pos.map(vpo).join("")+"</div>":"")+(cl.length?'<div class="pcards">'+cl.map(vpc).join("")+"</div>":"")}
/*@@seg:lib*/
/* ================= b104（VF1，2026-11-18）：视频库的显示方式与排序 =================
   契约：nweb-backend/app-wt/videofix/VIDEO-LIBRARY-VIEWS-CONTRACT.md（GET /api/videos/library/:id 的 view / sort / order / total / unplayedCount）。
   - 混合内容、电影、剧集库：默认竖版海报墙（影片 + 剧 + 没被认成影片的视频混在一起）。剧角上是「还剩 N 集」的数字、看完是对勾；
     没有海报的视频：横图居中、同一张图放大模糊铺底（不裁掉画面）；什么图都没有：占位（图标 + 标题 + 年份）。
   - 家庭照片与视频库：默认方块网格（和照片模块同一种格子），最新在前，角上时长。
   - 混合 / 家庭视频另有「按文件夹」。显示方式和排序按库记在这台设备上（localStorage nweb-vlib）。
   - 一个下拉按钮（HIG Pull-down buttons：「A Sort button could use a menu to let people select an attribute on which to sort」），
     菜单两组：显示方式 / 排序；用现有的 #chm 菜单（chmenu + mrow）。按钮在网格上方、内容区里（Duo 规范 R3 / R10）。
   - 换显示方式 / 排序：换一套列表键、从头取（不带 cursor）；翻页遇到 bad_cursor 从头重取（lsload 里，所有列表通用）。
   演示模式（没有后端）：vlibpage 前面先走 vb4demo，用演示数据（MOV / SER / HV / LIBC）做同样的两种网格、文件夹和排序。 */
IC.vb4sort={{I:arrow-up-down}};IC.vb4grid={{I:layout-grid}};IC.vb4fold={{I:folder}};IC.vb4down={{I:chevron-down}};IC.vb4chk={{I:check}};
IC.vb4new={{I:calendar-arrow-down}};IC.vb4old={{I:calendar-arrow-up}};IC.vb4add={{I:calendar-plus}};IC.vb4name={{I:arrow-down-a-z}};IC.vb4cal={{I:calendar}};IC.vb4star={{I:star}};
IC.vb4film={{I:film}};IC.vb4tv={{I:tv}};IC.vb4vid={{I:video}};
/* 每类库的排序选项：[sort, order, 文案键, 图标]；第一项是后端的默认（家庭视频 date desc，其他 name asc）。
   不给「随机」：后端按偏移翻页，随机排序每页重排，翻页会重、会漏。「年份」和「上映日期」重复，不单列。 */
var VB4S={homevideos:[["date","desc","video.lib.sort.newest","vb4new"],["date","asc","video.lib.sort.oldest","vb4old"],["added","desc","video.lib.sort.added","vb4add"],["name","asc","video.lib.sort.name","vb4name"]],
 other:[["name","asc","video.lib.sort.name","vb4name"],["added","desc","video.lib.sort.added","vb4add"],["date","desc","video.lib.sort.premiere","vb4cal"],["rating","desc","video.lib.sort.rating","vb4star"]]};
var VB4K="nweb-vlib";
function vb4store(){try{var o=JSON.parse(localStorage.getItem(VB4K)||"{}");return o&&typeof o==="object"?o:{}}catch(_){return{}}}
function vb4fc(Lb){return!!Lb&&(Lb.ty==="mixed"||Lb.ty==="homevideos")}   /* 能按文件夹看的库 */
function vb4opts(Lb){return VB4S[Lb&&Lb.ty==="homevideos"?"homevideos":"other"]}
function vb4pref(Lb){var P=(Lb&&vb4store()[Lb.id])||{},O=vb4opts(Lb),k=O.filter(function(o){return o[0]===P.s&&o[1]===P.o})[0]||O[0];
 return{v:vb4fc(Lb)&&P.v==="folders"?"folders":"all",s:k[0],o:k[1],k:k}}
/* 改这个库的显示方式 / 排序；quiet：只记下来（恢复地址时用），不重画 */
function vb4set(Lb,patch,quiet){var A=vb4store(),cur=vb4pref(Lb),n={v:patch.v||cur.v,s:patch.s||cur.s,o:patch.o||cur.o};A[Lb.id]=n;try{localStorage.setItem(VB4K,JSON.stringify(A))}catch(_){}
 if(quiet)return;if(n.v!==cur.v)S.vpath[Lb.id]=[];
 if(window.API&&API.live){var pre="vl|"+lmuid()+"|"+Lb.id+"|";Object.keys(LMS).forEach(function(k){if(k.indexOf(pre)===0)delete LMS[k]})}   /* 新的一套参数：从第一页取，不沿用旧游标 */
 draw();var m=$("view");if(m)m.scrollTop=0;if(typeof rsync==="function")rsync()}
function vb4num(n){try{return new Intl.NumberFormat(LOC()).format(n)}catch(_){return String(n)}}
/* 网格上方的一行：左边条数，右边下拉按钮（当前排序 + 箭头；文件夹视图时图标换成文件夹） */
function vb4bar(Lb,n){var P=vb4pref(Lb);
 return'<div class="vb4bar"><span class="vb4ct">'+(n!=null?t("video.lib.count",{n:vb4num(n)}):"")+'</span>'+(vb4fc(Lb)?vsw({id:"vb4v",label:t("pj.view"),options:[{id:"all",label:t("video.lib.view.all"),icon:IC.vb4grid},{id:"folders",label:t("video.lib.view.folders"),icon:IC.vb4fold}],value:P.v,fit:".vb4bar",on:function(v){var L=mlib(Lb.id);if(L)vb4set(L,{v:v})}}):"")+'<button type="button" class="glass cap txt press vb4btn" data-icon data-vb4m="'+mdesc(Lb.id)+'" data-chm="1" aria-haspopup="menu" aria-expanded="false" aria-label="'+mdesc(t("posts.flt.sort")+": "+t(P.k[2]))+'">'+IC.vb4sort+"<span>"+t(P.k[2])+"</span>"+IC.vb4down+"</button></div>"}
function vb4menu(Lb,b){var P=vb4pref(Lb),h="";
 /* T-314：显示方式（全部／文件夹）拆到库条右侧的视图切换 .dq-vs，这个菜单只剩排序 */
 h+=vb4opts(Lb).map(function(o,j){return mrow('role="menuitemradio" data-vb4s="'+j+'" aria-checked="'+(o===P.k)+'"',IC[o[3]],t(o[2]))}).join("");
 chmenu(h,b,{k:"vb4",mid:Lb.id,gap:6});b.setAttribute("aria-expanded","true")}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-vb4m],[data-vb4v],[data-vb4s],[data-rcretry]");if(!b)return;e.stopPropagation();e.preventDefault();
 if(b.dataset.rcretry){Object.keys(RC.s).forEach(function(k){if(RC.s[k].st==="err")delete RC.s[k]});draw(true);return}   /* 推荐行「暂时取不到」的重试 */
 var M=$("chm");
 if(b.dataset.vb4m!=null){if(M&&!M.hidden&&M.dataset.k==="vb4"){chmenu();b.setAttribute("aria-expanded","false");return}var Lb=mlib(b.dataset.vb4m);if(Lb)vb4menu(Lb,b);return}
 var L2=mlib(M&&M.dataset.mid);chmenu();if(!L2)return;
 if(b.dataset.vb4v)vb4set(L2,{v:b.dataset.vb4v});else{var o=vb4opts(L2)[+b.dataset.vb4s];if(o)vb4set(L2,{s:o[0],o:o[1]})}},true);
/* ---- 卡片 ---- */
function vb4date(s){var d=s?new Date(s):null;return d&&!isNaN(d)?fdate(d,{year:"numeric",month:"short",day:"numeric"}):""}
function vb4ph(kind,title,year){return'<span class="vb4pt" data-slot="c">'+(kind==="series"?IC.vb4tv:kind==="movie"?IC.vb4film:IC.vb4vid)+"<b>"+imesc(title||"")+"</b>"+(year?"<small>"+imesc(String(year))+"</small>":"")+"</span>"}
function vb4badge(ser,left,played){if(!meU())return"";if(ser&&left>0&&!played)return'<s class="vb4bd" data-slot="tr" aria-hidden="true">'+left+"</s>";if(played)return'<s class="vb4ok" data-slot="tr" data-round aria-hidden="true">'+IC.vb4chk+"</s>";return""}
function vb4sub(kind,year,left,played,taken,sec){var me=!!meU();if(kind==="series")return me&&played?t("video.lib.done"):me&&left>0?t("video.lib.left",{n:left}):year?String(year):"";
 if(kind==="movie")return year?String(year):"";return vb4date(taken)||(sec?fmt(sec):"")}
function vb4aria(title,kind,left,played){var a=[title||""];if(meU()){if(kind==="series"&&left>0&&!played)a.push(t("video.lib.left",{n:left}));else if(played)a.push(kind==="series"?t("video.lib.done"):t("video.flt.watched"))}return a.join(", ")}
/* 真实模式：竖版海报墙的一格。movie / series：poster，没有就用 thumb 裁成竖版，再没有就占位；video / episode：横图居中 + 模糊铺底 */
function vb4art(x,land,title){
 var u=land?x.thumb||x.poster:x.poster||x.thumb;
 if(!u)return '<i class="lz vb4ph">'+vov(vb4ph(x.kind,title,x.year));
 if(!land)return '<i class="lz">'+lvim(u,140);
 var url=mdesc(lvurl(u,240));
 return '<i class="lz vb4ls">'+vov('<img class="vb4bg" data-slot="fill" alt="" decoding="async" data-src="'+url+'"><span data-slot="c"><img class="vb4fg" alt="" decoding="async" data-src="'+url+'"></span>')}
function vb4po(x){if(x.kind!=="movie"&&x.kind!=="series"&&x.kind!=="video")return lvpo(x);
 var ser=x.kind==="series",land=x.kind==="video";
 return'<div class="po vb4p'+lvon(x)+'" data-it="'+mdesc(x.id)+'" data-kind="'+lvkind(x)+'" aria-label="'+mdesc(vb4aria(x.title,x.kind,x.unplayedCount,x.played))+'">'+vb4art(x,land,x.title)+vov(vb4badge(ser,x.unplayedCount,x.played)+(land?lvdur(x):"")+(x.played?"":lvprog(x)))+"</i><b>"+imesc(x.title)+"</b><small>"+vb4sub(x.kind,x.year,x.unplayedCount,x.played,x.takenAt,x.durationSec)+"</small></div>"}
/* Only the artwork changes shape on the mixed Latest shelf. Keep the home card's labels and progress. */
function vb4latestpo(x){
 var title=x.kind==="episode"&&x.seriesName?x.seriesName:x.title,land=!x.poster;
 var url=x.poster||x.thumb,art=url?'<i class="lz">'+lvim(url,land?320:120):'<i class="lz vb4ph">'+vov(vb4ph(x.kind,title,x.year));
 return '<div class="po vb4p'+(land?' latest-wide':'')+lvon(x)+'"'+(land?' data-item="xl"':'')+' data-it="'+mdesc(x.id)+'" data-kind="'+lvkind(x)+'" aria-label="'+mdesc(title)+'">'+art+vov(vb4badge(x.kind==="series",x.unplayedCount,x.played)+lvdur(x)+lvprog(x))+'</i><b>'+imesc(title)+'</b><small>'+lvsub(x)+'</small></div>'}
/* 真实模式：方块网格的一格（同照片模块的格子：thumb 居中裁成正方形，角上时长） */
function vb4sq(x){var u=x.thumb||x.poster;return'<i class="lz vb4q'+(S.sel[x.id]?" on":"")+(u?"":" vb4noi")+'" data-icon data-it="'+mdesc(x.id)+'" data-kind="'+lvkind(x)+'" aria-label="'+mdesc(x.title||"")+'">'+(u?'<img alt="" decoding="async" data-src="'+mdesc(lvurl(u,200))+'">':IC.vb4vid)+vov(vdurs(x.durationSec)+lvprog(x))+"</i>"}
/* ---- 真实模式：库页（取代原来的 lvlib，原函数改名 lvlib0 留着） ---- */
function lvlib(Lb){if(!Lb)return lmempty(IC.film,"video.lib.empty");var P=vb4pref(Lb),fm=P.v==="folders",Pp=fm?lvpath(Lb):[],pid=Pp.length?Pp[Pp.length-1]:null,sq=Lb.ty==="homevideos";
 var L=lsget("vl|"+lmuid()+"|"+Lb.id+"|"+(fm?"f":"a")+"|"+P.s+"|"+P.o+"|"+(pid||""),function(cur){var o={view:fm?"folders":"all",sort:P.s,order:P.o,limit:100,cursor:cur};if(fm&&pid)o.parentId=pid;return API.videos.library(Lb.id,o)});
 LMcur.push(L.key);LMpri=L;lsload(L,false);
 var ex=L.extra||{},bar=vb4bar(Lb,ex.total!=null?ex.total:null),cr="";
 if(Pp.length){cr='<nav class="crumb" aria-label="'+t("photos.path")+'"><button data-vpath="0">'+imesc(Lb.n)+"</button>"+Pp.map(function(id,j){var nm=LVN[id];if(nm==null){LVN[id]="…";API.videos.item(id).then(function(d){LVN[id]=d.title||"…";if(S.g===1)draw(true)},noop)}
   return"<span>›</span>"+(j===Pp.length-1?"<b>"+imesc(LVN[id])+"</b>":'<button data-vpath="'+(j+1)+'">'+imesc(LVN[id])+"</button>")}).join("")+"</nav>"}
 if(!L.items.length){if(L.err)return bar+cr+lmerrbox(L);if(L.busy||!L.started)return bar+cr+lmwait();return bar+cr+lmempty(fm&&Pp.length?IC.folder:IC.film,fm&&Pp.length?"photos.emptyFolder":"video.lib.empty")}
 var fd=[],its=[];L.items.forEach(function(x){(x.kind==="folder"?fd:its).push(x)});if(!fd.length)its=L.items;L.parts=[fd,its];   /* 没有文件夹时直接用 L.items：翻页只补格子，不整页重画 */
 return bar+cr+(fd.length?'<div class="albs">'+fd.map(lvfold).join("")+"</div>":"")+(its.length?(sq?wv({items:its,cls:"grid vb4g",sq:1,cell:vb4sq}):wv({items:its,cls:"pgrid vb4w",cell:vb4po})):"")+lmfoot(L)}
/* ---- 演示模式 ---- */
var VB4NOI={h15:1,m14:1};   /* 演示：这两条当作「Emby 里没有图」，看占位的样子 */
function vb4md(id){var c0=id.charAt(0),n=+id.slice(1),me=!!meU();
 if(c0==="m"){var m=MOV[n];return{kind:"movie",title:m.t,year:m.y,date:+new Date(m.y,n%12,1+n%27),added:+new Date(2025,(n*5)%12,1+(n*7)%27),rating:m.cr||null,played:me&&!!V.seen[id]}}
 if(c0==="s"){var s=SER[n],all=0,seen=0;s.seas.forEach(function(_,i){eps(id,i).forEach(function(e){all++;if(V.seen[e])seen++})});var y=parseInt(s.y,10)||null;
  return{kind:"series",title:s.t,year:y,date:y?+new Date(y,3,1):null,added:+new Date(2025,(n*4+2)%12,3+n*5),rating:7.2+n*.4,left:all-seen,played:me&&all>0&&seen===all}}
 var k=clip(id);return{kind:"video",title:k.name,year:k.at.getFullYear(),date:+k.at,added:+new Date(2026,0,4+(n*7)%24,9),rating:null,sec:k.sec,played:me&&!!V.seen[id]}}
function vb4key(M,s,home){if(s==="name")return M.title;if(s==="added")return M.added;if(s==="rating")return M.rating;return home||M.kind!=="video"?M.date:null}   /* 混合库里没有上映日期的视频：排最后（降序） */
function vb4sortd(ids,P,home){var dir=P.o==="asc"?1:-1,M={};ids.forEach(function(id){M[id]=vb4md(id)});
 return ids.slice().sort(function(a,b){var ka=vb4key(M[a],P.s,home),kb=vb4key(M[b],P.s,home),nm=String(M[a].title).localeCompare(String(M[b].title),LOC());
  if(P.s==="name")return dir*nm;if(ka==null&&kb==null)return nm;if(ka==null)return dir<0?1:-1;if(kb==null)return dir<0?-1:1;return dir*(ka-kb)||nm})}
function vb4dpo(id,latest){var c0=id.charAt(0),M=vb4md(id),land=M.kind==="video",cl,im="",pr=c0==="s"||M.played?0:prog(id);
 var wide=latest===true&&(land||VB4NOI[id]);
 if(VB4NOI[id]){cl="vb4ph";im=vov(vb4ph(M.kind,M.title,M.year))}else if(land&&!wide){cl="vb4ls";im=vov('<span class="vb4bg '+c(vci(id))+'" data-slot="fill"></span><span data-slot="c"><span class="vb4fg '+c(vci(id))+'"></span></span>')}else cl=c(vci(id));
 return'<div class="po vb4p'+(wide?' latest-wide':'')+(S.sel[id]?" on":"")+'"'+(wide?' data-item="xl"':'')+' data-it="'+id+'" data-kind="'+(c0==="s"?"series":"video")+'" aria-label="'+mdesc(vb4aria(M.title,M.kind,M.left,M.played))+'"><i class="'+cl+'">'+im+vov(vb4badge(M.kind==="series",M.left,M.played)+(land?vdurs(M.sec):"")+vbar(pr))+"</i><b>"+imesc(M.title)+"</b><small>"+vb4sub(M.kind,M.year,M.left,M.played,M.date,M.sec)+"</small></div>"}
function vb4dsq(id){var M=vb4md(id),pr=M.played?0:prog(id);return'<i class="'+c(vci(id))+' vb4q'+(S.sel[id]?" on":"")+'" data-it="'+id+'" data-kind="video" aria-label="'+mdesc(M.title)+'">'+vov(vdurs(M.sec)+vbar(pr))+"</i>"}
function vb4demo(L,hit,none){if(!L||!LIBC[L.id]&&L.id!=="l1")return null;var C=LIBC[L.id]||{},P=vb4pref(L),home=L.ty==="homevideos",cr="",fd=[],ids;
 if(P.v==="folders"){var nd=vnode(L),Pp=S.vpath[L.id];
  if(Pp.length)cr='<nav class="crumb" aria-label="'+t("photos.path")+'"><button data-vpath="0">'+imesc(L.n)+"</button>"+Pp.map(function(x,j){return"<span>›</span>"+(j===Pp.length-1?"<b>"+imesc(x)+"</b>":'<button data-vpath="'+(j+1)+'">'+imesc(x)+"</button>")}).join("")+"</nav>";
  fd=nd.d.filter(function(x){return hit(x.n)});ids=nd.it.slice()}
 else ids=C.it?C.it.slice():vflat(L);
 ids=vb4sortd(ids.filter(function(id){return!S.gone[id]&&hit(vtitle(id))}),P,home);
 var bar=vb4bar(L,ids.length+fd.length);if(!fd.length&&!ids.length)return bar+cr+none();
 var fh=fd.map(function(x){var cv=x.all.filter(function(id){return!S.gone[id]}).slice(0,4);
   return'<div class="alb" data-valb="'+imesc(x.n)+'"><div class="cov n'+cv.length+'">'+cv.map(function(id){return'<i class="'+c(vci(id))+'"></i>'}).join("")+"</div><b>"+imesc(x.n)+"</b></div>"}).join("");
 return bar+cr+(fh?'<div class="albs">'+fh+"</div>":"")+(ids.length?(home?'<div class="grid vb4g">'+ids.map(vb4dsq).join("")+"</div>":'<div class="pgrid vb4w">'+ids.map(vb4dpo).join("")+"</div>"):"")}
/* ---- 推荐行：后端说「暂时取不到」（502 / 403 等）时显示这一行的标题 + 一句说明 + 重试，不拿旧的条目凑 ---- */
function rcna(sf){return'<h2 class="rowh" data-rch="'+sf+'">'+t("video.reco.row."+sf)+'</h2><div class="rcna" data-rcna="'+sf+'"><span>'+t("video.reco.unavail")+'</span><button type="button" class="glass cap txt press" data-rcretry="1">'+t("common.retry")+"</button></div>"}
/*@@seg:card*/
/* ---- cards (same markup in demo and real mode; demo thumbnails are the colour classes) ---- */
function rcci(x){if(x.id.charAt(0)==="e")try{return vitem(x.id).ci}catch(_){return 0}try{return vci(x.id)}catch(_){return 0}}
function rccard(x,sf){var ep=x.kind==="episode",ttl=ep&&x.seriesName?x.seriesName:x.title,
  sub=ep?(x.season!=null&&x.episode!=null?t("video.seasonEp",{s:x.season,e:x.episode})+" · ":"")+imesc(x.title||""):x.year?String(x.year):"",
  im=API.live?'<i class="lz">'+lvim(x.thumb||x.poster,240):'<i class="'+c(rcci(x))+'">',
  dur=(x.kind==="video"||ep)&&x.durationSec?vdur(x.durationSec):"",pr=x.progress&&!x.played?'<u style="width:'+Math.round(x.progress*100)+'%"></u>':"",rs=rcwhy1(x);
 return'<div class="cw rcw'+(S.sel[x.id]?" on":"")+'" data-it="'+mdesc(x.id)+'" data-kind="'+(x.kind==="series"?"series":"video")+'" data-rc="'+mdesc(sf)+'">'+im+dur+pr+"</i><b>"+imesc(ttl||"")+"</b><small>"+sub+"</small>"+
  (rs?'<small class="rcy">'+rs+"</small>":"")+'<button type="button" class="rcm" data-rcm="'+mdesc(x.id)+'" data-rcf="'+mdesc(sf)+'" aria-haspopup="menu" aria-label="'+t("common.more")+'">'+IC.more+"</button></div>"}
function rcskel(sf){var cd='<div class="cw"><i></i><b></b><small></small></div>';return'<h2 class="rowh">'+t("video.reco.row."+sf)+'</h2><div class="hrow rcr rcsk" data-c="ScrollView" data-axis="horizontal" data-bleed="host" aria-busy="true">'+cd+cd+cd+"</div>"}
/*@@seg:vdemo*/
/* 演示模式的视频内容（原在 content() 里的 if(g===1) 一段，T-411 抽出；content() 只留一行调用）。参数：k＝视频里第几栏，q＝搜索词，hit／none＝content() 的匹配函数和空状态 */
function vdemo(k,q,hit,none){var h="";   /* 视频：分栏就是管理员激活的 Emby 库（按管理员排的顺序）。电影直接进播放页；剧集先进剧集页（季 → 集）；混合内容、家庭视频按文件夹进 */
  var kid=NAV[1].kids[k],kk=kid[1],act=mvlibs(),alive=function(id){return!S.gone[id]&&hit(vtitle(id))},
   row=function(tt,inner){return inner?'<h2 class="rowh">'+tt+'</h2><div class="hrow" data-c="ScrollView" data-axis="horizontal" data-bleed="host">'+inner+"</div>":""};
  if(kk==="lib")return vlibpage(mlib(kid[3]),hit,none);
  if(kk==="star"&&!q){var cont=meU()?Object.keys(V.pos).filter(function(id){return V.pos[id]>1&&!S.gone[id]&&vact(id)}).slice(0,6):[];
   h=row(vhall(t("video.continue")),cont.map(function(id){var it=vitem(id);return'<div class="cw" data-it="'+id+'" data-kind="video"><i class="'+c(it.ci)+'">'+vov(vbar(prog(id)))+'</i><b>'+(it.ser?it.by:it.title)+"</b><small>"+(it.ser?t("video.seasonEp",{s:it.sea+1,e:it.ep+1})+" · ":"")+t("video.watchedTo",{t:fmt(V.pos[id])})+"</small></div>"}).join(""));
   h+=rcrows(cont.length>0);
   if(act.length===1){var L1=act[0],ids1=vflat(L1).filter(function(id){return!S.gone[id]}).reverse();   /* 只有一个库：不分栏，整页竖向滚动的大卡片（最近更新在前）；宽屏自动多列 */
    return h+'<h2 class="rowh">'+'<span class="rowt">'+t("videos.latestIn",{name:imesc(L1.n)})+'</span><button class="rowb rowall" data-golib="'+L1.id+'">'+t("common.all")+"</button></h2>"+'<div class="vlist">'+ids1.map(vbig).join("")+"</div>"}
   act.forEach(function(L){var ids=vflat(L).filter(function(id){return!S.gone[id]&&!rcgwatched(id)}).reverse().slice(0,10),po=L.ty==="movies"||L.ty==="tvshows";   /* 最新 · 库名：混合库横竖混排；电影、剧集竖版，家庭视频横版 */
    h+=row('<span class="rowt">'+t("videos.latestIn",{name:imesc(L.n)})+'</span><button class="rowb rowall" data-golib="'+L.id+'">'+t("common.all")+"</button>",ids.map(function(id){return L.ty==="mixed"?vb4dpo(id,true):(po?vpo(id):vcw(id))}).join(""))});
   return h}
  var pool=[];act.forEach(function(L){pool=pool.concat(vflat(L))});
  if(kk==="heart"){var F=pool.filter(function(id){return S.fav[id]&&alive(id)});   /* 收藏：各库的收藏混在一起 */
   return F.length?'<div class="pcards">'+F.map(vpc).join("")+"</div>":q?none():'<div class="empty">'+IC.heart+"<b>"+t("common.noFav")+"</b><span>"+t("video.favEmpty")+"</span></div>"}
  if(kk==="filter"){var CC=[["all",t("common.all")]].concat(act.map(function(L){return["lib:"+L.id,imesc(L.n)]}),meU()?[["unf",t("video.flt.unfinished")],["seen",t("video.flt.watched")]]:[]);   /* 「类型」换成了库 */
   if(!CC.some(function(x){return x[0]===S.chip}))S.chip="all";
   h='<div class="chips">'+scope({id:"vchip",aria:t("common.filter"),opts:CC.map(function(x){return{k:{"data-chip":x[0]},t:x[1],on:x[0]===S.chip}})})+"</div>";
   if(S.chip.slice(0,4)==="lib:")pool=vflat(mlib(S.chip.slice(4)));else if(S.chip==="unf")pool=pool.filter(vstarted);else if(S.chip==="seen")pool=pool.filter(function(id){return V.seen[id]})}
  var out=pool.filter(alive).map(vpc).join("");                                     /* 推荐页带搜索词：在所有激活的库里找 */
  return h+(out?'<div class="pcards">'+out+"</div>":none())}
