/* photo-search.js —— NWEB 地图与搜索：照片搜索（页头搜索胶囊、搜索筛选面板 b59、结果格） 的页面代码。
   从 nweb.tpl.html 原样抽出（T-411 第一步，产物逐字节不变）；构建时 pages_inline.py 按模板里的 PAGE 占位（文件名#段名）原位换回。
   结构树：~/DigitaqAgent/kit-staging/handover/sdk-round-1206/NWEB-地图与搜索/结构树.md */
/*@@seg:search*/
/* ================= b58 (FI3, 2026-11-17): Photos search page (member side) =================
   Contract: nweb-backend/docs/13 section 6.5 (POST /api/photos/search, mode smart | filename | description | ocr, filters, cursor), 12 section 6.1-6.3.
   Entry: the magnifier in the Photos header (b54 opens PHX.open("search") when features.search.text || .smart); this block registers PHX.view("search", {open}).
   Page: one pushed #ov page (same shell as the other pages -> back button, Esc, b36 right-swipe). Header = back | query pill | select | filters (b59).
         The query box sits in the fixed header; nothing below it changes height when the keyboard comes or goes.
   States PHS.st: idle (recent searches + quick filters) | load | ok (grid + footer) | empty | err. Every search bumps PHS.gen; late answers of an older search are dropped.
   Results: the same square cells as the timeline grid (class "grid", lpcell look, lpbadge, vdur); NOT the windowed #view grid (it is bound to #view scrolling), a paged grid inside the page's own scroller instead.
   Viewer: the existing live viewer (PV.lv = {items}); closing it redraws this page from PHS (OV.after) at the same scroll position. More pages load while swiping near the end.
   Selection: long-press (or the header button) -> the cells get the same check circles as the shell's select mode, own bar at the bottom (favorite / all / done). Only the member's own items are favorited ("mine").
   Recent searches: localStorage "nweb-phs-recent" = {memberId: [{q, m}]}, newest first, 12 at most, saved on Enter, when a result is opened and when the page is closed.
   Demo backend (?photosbackend=immich): PXD.search / PXD.suggest are replaced below by versions that honour every filter (kind, fav, date range, place, camera, album) and the four modes.
                 ?phs=nosmart -> smart search answers 409 feature_unavailable (tests the fallback).  PHS.errNext=true -> the next search fails once (tests the error state). */
IC.phsl={{I:sliders-horizontal}};IC.phcam={{I:camera}};IC.phpin={{I:map-pin}};IC.phcal={{I:calendar}};IC.phclk={{I:clock}};
var PHS={q:"",mode:null,f:{},items:[],seen:{},next:null,busy:false,err:null,gen:0,st:"idle",sel:null,smartOff:false,sc:0,tm:0,uid:null,sig:"",lp:null,nc:0,df:{},errNext:false,dr:null,sug:{},albums:null,fresh:false};
function phsF(){return PHX.feat().search}
function phsModes(){var F=phsF(),m=[];if(F.smart&&!PHS.smartOff)m.push("smart");if(F.text){m.push("filename","description");if(F.ocr)m.push("ocr")}return m}
function phsFg(g){var a=phsF().filters;return Array.isArray(a)&&a.indexOf(g)>=0}
function phsAnyF(){return["kind","fav","date","place","camera","album","people","tags"].some(phsFg)}
function phsMode(){var m=phsModes();if(m.indexOf(PHS.mode)<0)PHS.mode=m[0]||null;return PHS.mode}
function phsGroups(){var f=PHS.f,g=[];if(f.kind)g.push("kind");if(f.fav)g.push("fav");if(f.from||f.to)g.push("date");if(f.country||f.state||f.city)g.push("place");if(f.make||f.model||f.lens)g.push("camera");if(f.albumId||f.notInAlbum)g.push("album");for(const key of ["people","tags"])if(f[key]?.length)g.push(key);return g}
function phsHasQ(){return!!PHS.q.trim()&&!!phsMode()}
function phsIdle(){return!phsHasQ()&&!phsGroups().length}
function phsReset(){PHS.q="";PHS.f={};PHS.items=[];PHS.seen={};PHS.next=null;PHS.err=null;PHS.busy=false;PHS.gen++;PHS.st="idle";PHS.sel=null;PHS.sig="";PHS.sc=0;PHS.dr=null;PHS.sug={};PHS.albums=null;clearTimeout(PHS.tm);var u=meU();PHS.uid=u?u.id:null}
/* request body (13 section 6.5): no q = filters only */
function phsD(s,end){var m=/^(\d{4})-(\d\d)-(\d\d)$/.exec(s||"");if(!m)return undefined;return new Date(+m[1],+m[2]-1,+m[3],end?23:0,end?59:0,end?59:0,end?999:0).toISOString()}
function phsBody(cur){var f=PHS.f,F={},o;if(f.kind)F.kind=f.kind;if(f.fav)F.fav=true;var a=phsD(f.from),b=phsD(f.to,1);if(a)F.takenAfter=a;if(b)F.takenBefore=b;
 ["country","state","city","make","model","lens"].forEach(function(k){if(f[k])F[k]=f[k]});if(f.albumId)F.albumIds=[f.albumId];if(f.notInAlbum)F.notInAlbum=true;
 if(f.people?.length)F.personIds=f.people.map(item=>item.id);
 if(f.tags?.length)F.tagIds=f.tags.map(item=>item.id);
 o={filters:F,limit:100};if(phsHasQ()){o.q=PHS.q.trim();o.mode=phsMode()}if(cur)o.cursor=cur;return o}
/* ---- recent searches (local, per member) ---- */
function phsRU(){var u=meU();return u?u.id:"-"}
function phsRecent(){try{var o=JSON.parse(localStorage.getItem("nweb-phs-recent")||"{}"),a=o&&o[phsRU()];return Array.isArray(a)?a.filter(function(r){return r&&typeof r.q==="string"&&r.q}):[]}catch(_){return[]}}
function phsRSave(a){try{var o=JSON.parse(localStorage.getItem("nweb-phs-recent")||"{}");if(!o||typeof o!=="object")o={};if(a.length)o[phsRU()]=a.slice(0,12);else delete o[phsRU()];localStorage.setItem("nweb-phs-recent",JSON.stringify(o))}catch(_){}}
function phsSaveRecent(){var q=PHS.q.trim(),m=phsMode();if(!q||!m)return;var a=phsRecent().filter(function(r){return r.q!==q||r.m!==m});a.unshift({q:q,m:m});phsRSave(a)}
/* ---- page ---- */
function phsOpen(restore){var u=meU();if(!u)return;
 if(!restore||PHS.uid!==u.id)phsReset();
 OV.f=function(){phsOpen(true)};PHS.fresh=!restore;
 /* T-411：S1 NavigationStack＋Toolbar（返回 leading、搜索胶囊 principal、选择／筛选 trailing）；S2 ScrollView（近底续载 data-load-more）；S4 多选条是滚动区里最后一个子项的 SafeAreaInset，选择时才挂上；位置、滚动区高度、底边距全由素材库容器给 */
 var n=phsGroups().length,hdr='<div class="ptop phsh" data-c="Toolbar"><button class="glass round press" data-placement="leading" data-shut="1" aria-label="'+t("common.back")+'">'+IC.back+"</button>"+
  '<form class="glass cap phsf" data-placement="principal" data-icon id="phsform" role="search" action="javascript:void(0)">'+IC.find+'<input id="phsq" type="search" enterkeyhint="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="'+t("common.search")+'" placeholder="'+imesc(t("phs.ph"))+'" value="'+imesc(PHS.q)+'"><button type="button" class="phsc" data-icon data-phsc="1" aria-label="'+t("common.clear")+'" hidden>'+IC.x+"</button></form>"+
  '<button class="glass round press" data-placement="trailing" data-phssel="1" aria-pressed="false" aria-label="'+t("sel.title")+'" hidden>'+IC.chk+"</button>"+
  (phsAnyF()?'<button class="glass round press" data-placement="trailing" data-phsfb="1" aria-haspopup="dialog" aria-label="'+t("phs.filters")+'">'+IC.phsl+'<span data-c="Overlay" data-align="fill"><b class="phsbd" data-slot="tr" hidden>0</b></span></button>':"")+"</div>";
 ov('<section class="pg phxpg phsr" id="phxpg" data-phxpg="search" role="dialog" aria-modal="true" aria-label="'+t("common.search")+'"><div class="phsns" data-c="NavigationStack" data-covers="tabbar">'+hdr+'<div class="phss" id="phss" data-c="ScrollView" data-load-more="900"><div class="phsmeta" id="phsmeta"></div><div class="phsx" id="phsx" aria-live="polite"></div></div></div></section>');
 phsMeta();phsMain();phsBar();phsHdr();
 if(restore){var m=$("phss");if(m)m.scrollTop=PHS.sc||0}
 else setTimeout(function(){var q=$("phsq");if(q&&!PHS.q)q.focus({preventScroll:true})},280)}
PHX.view("search",{open:function(){phsOpen(false)},render:function(el){phsOpen(false)}});
function phsHdr(){var p=$("phxpg");if(!p||!p.classList.contains("phsr"))return;var q=$("phsq"),c=p.querySelector(".phsc"),sb=p.querySelector("[data-phssel]"),fb=p.querySelector("[data-phsfb]"),n=phsGroups().length;
 if(c)c.hidden=!(q&&q.value);if(sb){sb.hidden=PHS.st!=="ok";sb.setAttribute("aria-pressed",!!PHS.sel)}
 if(fb){var bd=fb.querySelector(".phsbd");if(bd){bd.hidden=!n;bd.textContent=n}fb.setAttribute("aria-label",t("phs.filters")+(n?" ("+n+")":""))}
 p.classList.toggle("phsel",!!PHS.sel)}
/* mode switch, fallback note, active filter chips */
function phsMeta(){var el=$("phsmeta");if(!el)return;var M=phsModes(),h="";
 if(M.length>1)h+=scope({id:"phsm",cls:"phsseg",aria:t("phs.mode"),opts:M.map(function(m){return{k:{"data-phsmode":m},t:t("phs.mode."+m),on:m===phsMode()}})});
 if(!phsF().smart||PHS.smartOff)h+='<p class="phsnote" role="note">'+t("phs.smartOff")+"</p>";
 if(typeof phsChips==="function")h+=phsChips();
 el.innerHTML=h;el.hidden=!h}
/* ---- the body of the page ---- */
function phsQuick(){var f=PHS.f,Q=[];if(phsFg("kind"))Q.push(["photo",t("phs.f.photos")],["video",t("phs.f.videos")]);if(phsFg("fav"))Q.push(["fav",t("common.favorites")]);if(phsFg("date"))Q.push(["30d",t("phs.quick.30d")],["year",t("phs.quick.year")]);
 return Q.length?'<div class="chips phsqk" data-c="ScrollView" data-axis="horizontal" role="group" aria-label="'+t("phs.filters")+'">'+Q.map(function(x){return'<button type="button" data-hit data-phsqk="'+x[0]+'">'+x[1]+"</button>"}).join("")+"</div>":""}
function phsIdleH(){var R2=phsRecent(),h='<div class="phsi">'+phsQuick();
 if(R2.length)h+='<div class="phsrh"><b>'+t("phs.recent")+'</b><button type="button" data-phsrc="1">'+t("phs.recentClear")+'</button></div><div class="grp phsrl">'+R2.map(function(r,i){return'<div class="li phsrw" role="button" tabindex="0" data-phsr="'+i+'"><i aria-hidden="true" data-icon>'+IC.phclk+"</i><span>"+imesc(r.q)+"</span>"+(phsModes().indexOf(r.m)>0?"<small>"+t("phs.mode."+r.m)+"</small>":"")+'<button type="button" data-icon data-phsrm="'+i+'" aria-label="'+imesc(t("phs.recentRm",{q:r.q}))+'">'+IC.x+"</button></div>"}).join("")+"</div>";
 else h+='<div class="empty phsh0">'+IC.find+"<b>"+t("phs.hint.title")+"</b><span>"+t(phsF().smart&&!PHS.smartOff?"phs.hint.smart":"phs.hint.text")+"</span></div>";
 return h+"</div>"}
function phsLab(it){return t(it.kind==="video"?"phs.aria.video":"phs.aria.photo",{d:it.takenAt&&!isNaN(Date.parse(it.takenAt))?fdate(Date.parse(it.takenAt),{dateStyle:"medium"}):""})}
/* S3 选中圈：Overlay 槽 br（选择模式下才显示），圆＋对勾是一张 svg */
var PHSCK='<s data-c="Overlay" data-align="fill" class="phsck"><span data-slot="br"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11.25"/><path d="M6 12.5l4 4 8-9" transform="translate(4.9 4.9) scale(.593)"/></svg></span></s>';
function phsCell(it,i){var v=it.kind==="video",on=PHS.sel&&PHS.sel[it.id];
 return'<i class="lz'+(!it.thumb&&it._c?" "+it._c:"")+(on?" on":"")+'" role="button" tabindex="0" data-phsi="'+i+'"'+(v?' data-v="1"':"")+' aria-label="'+imesc(phsLab(it))+'">'+(it.thumb?'<img alt="" decoding="async" loading="lazy" src="'+mdesc(it.thumb)+'">':"")+photoGridMarks(it)+PHSCK+"</i>"}
function phsMain(){var el=$("phsx");if(!el)return;var h;
 if(PHS.st==="idle")h=phsIdleH();
 else if(PHS.st==="load")h=lmwait();
 else if(PHS.st==="err")h='<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(PHS.err)+'</span><button class="glass cap txt press" data-phsretry="1">'+t("common.retry")+"</button></div>";
 else if(PHS.st==="empty")h='<div class="empty">'+IC.find+"<b>"+t("common.noResults")+"</b><span>"+t("phs.empty.sub")+"</span>"+(phsGroups().length?'<button class="glass cap txt press" data-phsclrf="1">'+t("phs.clearF")+"</button>":"")+"</div>";
 else h='<div class="grid phsg" id="phsg" data-bleed="inline">'+PHS.items.map(phsCell).join("")+'</div><div class="pmore phsft" id="phsf"></div>';
 el.innerHTML=h;[].forEach.call(el.querySelectorAll(".b110discover>div"),function(d){d.setAttribute("data-c","ScrollView");d.setAttribute("data-axis","horizontal")});phsFoot();phsHdr()}   /* 发现行（人物、地点，b110 加的）也是横向 ScrollView：铺到屏幕两边由容器给 */
/* 近底续载（S3）：ScrollView data-load-more 在离底不到 900px 时派发 dqnearend；加载中／出错／没有更多时写 data-busy／data-done 让它停 */
function phsLoadAttr(){var m=$("phss");if(!m)return;m.toggleAttribute("data-busy",!!(PHS.busy||PHS.err||PHS.st!=="ok"));m.toggleAttribute("data-done",!PHS.next)}
function phsFoot(){phsLoadAttr();var f=$("phsf");if(!f)return;f.innerHTML=PHS.err?"<span>"+errText(PHS.err)+'</span><button class="glass cap txt press" data-phsretry="1">'+t("common.retry")+"</button>":PHS.busy?SPIN:""}
function phsApp(from){var g=$("phsg");if(!g)return;g.insertAdjacentHTML("beforeend",PHS.items.slice(from).map(function(x,j){return phsCell(x,from+j)}).join(""))}
/* ---- run a search / next page ---- */
function phsGo(force){clearTimeout(PHS.tm);var sg=phsIdle()?"":JSON.stringify(phsBody(null));if(!force&&sg===PHS.sig&&PHS.st!=="err")return;PHS.sig=sg;phsRun()}
function phsRun(){PHS.gen++;PHS.items=[];PHS.seen={};PHS.next=null;PHS.err=null;PHS.busy=false;PHS.sel=null;var m=$("phss");if(m)m.scrollTop=0;
 if(phsIdle()){PHS.st="idle";PHS.sig="";phsMain();phsBar();return}
 PHS.st="load";phsMain();phsBar();phsMore(false)}
function phsMore(cur){if(PHS.busy||PHS.st==="idle")return;if(cur&&!PHS.next)return;PHS.busy=true;var g=PHS.gen,body=phsBody(cur?PHS.next:null),first=!PHS.items.length;
 if(!first)phsFoot();
 API.photosx.search(body).then(function(r){if(g!==PHS.gen)return;PHS.busy=false;r=r||{};var from=PHS.items.length;
   (r.items||[]).forEach(function(x){if(!x||PHS.seen[x.id])return;PHS.seen[x.id]=1;PHS.items.push(API.live?lmput(x):x)});PHS.next=r.nextCursor||null;
   if(PHS.st==="load"&&!PHS.items.length&&PHS.next){phsMore(true);return}   /* a page without hits but with more to look at */
   if(PHS.st==="load"){PHS.st=PHS.items.length?"ok":"empty";phsMain();phsBar()}else{phsApp(from);phsFoot()}
   if(PV.lv&&PV.lv.PHS&&PV.lv.items===PHS.items){PV.list=lvidx(PHS.items.length);if($("pv"))lptb(PV.n)}
   },
  function(e){if(g!==PHS.gen)return;PHS.busy=false;
   if(e&&e.code==="feature_unavailable"&&body.mode==="smart"&&!PHS.smartOff){PHS.smartOff=true;PHS.mode=null;phsMode();phsMeta();phsGo(true);return}   /* the server turned machine learning off: fall back to text search */
   PHS.err=e;lmerr(e);if(PHS.st==="load"){PHS.st="err";phsMain();phsBar()}else phsFoot()})}
function phsNear(){if(PHS.st!=="ok"||PHS.err||PHS.busy||!PHS.next)return;phsMore(true)}
document.addEventListener("dqnearend",function(e){if(e.target&&e.target.id==="phss")phsNear()});
document.addEventListener("scroll",function(e){if(e.target&&e.target.id==="phss"){var q=$("phsq");if(q&&document.activeElement===q&&e.target.scrollTop>8)q.blur()}},true);
/* ---- selection ---- */
function phsSelOn(i){PHS.sel=PHS.sel||{};var it=PHS.items[i];if(it)PHS.sel[it.id]=1;phsSelUi()}
function phsSelOff(){PHS.sel=null;phsSelUi()}
function phsSelUi(){var p=$("phxpg");if(p)p.classList.toggle("phsel",!!PHS.sel);[].forEach.call(document.querySelectorAll("#phsg [data-phsi]"),function(c){c.classList.toggle("on",!!(PHS.sel&&PHS.items[+c.dataset.phsi]&&PHS.sel[PHS.items[+c.dataset.phsi].id]))});phsBar();phsHdr()}
function phsTog(i){var it=PHS.items[i];if(!it||!PHS.sel)return;if(PHS.sel[it.id])delete PHS.sel[it.id];else PHS.sel[it.id]=1;var c=document.querySelector('#phsg [data-phsi="'+i+'"]');if(c)c.classList.toggle("on",!!PHS.sel[it.id]);phsBar()}
function phsBar(){var ns=$("phss"),w=$("phsbarw");if(!ns)return;   /* 多选条是滚动区里的最后一个子项（SafeAreaInset edge=bottom，sticky 贴底，内容从它后面穿过） */
 if(!PHS.sel){if(w)w.remove();return}
 if(!w){w=document.createElement("div");w.id="phsbarw";w.setAttribute("data-c","SafeAreaInset");w.setAttribute("data-edge","bottom");w.innerHTML='<div class="glass cap phsbar" id="phsbar" data-icon></div>';ns.appendChild(w);glassUp()}
 var b=$("phsbar"),ids=Object.keys(PHS.sel),n=ids.length,L=PHS.items.filter(function(x){return PHS.sel[x.id]&&x.mine!==false}),un=L.length&&L.every(function(x){return x.fav});
 b.innerHTML='<span class="phsbn" role="status">'+(n?t("sel.count",{n:n}):t("sel.title"))+'</span><button type="button" data-phsbf="1"'+(n?"":" disabled")+">"+IC.heart+"<span>"+t(un?"phs.unfav":"common.favorite")+'</span></button><button type="button" data-phsba="1">'+IC.chk+"<span>"+t(n>=PHS.items.length&&n?"phs.selNone":"phs.selAll")+'</span></button><button type="button" data-phsbd="1">'+IC.x+"<span>"+t("common.done")+"</span></button>"}
function phsSync(it){var i=PHS.items.indexOf(it),c=document.querySelector('#phsg [data-phsi="'+i+'"]');if(!c)return;var b=c.querySelector(".bdw,.tlm");if(b)b.remove();c.insertAdjacentHTML("beforeend",photoGridMarks(it))}
function phsFavGo(){if(photoReadOnly()||!PHS.sel)return;var L=PHS.items.filter(function(x){return PHS.sel[x.id]}),mine=L.filter(function(x){return x.mine!==false}),skip=L.length-mine.length;
 if(!mine.length){toast(t("phs.favNone"));return}
 var v=!mine.every(function(x){return x.fav}),ok=0,bad=0,i=0,run=0,fin=function(){mine.forEach(phsSync);phsSelOff();toast(bad?t("sel.partN",{n:bad}):skip?t("phs.favSkip",{n:ok,m:skip}):t(v?"sel.favedN":"phs.unfavedN",{n:ok}))};
 if(!API.live){mine.forEach(function(x){x.fav=v;PHS.df[x.id]=v});ok=mine.length;fin();return}
 var pump=function(){while(run<4&&i<mine.length){run++;Promise.resolve(lpfav(mine[i++].id,v)).then(function(){ok++},function(){bad++}).then(function(){run--;if(i<mine.length)pump();else if(!run)fin()})}};pump()}
/* ---- viewer ---- */
function phsView(i){phsSaveRecent();var m=$("phss");PHS.sc=m?m.scrollTop:0;PV.lv={items:PHS.items,L:null,PHS:1};OV.after=function(){phsOpen(true)};viewer(i,lvidx(PHS.items.length))}
(function(){var d0=lvdraw;lvdraw=function(){d0();var A=PV.lv;if(A&&A.PHS&&A.items===PHS.items&&PV.n>=A.items.length-5&&PHS.next&&!PHS.err)phsMore(true)}})();
/* demo items have no image files: coloured tiles in the viewer and the thumbnail strip, a made-up detail */
(function(){var li=lvimg;lvimg=function(n){var it=PV.lv&&PV.lv.items[n];if(it&&it._c&&!it.thumb){var v=it.kind==="video";return'<i class="lvi '+it._c+'" style="--a:'+(it.w&&it.h?it.w/it.h:it.ratio||1)+'" data-lvi="'+n+'"'+(v?' data-v="1"':"")+">"+(S.set.bigbadge?lpbadge(it,1):"")+"</i>"}return li(n)};
 var d0=lpdet;lpdet=function(id){var x=!API.live&&PXD.item(id);if(x&&x._c&&typeof pxDDet!=="function")return Promise.resolve(phsDemoDet(x));return d0(id)};   /* b47-merge-fix I: b60 details win */
 var tb=tbmake;tbmake=function(el,arr,cb){if(PV.lv&&PV.lv.PHS&&!API.live&&el&&el.id==="pvtb")arr=arr.map(function(a,j){var x=PV.lv.items[(PV.tlo||0)+j];return x&&x._c&&!x.thumb?["pimg "+x._c,a[1],a[2],""]:a});return tb(el,arr,cb)}})();
document.addEventListener("click",function(e){if(API.live||!PV.lv||!PV.lv.PHS||!e.target.closest)return;var b=e.target.closest("#pvfav");if(!b)return;e.stopPropagation();e.preventDefault();
 var it=PV.lv.items[PV.n];if(!it||it.mine===false)return;it.fav=!it.fav;PHS.df[it.id]=it.fav;b.setAttribute("aria-pressed",!!it.fav);toast(t(it.fav?"common.faved":"common.unfaved"))},true);
/* ---- events ---- */
function phsQk(k){var f=PHS.f,d=new Date(),ds=function(x){return x.getFullYear()+"-"+("0"+(x.getMonth()+1)).slice(-2)+"-"+("0"+x.getDate()).slice(-2)};
 if(k==="photo"||k==="video")f.kind=f.kind===k?undefined:k;else if(k==="fav")f.fav=!f.fav;
 else if(k==="30d"){d.setDate(d.getDate()-30);f.from=ds(d);delete f.to}else if(k==="year"){f.from=d.getFullYear()+"-01-01";delete f.to}
 phsMeta();phsHdr();phsGo()}
function phsInput(){var q=$("phsq");if(!q)return;PHS.q=q.value;phsHdr();clearTimeout(PHS.tm);PHS.tm=setTimeout(function(){phsGo()},380)}
document.addEventListener("input",function(e){if(e.target.id==="phsq")phsInput()});
document.addEventListener("submit",function(e){if(e.target.id!=="phsform")return;e.preventDefault();var q=$("phsq");if(q){PHS.q=q.value;q.blur()}phsSaveRecent();phsGo()});
window.addEventListener("click",function(e){var p=$("phxpg");if(!p||!p.classList.contains("phsr")||!p.contains(e.target))return;if(Date.now()<PHS.nc&&e.target.closest("[data-phsi]")){PHS.nc=0;e.stopPropagation();e.preventDefault();return}
 var T=e.target,b=T.closest("button"),c=T.closest("[data-phsi]"),r;
 if(b&&b.dataset.shut){if(PHS.sel){phsSelOff();e.stopPropagation();return}phsSaveRecent();return}
 var stop=function(){e.stopPropagation();e.preventDefault()};
 if(b&&b.dataset.phsfb){stop();phsFOpen();return}
 if(b&&b.dataset.phssel){stop();if(PHS.sel)phsSelOff();else{PHS.sel={};phsSelUi()}return}
 if(b&&b.dataset.phsc){stop();var q=$("phsq");PHS.q="";if(q){q.value="";q.focus({preventScroll:true})}phsHdr();phsGo();return}
 if(b&&b.dataset.phsmode){stop();PHS.mode=b.dataset.phsmode;phsMeta();if(PHS.q.trim())phsGo();return}
 if(b&&b.dataset.phsx){stop();phsClearG(b.dataset.phsx);return}
 if(b&&b.dataset.phsqk){stop();phsQk(b.dataset.phsqk);return}
 if(b&&b.dataset.phsrm!=null){stop();var a=phsRecent();a.splice(+b.dataset.phsrm,1);phsRSave(a);phsMain();return}
 if(b&&b.dataset.phsrc){stop();phsRSave([]);phsMain();return}
 if(b&&b.dataset.phsretry){stop();PHS.err=null;if(PHS.st==="err")phsRun();else{phsFoot();phsMore(true)}return}
 if(b&&b.dataset.phsclrf){stop();PHS.f={};phsMeta();phsHdr();phsGo();return}
 if(b&&b.dataset.phsbf){stop();phsFavGo();return}
 if(b&&b.dataset.phsba){stop();if(PHS.items.length&&PHS.sel&&Object.keys(PHS.sel).length>=PHS.items.length)PHS.sel={};else{PHS.sel={};PHS.items.forEach(function(x){PHS.sel[x.id]=1})}phsSelUi();return}
 if(b&&b.dataset.phsbd){stop();phsSelOff();return}
 if(r=T.closest("[data-phsr]")){stop();var rr=phsRecent()[+r.dataset.phsr];if(rr){PHS.q=rr.q;if(phsModes().indexOf(rr.m)>=0)PHS.mode=rr.m;var qi=$("phsq");if(qi){qi.value=rr.q;qi.blur()}phsMeta();phsGo(true)}return}
 if(c){stop();var i=+c.dataset.phsi;if(PHS.sel)phsTog(i);else phsView(i)}},true);
document.addEventListener("keydown",function(e){if((e.key==="Enter"||e.key===" ")&&e.target.dataset&&(e.target.dataset.phsi!=null||e.target.dataset.phsr!=null)&&$("phxpg")&&$("phxpg").classList.contains("phsr")){e.preventDefault();e.target.click()}
 if(e.key==="Escape"&&$("phxpg")&&$("phxpg").classList.contains("phsr")&&!$("phfw")&&!$("pv"))phsSaveRecent()},true);
/* long press on a cell -> selection mode. A touch that moves (scroll) or lifts early is an ordinary tap / scroll. No text selection and no iOS callout on the cells (CSS) */
document.addEventListener("pointerdown",function(e){var c=e.target.closest&&e.target.closest("#phsg [data-phsi]");if(!c||e.button>0||PHS.sel)return;var x=e.clientX,y=e.clientY,i=+c.dataset.phsi;clearTimeout(PHS.lp&&PHS.lp.t);
 PHS.lp={x:x,y:y,t:setTimeout(function(){PHS.lp=null;PHS.lpd=1;phsSelOn(i);if(navigator.vibrate)try{navigator.vibrate(8)}catch(_){}},430)}},true);
["pointermove","pointerup","pointercancel"].forEach(function(n){document.addEventListener(n,function(e){if(n!=="pointermove"&&PHS.lpd){PHS.lpd=0;PHS.nc=Date.now()+350}if(!PHS.lp)return;if(n==="pointermove"&&Math.abs(e.clientX-PHS.lp.x)<10&&Math.abs(e.clientY-PHS.lp.y)<10)return;clearTimeout(PHS.lp.t);PHS.lp=null},true)});
document.addEventListener("contextmenu",function(e){if(e.target.closest&&e.target.closest("#phxpg.phsr .phsg"))e.preventDefault()},true);
/* ---- demo backend: the Immich search in the same shapes as 13 section 6.5 ---- */
var PXC=[{mk:"Apple",md:"iPhone 17 Pro",ln:"iPhone 17 Pro back camera 6.86mm f/1.78"},{mk:"Apple",md:"iPhone 15",ln:"iPhone 15 back dual wide camera 5.1mm f/1.6"},{mk:"FUJIFILM",md:"X-T5",ln:"XF 33mm F1.4"},{mk:"SONY",md:"ILCE-7M4",ln:"FE 24-70mm F2.8 GM II"},{mk:"SONY",md:"ILCE-7M4",ln:"FE 50mm F1.2 GM"}],
 PXK=["dog","beach","sunset","food","flower","mountain","night","family","snow","temple"],
 PXP={dog:"a dog",beach:"the beach",sunset:"a sunset",food:"a meal",flower:"flowers",mountain:"mountains",night:"city lights at night",family:"family time",snow:"snow",temple:"a temple"},
 PXCT=["Example City","Example Region","Example Region","Example City","Example City","Example City"],
 PXST={"example-city":"Example City","example-region":"Example Region","example-town":"Example Town","sample-coast":"Sample Coast","sample-valley":"Sample Valley","example-district":"Example District"},
 PXSY={"\u72d7": "dog", "\u72ac": "dog", "\u3044\u306c": "dog", "\u6d77": "beach", "\u30d3\u30fc\u30c1": "beach", "\u6d77\u8fb9": "beach", "\u5915\u9633": "sunset", "\u5915\u65e5": "sunset", "\u593a\u7167": "sunset", "\u7f8e\u98df": "food", "\u6599\u7406": "food", "\u98df": "food", "\u82b1": "flower", "\u82b1\u675f": "flower", "\u5c71": "mountain", "\u591c": "night", "\u591c\u666f": "night", "\u5bb6\u4eba": "family", "\u5bb6\u65cf": "family", "\u96ea": "snow", "\u5bfa": "temple", "\u795e\u793e": "temple"},PXSM={},PXN=0;
function phsCity(x){return x.city?PXCT[phsH("c"+x.id)%PXCT.length]:null}   /* the shell demo data only ever gives Example City / Example City; spread the places so every picker value has hits */
function phsH(s){var x=2166136261;for(var i=0;i<s.length;i++){x^=s.charCodeAt(i);x=Math.imul(x,16777619)}return x>>>0}
function phsMeta2(x){var m=PXSM[x.id];if(m)return m;var h=phsH(x.id),k1=PXK[(h>>>3)%PXK.length],k2=PXK[(h>>>9)%PXK.length],d=PXP[k1];d=d.charAt(0).toUpperCase()+d.slice(1)+(k2!==k1?" and "+PXP[k2]:"");
 m=PXSM[x.id]={cam:PXC[h%PXC.length],k:[k1,k2],file:"IMG_"+(1000+h%9000)+(x.kind==="video"?".MOV":".HEIC"),desc:d};if(++PXN>20000){PXSM={};PXN=0}return m}
function phsKw(q){var o=[];PXK.forEach(function(k){if(q.indexOf(k)>=0)o.push(k)});Object.keys(PXSY).forEach(function(w){if(q.indexOf(w)>=0&&o.indexOf(PXSY[w])<0)o.push(PXSY[w])});return o}
function phsScore(m,kw){return(kw.indexOf(m.k[0])>=0?1:0)+(m.k[1]!==m.k[0]&&kw.indexOf(m.k[1])>=0?1:0)}
function phsHit(x,m,f,q,md,kw,a,z){if(f.kind&&x.kind!==f.kind)return 0;var fv=PHS.df[x.id]!==undefined?PHS.df[x.id]:x.fav;if(f.fav&&!fv)return 0;
 if(a!=null||z!=null){var ts=Date.parse(x.takenAt);if(a!=null&&ts<a)return 0;if(z!=null&&ts>z)return 0}
 var cy=phsCity(x);if(f.country||f.state||f.city){if(!cy)return 0;if(f.city&&cy!==f.city)return 0;if(f.state&&PXST[cy]!==f.state)return 0;if(f.country&&f.country!=="Japan")return 0}
 if(f.make&&m.cam.mk!==f.make||f.model&&m.cam.md!==f.model||f.lens&&m.cam.ln!==f.lens)return 0;
 if(f.albumIds&&f.albumIds.length&&phsH(f.albumIds[0]+x.id)%9!==0)return 0;if(f.notInAlbum&&phsH("any"+x.id)%3===0)return 0;
 if(q){if(md==="smart")return phsScore(m,kw)>0?1:0;if(md==="filename")return m.file.toLowerCase().indexOf(q)>=0?1:0;if(md==="description")return m.desc.toLowerCase().indexOf(q)>=0?1:0}
 return 1}
PXD.search=function(b){b=b||{};var F=phxFeat().search,md=b.mode||(b.q?"smart":null),f=b.filters||{};
 if(md==="smart"&&(!F.smart||PXQ.get("phs")==="nosmart")||md==="ocr"&&!F.ocr||(md==="filename"||md==="description")&&!F.text)throw aerr(409,"feature_unavailable");
 if(PHS.errNext){PHS.errNext=false;throw aerr(502,"immich_unreachable")}
 var q=String(b.q||"").trim().toLowerCase(),kw=md==="smart"&&q?phsKw(q):null,B=PXD.buckets({}).buckets,lim=Math.max(1,Math.min(250,b.limit||100)),cs=String(b.cursor||"0:0").split(":"),mi=+cs[0]||0,off=+cs[1]||0,out=[],next=null,
  a=f.takenAfter?Date.parse(f.takenAfter):null,z=f.takenBefore?Date.parse(f.takenBefore):null,a7=f.takenAfter?f.takenAfter.slice(0,7):"",z7=f.takenBefore?f.takenBefore.slice(0,7):"";
 if(kw&&!kw.length)return{items:[],nextCursor:null,mode:md};
 for(;mi<B.length;mi++){var mk=B[mi].key.slice(0,7);if(a7&&mk<a7)break;if(z7&&mk>z7){off=0;continue}
  var L=PXD.bucket(B[mi].key,{}).items.map(function(x){return[x,phsMeta2(x)]}).filter(function(p){return phsHit(p[0],p[1],f,q,md,kw,a,z)});
  if(kw)L.sort(function(x,y){return phsScore(y[1],kw)-phsScore(x[1],kw)});
  var take=L.slice(off,off+lim-out.length);take.forEach(function(p){var o={},k;for(k in p[0])o[k]=p[0][k];o.city=phsCity(o);if(PHS.df[o.id]!==undefined)o.fav=PHS.df[o.id];out.push(o)});
  if(off+take.length<L.length){next=mi+":"+(off+take.length);break}
  off=0;if(out.length>=lim){next=mi+1<B.length?(mi+1)+":0":null;break}}
 return{items:out,nextCursor:next,mode:md}};
function phsDemoDet(x){var m=phsMeta2(x);return{id:x.id,kind:x.kind,fileName:m.file,name:m.file,takenAt:x.takenAt,w:x.w,h:x.h,path:"",camera:{make:m.cam.mk,model:m.cam.md,lens:m.cam.ln,lat:x.lat,lon:x.lng}}}
/* ================= b59 (FI3, 2026-11-17): search filters (chips + sheet) =================
   Filters = 13 section 6.5 `filters` (kind, fav, takenAfter / takenBefore, country / state / city, make / model / lens, albumIds, notInAlbum). Which groups exist comes from features.search.filters
   ("kind" "fav" "date" "place" "camera" "album"). People / tags / rating are phase 2 (features.people is false) and have no endpoint in 13 yet, so there is no people filter.
   Member filter state = PHS.f (from / to are local dates YYYY-MM-DD, albumName only labels the chip). The sheet edits a draft (PHS.dr); Done, tapping outside, Esc or swiping the sheet down applies it, Reset empties the draft.
   Place / camera pickers are native <select>s filled from GET /api/photos/search/suggest (country -> state -> city, make -> model -> lens); choosing a parent clears its children. Albums come from GET /api/photos/albums?scope=all. */
var PHSFD={country:["phs.f.country",[]],state:["phs.f.state",["country"]],city:["phs.f.city",["country","state"]],make:["phs.f.make",[]],model:["phs.f.model",["make"]],lens:["phs.f.lens",["make","model"]]},
 PHSCH={country:["state","city"],state:["city"],make:["model","lens"],model:["lens"]};
function phsDl(s){var m=/^(\d{4})-(\d\d)-(\d\d)$/.exec(s||"");return m?fdate(new Date(+m[1],+m[2]-1,+m[3]).getTime(),{dateStyle:"medium"}):s||""}
function phsAlbName(id){var a=(PHS.albums||[]).filter(function(x){return x.id===id})[0];return a?a.name:PHS.f.albumName||""}
function phsChipL(g){var f=PHS.f;
 if(g==="people"||g==="tags")return f[g].map(item=>item.name).join(", ");
 if(g==="kind")return t(f.kind==="video"?"phs.f.videos":"phs.f.photos");if(g==="fav")return t("common.favorites");
 if(g==="date"){var a=f.from&&phsDl(f.from),b=f.to&&phsDl(f.to);return a&&b?t("phs.chip.range",{a:a,b:b}):a?t("phs.chip.from",{d:a}):t("phs.chip.to",{d:b})}
 if(g==="place")return f.city||f.state||f.country;if(g==="camera")return[f.make,f.model].filter(Boolean).join(" ")||f.lens;
 return f.notInAlbum?t("phs.f.noAlbum"):phsAlbName(f.albumId)||t("phs.f.album")}
function phsChips(){var G=phsGroups();if(!G.length)return"";
 return'<div class="chips phsch" data-c="ScrollView" data-axis="horizontal" role="group" aria-label="'+t("phs.active")+'">'+G.map(function(g){return'<button type="button" class="phsc2" data-icon data-hit data-phsx="'+g+'" aria-label="'+imesc(t("phs.chipRm",{f:phsChipL(g)}))+'"><span>'+imesc(phsChipL(g))+"</span><i aria-hidden=\"true\">"+IC.x+"</i></button>"}).join("")+"</div>"}
function phsClearG(g){var f=PHS.f,K={people:["people"],tags:["tags"],kind:["kind"],fav:["fav"],date:["from","to"],place:["country","state","city"],camera:["make","model","lens"],album:["albumId","albumName","notInAlbum"]}[g]||[];K.forEach(function(k){delete f[k]});phsMeta();phsHdr();phsGo()}
/* ---- suggestions / albums ---- */
function phsSug(type,p){var k=type+"|"+(p.country||"")+"|"+(p.state||"")+"|"+(p.make||"")+"|"+(p.model||"");if(PHS.sug[k])return Promise.resolve(PHS.sug[k]);var q={type:type},x;for(x in p)if(p[x])q[x]=p[x];
 return API.photosx.suggest(q).then(function(r){return PHS.sug[k]=(r&&r.items)||[]},function(){return[]})}
function phsFFill(k){var s=document.querySelector('#phfw [data-phfs="'+k+'"]');if(!s)return;var d=PHS.dr||{},par={};PHSFD[k][1].forEach(function(x){par[x]=d[x]});
 var gen=(s._g=(s._g||0)+1),paint=function(L){if(s._g!==gen||!s.isConnected)return;if(d[k]&&L.indexOf(d[k])<0)L=[d[k]].concat(L);s.innerHTML='<option value="">'+t("phs.f.any")+"</option>"+L.map(function(v){return'<option value="'+mdesc(v)+'">'+imesc(v)+"</option>"}).join("");s.value=d[k]||""};
 paint(d[k]?[d[k]]:[]);phsSug(k,par).then(paint)}
function phsFAlb(){var s=document.querySelector('#phfw [data-phfs="album"]');if(!s)return;var d=PHS.dr||{},paint=function(){var L=PHS.albums||[];s.innerHTML='<option value="">'+t("phs.f.anyAlb")+"</option>"+L.map(function(a){return'<option value="'+mdesc(a.id)+'">'+imesc(a.name)+"</option>"}).join("");s.value=d.albumId||"";s.disabled=!!d.notInAlbum};
 paint();if(!PHS.albums)API.photosx.albums({scope:"all"}).then(function(r){PHS.albums=(r&&r.items)||[];paint()},function(){PHS.albums=[];paint()})}
/* ---- the sheet ---- */
function phsFOpen(){PHS.dr={};for(var k in PHS.f)PHS.dr[k]=PHS.f[k];phsFDraw();
 phsFAll()}
function phsFAll(){["country","state","city","make","model","lens"].forEach(function(k){if(phsFg(k==="make"||k==="model"||k==="lens"?"camera":"place"))phsFFill(k)});if(phsFg("album"))phsFAlb();wlFillFilters()}
/* T-293 ⑤：素材库 ui.date-field（日期胶囊）；没选时胶囊里写「不限」，不让系统画今天的日期。抄 Sora 日历的同一拼法 */
function dfcap(id,val,extra){return'<span class="scal-dfw'+(val?"":" is-empty")+'"><input class="scal-df" type="date" id="'+id+'" value="'+imesc(val||"")+'"'+(extra||"")+'><span class="scal-dfph" aria-hidden="true">'+t("phs.f.any")+"</span></span>"}
document.addEventListener("change",function(e){var w=e.target&&e.target.closest&&e.target.closest(".scal-dfw");if(w)w.classList.toggle("is-empty",!e.target.value)},true);
function phsFDraw(){var d=PHS.dr,w=$("phfw");if(!w){w=document.createElement("div");w.id="phfw";w.className="sheetwrap ulkw phfw";$("ov").appendChild(w)}
 var row=function(lab,inner,id){return'<div class="li phfr"><span'+(id?' id="'+id+'"':"")+">"+lab+"</span>"+inner+"</div>"},
  sel=function(k){return'<span class="phfv"><select data-phfs="'+k+'" aria-label="'+t(k==="album"?"phs.f.album":PHSFD[k][0])+'"></select></span>'},
  grp=function(title,rows){return'<h3 class="phft">'+title+'</h3><div class="grp">'+rows+"</div>"},h="";
 if(phsFg("kind"))h+=grp(t("phs.f.type"),'<div class="phfseg">'+vsw({id:"phfk",label:t("phs.f.type"),options:[["all",t("common.all")],["photo",t("phs.f.photos")],["video",t("phs.f.videos")]].map(function(x){return{id:x[0],label:x[1]}}),value:d.kind||"all",fit:".phfseg",on:function(v){if(PHS.dr)PHS.dr.kind=v==="all"?undefined:v}})+"</div>");
 if(phsFg("fav"))h+=grp(t("common.favorites"),'<div class="li"><span id="phfl-fav">'+t("phs.f.fav")+'</span><button type="button" class="sw" role="switch" data-phfv="fav" aria-checked="'+!!d.fav+'" aria-labelledby="phfl-fav"></button></div>');
 if(phsFg("date"))h+=grp(t("phs.f.date"),["from","to"].map(function(k){return'<div class="li phfr"><label for="phfd-'+k+'">'+t("phs.f."+k)+'</label><span class="phfv"><span class="scal-dfw'+(d[k]?"":" is-empty")+'"><input class="scal-df" id="phfd-'+k+'" type="date" data-phfdt="'+k+'" value="'+imesc(d[k]||"")+'"'+(k==="to"&&d.from?' min="'+imesc(d.from)+'"':k==="from"&&d.to?' max="'+imesc(d.to)+'"':"")+'><span class="scal-dfph" aria-hidden="true">'+t("phs.f.any")+'</span></span>'+(d[k]?'<button type="button" class="phfx" data-icon data-phfc="'+k+'" aria-label="'+t("common.clear")+'">'+IC.x+"</button>":"")+"</span></div>"}).join(""));
 for (const [key,label] of [["people",t("photos.view.people")],["tags",t("ed.tags")]]) {
   if(phsFg(key))h+=grp(label,'<div data-wl-filter="'+key+'"></div>');
 }
 if(phsFg("place"))h+=grp(t("phs.f.place"),["country","state","city"].map(function(k){return row(t(PHSFD[k][0]),sel(k))}).join(""));
 if(phsFg("camera"))h+=grp(t("phs.f.camera"),["make","model","lens"].map(function(k){return row(t(PHSFD[k][0]),sel(k))}).join(""));
 if(phsFg("album"))h+=grp(t("phs.f.album"),row(t("phs.f.album"),sel("album"))+'<div class="li"><span id="phfl-na">'+t("phs.f.noAlbum")+'</span><button type="button" class="sw" role="switch" data-phfv="notInAlbum" aria-checked="'+!!d.notInAlbum+'" aria-labelledby="phfl-na"></button></div>');
 w.innerHTML='<section class="glass sheet phf" role="dialog" aria-modal="true" aria-labelledby="phft0"><header><button type="button" data-phfr="1">'+t("phs.reset")+'</button><b id="phft0">'+t("phs.filters")+'</b><button type="button" data-phfdone="1">'+t("common.done")+'</button></header><div class="phfb">'+h+"</div></section>";glassUp()}
function phsFClean(d){var o={},k;["people","tags","kind","from","to","country","state","city","make","model","lens","albumId","albumName"].forEach(function(x){if(d[x])o[x]=d[x]});if(d.fav)o.fav=true;if(d.notInAlbum&&!o.albumId)o.notInAlbum=true;if(o.from&&o.to&&o.from>o.to){k=o.from;o.from=o.to;o.to=k}return o}
function phsFClose(apply){var w=$("phfw");if(!w)return;if(apply&&PHS.dr){PHS.f=phsFClean(PHS.dr);phsMeta();phsHdr();phsGo()}PHS.dr=null;w.remove()}
window.addEventListener("click",function(e){var w=$("phfw");if(!w)return;var T=e.target,b=T.closest&&T.closest("button");
 if(T===w){e.stopPropagation();e.preventDefault();phsFClose(true);return}if(!w.contains(T))return;if(!b)return;var d=PHS.dr||{};
 if(b.dataset.phfdone!=null){e.stopPropagation();phsFClose(true);return}
 if(b.dataset.phfr!=null){e.stopPropagation();PHS.dr={};phsFDraw();phsFAll();return}
 if(b.dataset.phfv){e.stopPropagation();var k=b.dataset.phfv;d[k]=!d[k];b.setAttribute("aria-checked",!!d[k]);if(k==="notInAlbum"){if(d[k]){delete d.albumId;delete d.albumName}phsFAlb()}return}
 if(b.dataset.phfc){e.stopPropagation();delete d[b.dataset.phfc];phsFDraw();phsFAll()}},true);
document.addEventListener("change",function(e){var w=$("phfw"),T=e.target;if(!w||!w.contains(T)||!PHS.dr)return;var d=PHS.dr;
 if(T.dataset.phfdt){d[T.dataset.phfdt]=T.value||undefined;if(d.from&&d.to&&d.from>d.to){if(T.dataset.phfdt==="from")d.to=d.from;else d.from=d.to}phsFDraw();phsFAll();return}
 var k=T.dataset.phfs;if(!k)return;
 if(k==="album"){d.albumId=T.value||undefined;d.albumName=T.value?T.options[T.selectedIndex].text:undefined;if(T.value)delete d.notInAlbum;var sw=w.querySelector('[data-phfv="notInAlbum"]');if(sw)sw.setAttribute("aria-checked",!!d.notInAlbum);return}
 d[k]=T.value||undefined;(PHSCH[k]||[]).forEach(function(c){delete d[c];phsFFill(c)})});
window.addEventListener("keydown",function(e){if(e.key==="Escape"&&$("phfw")){e.stopPropagation();e.preventDefault();phsFClose(true)}},true);
/* ---- demo suggestions (the demo month data has 6 cities, 5 camera / lens combinations) ---- */
PXD.suggest=function(q){q=q||{};var ty=q.type,C=[],i;
 if(ty==="country")return{items:["Japan"]};
 if(ty==="state"||ty==="city"){if(q.country&&q.country!=="Japan")return{items:[]};var ci=Object.keys(PXST).filter(function(c){return!q.state||PXST[c]===q.state});return{items:(ty==="state"?ci.map(function(c){return PXST[c]}).filter(function(v,j,a){return a.indexOf(v)===j}):ci).sort()}}
 PXC.forEach(function(c){if(q.make&&c.mk!==q.make||q.model&&c.md!==q.model)return;var v=ty==="make"?c.mk:ty==="model"?c.md:ty==="lens"?c.ln:null;if(v&&C.indexOf(v)<0)C.push(v)});
 return{items:C.sort()}};
