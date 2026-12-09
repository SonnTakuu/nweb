/* 动态详情与发动态（T-411，卡 t_79a5276a）：从 nweb.tpl.html 原样搬出，构建时原位内联（pages_inline.py）。段 j01 详情布局与开合、j02 发动态「+」菜单与媒体缩略格、j03 发布面板、j04–j05 编辑器与格式栏、j06 回应、j07 评论与输入条。 */
/*@@seg:j01*/
/* ================= b37: post detail laid out by available width + open / close from the tapped card =================
   Mode (PD.mode) by the width the detail can use (#ov, minus the native system column):
     ""  narrow (< PDA.W)            the full page exactly as before (.pg#pdv);
     "2" wide, post has image/video  two panes: media left (.pdm, scrolls on its own, never taller than the page), reading column right
                                     (.pdr: .pdsc scrolls, the comment bar is the last flex item = pinned at the bottom of the column);
     "f" wide, no media              a floating window: .sheetwrap#pdv > .pdf (header, .pdsc, comment bar), dim backdrop. Not a .sheet
                                     (the sheet rules for "header" / "textarea" would hit the post inside; the swipe helper is told about .pdf)
                                     and not a .glass (the lens builds a per-pixel map for every new size: 180 ms at 4x CPU for a window this big).
   #pdv is always the outermost element, so every "is the detail open" test keeps working. A width change that changes the mode re-renders
   in place (ResizeObserver on #ov). Reading position is kept across re-renders (pdScGet / pdAfter).
   Open / close animation (only when opened from a card: PDA.tap = the [data-post] / [data-psrc] element of the click being handled):
   FLIP on two throw-away layers, transform + opacity only, nothing in the feed or in the detail is moved:
     .pdg  a plain box at the final rectangle, scaled down to the card's rectangle and growing to identity;
     .pdc  a clone of the card, travelling with the box's top-left corner and fading out;
     the real detail only fades in (opacity) over the second half; its backdrop filters are off while it fades (#pdv.pdan).
   Close runs the same thing backwards when the card is still on screen; otherwise wide modes fade out and the narrow page closes at once
   (as before). prefers-reduced-motion: no animation at all. A re-render replaces #ov's children, which also removes the two layers. */
var PDA={W:640,T:260,E:"cubic-bezier(.2,.8,.2,1)",tap:null,from:null,run:null,closing:null,ro:null};
function pdMedia(p){return!!p&&p.attachments.some(function(a){var ty=a.type||"";return!(a.external&&!a.url)&&(/^image\//.test(ty)&&!a._bad||/^video\//.test(ty)&&!!a.url)})}
/* N1 可用宽归外壳档位：dqTier().use（--use，Duo 右侧系统列已扣），不再量 #ov、不读 --sr */
function pdAreaW(){return dqTier().use}
function pdMode(p){return pdAreaW()<PDA.W?"":pdMedia(p)?"2":"f"}
function pdHtml(p,body){var m=PD.mode=pdMode(p),al=' aria-label="'+t("posts.detail")+'"',bar=p?pcbar(p):"",ti=t("posts.detailTitle");
 if(m==="2")return'<section class="pg pd2" id="pdv"'+al+">"+ptop(ti)+'<div class="pdm" id="pdm"></div><div class="pdr"><div class="pdsc" id="pdsc"><div class="pd">'+body+"</div></div>"+bar+"</div></section>";
 if(m==="f")return'<div class="sheetwrap pdfw" id="pdv" data-shut="1"><section class="pdf" role="dialog" aria-modal="true"'+al+"><header><b>"+ti+'</b><button data-shut="1">'+t("common.done")+'</button></header><div class="pdsc" id="pdsc"><div class="pd">'+body+"</div></div>"+bar+"</section></div>";
 return'<section class="pg" id="pdv"'+al+">"+ptop(ti)+'<div class="pd">'+body+"</div>"+bar+"</section>"}
function pdScGet(){var a=$("pdsc")||$("pdv"),m=$("pdm");return{a:a?a.scrollTop:0,m:m?m.scrollTop:0}}
/* after every render of the detail: fill the media pane, put the reading position back, start the entrance */
function pdAfter(p,sc,keep,was){var pg=$("pdv"),m=$("pdm"),e;
 if(m&&p){[].forEach.call(pg.querySelectorAll(".pd>.post.full>.ph,.pd>.post.full>.pvid"),function(x){x.remove()});pdmDraw(p,!keep&&!was,PDA.ai)}
 if(sc){e=$("pdsc")||pg;if(sc.a)e.scrollTop=sc.a;if(m&&sc.m)m.scrollTop=sc.m}
 pdWatch();
 if(was){pg.classList.add("pdk");if(!keep)PDA.from=null;return}   /* re-render in place / another post from inside the detail: no entrance */
 if(keep)return;                                                   /* back from the photo viewer or the composer: the default entrance */
 PDA.from=null;pdOpen(PDA.tap)}
/* N1.1 宽度跨过 PDA.W 时由 tier.js 回调（登记时先调一次），页面不挂 ResizeObserver、不监听 resize */
function pdWatch(){if(PDA.ro)return;
 PDA.ro=dqWidthWatch(PDA.W,function(){var pg=$("pdv"),p;if(!pg||PDA.closing===pg)return;p=pfind(PD.id);if(p&&p.id!==PD.id)p=null;if(pdMode(p)!==PD.mode)post(PD.id,true)})}
/* ================= b39: the media pane of the two-pane detail = the photo viewer's presentation =================
   One large item fitted (contain) into the pane, the viewer's thumbnail strip (tbmake / tbgo, the same .tb component with its own drag and
   tap handling) underneath, a counter. One item: no strip, no counter. PDM.L is a plain list of {t, a, ai}; PDMR[t] draws the large item and
   PDMT[t] gives its strip tile, so another kind of item is one more entry in each.
   Paging: tap / drag the strip, arrow keys, touch swipe on the pane (the b36 helper clicks the two hidden [data-pdmgo] buttons).
   Tapping the large image opens the full viewer through the existing [data-pimg] handler; coming back re-renders with keep, the index stays. */
var PDM={pid:null,i:0,L:[]};
function pdmItems(p){var L=[];p.attachments.forEach(function(a,i){var ty=a.type||"";if(a.external&&!a.url)return;if(/^image\//.test(ty)&&!a._bad)L.push({t:"img",a:a,ai:i});else if(/^video\//.test(ty)&&a.url)L.push({t:"vid",a:a,ai:i})});return L}
function pdmAr(a,d){return a.width&&a.height?a.width/a.height:a.ar||d}
var PDMR={
 img:function(x){var a=x.a;return'<i class="'+(a.cls||"pimg")+' pdml" style="--a:'+pdmAr(a,a.cls?4/3:1)+'" data-pimg="'+mdesc(PDM.pid)+'" data-ai="'+x.ai+'" role="button" tabindex="0" aria-label="'+mdesc(a.filename)+'">'+(a.url?'<img src="'+mdesc(a.url)+'"'+(pubImage(a.url)?' data-pub-full':'')+' alt="" decoding="async">':"")+"</i>"},
 vid:function(x){var a=x.a;return'<div class="pvid" style="--a:'+pdmAr(a,16/9)+(a.width&&a.height?";aspect-ratio:"+a.width+"/"+a.height:"")+'"><video controls muted playsinline preload="metadata" src="'+mdesc(a.url)+'"></video>'+vmuBtn()+'<b class="vdur pvdur" hidden></b></div>'}};
var PDMT={
 img:function(x){var a=x.a;return[a.cls||"pimg",pdmAr(a,1),false,a.thumbnailUrl||a.url]},
 vid:function(x){return["pimg",pdmAr(x.a,16/9),true,null]}};
/* fresh: a new opening (start on the tapped image, else the first); otherwise the same post keeps its index */
function pdmDraw(p,fresh,ai){var m=$("pdm"),L=pdmItems(p),i=0,j;if(!m)return;
 if(fresh){if(ai!=null)for(j=0;j<L.length;j++)if(L[j].ai===ai)i=j}else if(PDM.pid===p.id)i=PDM.i;
 PDM.pid=p.id;PDM.L=L;PDM.i=Math.max(0,Math.min(L.length-1,i));
 m.innerHTML='<div class="pdmv" id="pdmv"></div>'+(L.length>1?'<span class="pdmn" id="pdmn"></span><div class="tb" id="pdtb" aria-label="'+t("photos.strip")+'"></div><button hidden data-pdmgo="-1"></button><button hidden data-pdmgo="1"></button>':"");
 if(L.length>1)tbmake($("pdtb"),L.map(function(x){return PDMT[x.t](x)}),pdmGo);
 pdmShow()}
function pdmShow(){var v=$("pdmv"),x=PDM.L[PDM.i],tb=$("pdtb"),old,im;if(!v||!x)return;
 old=v.querySelector("video");if(old)old.pause();
 v.innerHTML=PDMR[x.t](x);im=v.querySelector(".pdml>img");
 if(im&&!(x.a.width&&x.a.height))im.addEventListener("load",function(){if(im.naturalWidth){x.a.ar=im.naturalWidth/im.naturalHeight;im.parentNode.style.setProperty("--a",x.a.ar)}});   /* size unknown until it loads */
 if(tb){tbgo(tb,PDM.i);$("pdmn").textContent=(PDM.i+1)+" / "+PDM.L.length;
  [].forEach.call($("pdm").querySelectorAll("[data-pdmgo]"),function(b){var j=PDM.i+ +b.dataset.pdmgo;b.disabled=j<0||j>=PDM.L.length})}}
function pdmGo(i){if(!$("pdmv")||i===PDM.i||i<0||i>=PDM.L.length)return;PDM.i=i;pdmShow()}
/* 双栏模式下普通卡片先开详情；公开图片在原页面上直接打开看图层。 */
function pdFromImg(el){return!el.querySelector("[data-pub-thumb]")&&!el.closest("#ov")&&!!el.closest("[data-post]")&&pdMode(pfind(el.dataset.pimg))==="2"}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-pdmgo]");if(b)pdmGo(PDM.i+ +b.dataset.pdmgo)});
addEventListener("keydown",function(e){if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight"||e.metaKey||e.ctrlKey||e.altKey)return;var pg=$("pdv"),a=document.activeElement;
 if(!pg||!$("pdtb")||$("ov").lastElementChild!==pg||!$("chm").hidden||!$("menu").hidden||a&&(/^(TEXTAREA|INPUT|SELECT|VIDEO)$/.test(a.tagName)||a.isContentEditable))return;
 e.preventDefault();pdmGo(PDM.i+(e.key==="ArrowRight"?1:-1))});
function pdBox(pg){return pg.querySelector(":scope>.pdf")||pg}
/* the two animated layers. gt: the box shown at the card's rectangle; ct: the card clone carried to the box's top-left at the box's width */
function pdGhost(pg,card){var o=$("ov"),O=o.getBoundingClientRect(),box=pdBox(pg),b=box.getBoundingClientRect(),a=card.getBoundingClientRect(),cs=getComputedStyle(box),sx=a.width/b.width,sy=a.height/b.height,
  g=document.createElement("div"),c=card.cloneNode(true);
 g.className="pdg";g.style.cssText="left:"+(b.left-O.left)+"px;top:"+(b.top-O.top)+"px;width:"+b.width+"px;height:"+b.height+"px;background:"+cs.backgroundColor+";border-radius:"+(box===pg?22/sx+"px / "+22/sy+"px":cs.borderRadius);
 c.classList.add("pdc");c.removeAttribute("data-post");c.removeAttribute("data-psrc");c.inert=true;c.setAttribute("aria-hidden","true");
 [].forEach.call(c.querySelectorAll("[id]"),function(x){x.removeAttribute("id")});
 [].forEach.call(c.querySelectorAll("video,audio"),function(x){x.removeAttribute("src");x.preload="none"});
 [].forEach.call(c.querySelectorAll("img"),function(x){x.loading="eager"});
 c.style.left=a.left-O.left+"px";c.style.top=a.top-O.top+"px";c.style.width=a.width+"px";c.style.height=a.height+"px";
 o.insertBefore(g,pg);o.appendChild(c);
 return{g:g,c:c,box:box,fl:box!==pg,gt:"translate("+(a.left-b.left)+"px,"+(a.top-b.top)+"px) scale("+sx+","+sy+")",ct:"translate("+(b.left-a.left)+"px,"+(b.top-a.top)+"px) scale("+b.width/a.width+")"}}
function pdStop(){var r=PDA.run;if(!r)return;PDA.run=null;clearTimeout(r.t);r.an.forEach(function(x){x.cancel()});r.g.remove();r.c.remove();r.pg.classList.add("pdk");r.pg.classList.remove("pdan");   /* pdk: taking pdan off must not start the CSS entrance now */r.box.style.willChange=""}
function pdOpen(card){var pg=$("pdv");pdStop();
 if(!pg||!pg.animate||gsRM()||!card||!card.isConnected||!card.getClientRects().length)return;   /* no source card: the CSS entrance of the mode (slide / fade) */
 pg.classList.add("pdan");   /* before measuring: the CSS entrance would report the page one screen to the right */
 var G=pdGhost(pg,card),T=PDA.T,E=PDA.E,an=[];
 PDA.from={id:PD.id,a:card.dataset.post!=null?"post":"psrc",h:(card.closest("#view,#uhps")||{}).id||""};
 G.box.style.willChange="opacity";
 an.push(G.g.animate({transform:[G.gt,"none"]},{duration:T,easing:E,fill:"both"}));
 if(G.fl)an.push(G.g.animate({opacity:[1,1,0],offset:[0,.6,1]},{duration:T,fill:"both"}));   /* the window is translucent: the box must be gone when it has faded in */
 an.push(G.c.animate({transform:["none",G.ct]},{duration:T,easing:E,fill:"both"}));
 an.push(G.c.animate({opacity:[1,0]},{duration:T*.45,fill:"both"}));
 an.push(G.box.animate({opacity:[0,0,1],offset:[0,.5,1]},{duration:T,fill:"both"}));   /* card out first, then the content in: never two texts on top of each other */
 PDA.run={g:G.g,c:G.c,pg:pg,box:G.box,an:an,t:setTimeout(pdStop,T+30)}}
/* the back / done control, the backdrop and Esc come here (el = what was activated). Everything else still calls shut() and closes at once. */
function pdShut(el){var pg=$("pdv");
 if(pg&&PDA.closing===pg)return;   /* already on its way out */
 if(!pg||el&&!pg.contains(el)||!pg.animate||gsRM()||R.classList.contains("gsq")){pdStop();shut();return}   /* gsq: a swipe has already moved it away */
 var f=PDA.from,h=f&&f.id===PD.id&&f.h?$(f.h):null,card=h?h.querySelector("[data-"+f.a+'="'+CSS.escape(f.id)+'"]'):null,r=card&&card.getBoundingClientRect();
 if(r&&!(r.width&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth))card=null;
 if(!card&&!PD.mode){pdStop();shut();return}   /* narrow page without a card on screen: closes at once, as before */
 pdStop();PDA.closing=pg;pg.style.pointerEvents="none";
 var T=card?PDA.T:160,E=PDA.E,G;
 if(!card)pg.animate({opacity:[1,0]},{duration:T,fill:"both"});
 else{pg.classList.add("pdan");G=pdGhost(pg,card);G.box.style.willChange="opacity";
  G.g.animate({transform:["none",G.gt]},{duration:T,easing:E,fill:"both"});
  if(G.fl){G.g.animate({opacity:[0,1,1],offset:[0,.4,1]},{duration:T,fill:"both"});pg.animate({opacity:[1,0]},{duration:T,fill:"both"})}
  G.box.animate({opacity:[1,0,0],offset:[0,.5,1]},{duration:T,fill:"both"});
  G.c.animate({transform:[G.ct,"none"]},{duration:T,easing:E,fill:"both"});
  G.c.animate({opacity:[0,0,1],offset:[0,.55,1]},{duration:T,fill:"both"})}
 setTimeout(function(){PDA.closing=null;if($("pdv")===pg)shut()},T)}   /* shut() empties #ov, the two layers go with it */
document.addEventListener("click",function(e){var c=e.target.closest?e.target:null,im=c&&c.closest("[data-pimg]");PDA.tap=c&&c.closest("[data-post],[data-psrc]");PDA.ai=im?+im.dataset.ai:null;setTimeout(function(){PDA.tap=PDA.ai=null},0)},true);
addEventListener("keydown",function(e){if(e.key!=="Escape")return;var pg=$("pdv"),a=document.activeElement,o=$("ov");
 if(!pg||PDA.closing===pg||o.lastElementChild!==pg&&!PDA.run||!$("chm").hidden||!$("menu").hidden)return;   /* a layer or a menu on top takes Esc first */
 if(a&&pg.contains(a)&&/^(TEXTAREA|INPUT)$/.test(a.tagName)){a.blur();return}
 pdShut(pg)},true);
/* 详情：先用列表里已有的，没有（深层地址、推送跳转）再取一次 */
function post(id,keep,cid,back){id=String(id);if(PD.id!==id)PD.err=null;if(!keep)PD.back=back||null;PD.id=id;OV.f=function(){post(PD.id,true)};var p=pfind(id),body,was=$("pdv");
 if(p&&p.id!==id)p=null;
 if(p){if(PC.pid!==p.id){pcreset(p.id,cid&&cid!=="#"?cid:null);if(CI.pid!==p.id){pcclear(true);CI.pid=p.id}}else if(cid&&cid!=="#")PC.focus=cid;
  body=pcard(p,true)+'<div class="prel" id="prel"></div><section class="pcm" id="pcm">'+pcmhtml(p)+"</section>"}
 else if(PD.err)body=PD.err.code==="not_found"?'<div class="empty">'+IC.find+"<b>"+t("posts.notFound")+"</b>"+(meU()?"":"<span>"+t("posts.signInToSee")+'</span><button class="glass cap txt press" data-lgin="1">'+t("guest.signIn")+"</button>")+"</div>"
  :'<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(PD.err)+'</span><button class="glass cap txt press" data-pdretry="1">'+t("common.retry")+"</button></div>";
 else body='<div class="empty pload">'+SPIN+"<span>"+t("common.loading")+"</span></div>";
 var ta0=$("pcta");if(ta0&&CI.pid===PD.id)CI.text=ta0.value;
 var sc=keep&&was?pdScGet():null;
 ov(pdHtml(p,body));
 pdAfter(p,sc,keep,was);if(p)relpaint(p.id);
 OV.after=PD.back?function(){var f=PD.back;PD.back=null;f()}:null;
 if(p){var ta=$("pcta");if(ta){ta.value=CI.text||"";pcatts()}else R.style.removeProperty("--pcin");pcload(false);if(PC.focus)pcpaint();if(cid==="#"){var hh=$("pcmh");if(hh)hh.scrollIntoView({block:"start"});if(ta&&matchMedia("(pointer:fine)").matches)ta.focus({preventScroll:true})}}
 if(!p&&!PD.err)API.posts.getx(id).then(function(r){var np=pnorm(r.post);PD.cache[np.id]=np;if(PD.id!==id||!$("pdv"))return;PD.id=np.id;post(np.id,true,r.commentId||cid)},function(e){PD.err=e;if(PD.id===id&&$("pdv"))post(id,true)})}
/*@@seg:j02*/
/* ================= b50: Posts "+" menu, media-first two-step flow, composer thumbnails, photo locations =================
   Everything here is additive: existing functions are wrapped (cpdraw / cpatts / cploc / cplocset / cpadd / gpRows / draw / selupd / chmenu,
   and API.posts.create / discard on first use), clicks are taken in the capture phase. The composer itself (CP, cppub, the editor, the place
   chooser) is the existing one.
   "+" (#fab)            -> a #chm menu (k = "plus"): device photos & videos / Immich (only when the Photos backend is Immich) / text.
   device                -> system picker (hidden <input type=file multiple accept="image/*,video/*">), then the composer in details mode (CP.flow = "dev").
   Immich                -> the Photos page in a pick mode (html.plk + the existing selection mode), "Next (N)" -> details mode (CP.flow = "lib").
   details mode          -> same composer sheet with class .plsd: full page on phones, the usual centred window on wide screens; thumbnails on top,
                            a location row + "include photo locations" switch; lib flow: the header's left button is "Back" (to the picker, selection kept).
   thumbnails (#plsmed)  -> image / video attachments of any composer (new, edited, details) are tiles instead of file rows; remove, retry, preview,
                            reorder (mouse drag, touch long-press drag, Alt/Shift + arrows).
   library reference     -> {source:"library", id, type:"image"|"video", thumbUrl, w, h, duration, takenAt, lat, lng}; lives in CP.atts as
                            {k, lib:ref, st:"ok", att:{id:"lib:"+id, source:"library", libraryId, libKind, ...}} so order / remove / publish are shared.
   publish               -> API.posts.create gets o.media: one entry per attachment, in order: {id} or {source:"library", id, type}, plus lat / lng
                            (only when "include photo locations" is on) and takenAt. Provisional server contract (form field "media").
   keyboard / pan        -> --vvh / --vvt (visual viewport height / offsetTop) and html.kbpan (the viewport only panned): see b6.css. */
var PLS={inp:null,pk:null,keep:null,next:null,rev:{},dg:null,drag:null,noclk:0,auto:0,init:0,last:null};
function plsImmich(){if(!meU())return false;if(!API.live)return new URLSearchParams(location.search).get("photosbackend")==="immich";
 var c=null;try{c=JSON.parse(window.CFGJ||"null")}catch(_){}return!!(c&&c.photos&&c.photos.backend==="immich"&&svcVis(0)&&mstate("photo")==="ok")}
/* ---- the "+" menu ---- */
function plsMenuOpen(){var M=$("chm");return!!(M&&!M.hidden&&M.dataset.k==="plus")}
function plsMenu(b,kbd){chmenu(mrow('role="menuitem" data-pls="dev"',IC.img,t("posts.plus.device"))+(plsImmich()?mrow('role="menuitem" data-pls="lib"',IC.cloud,t("posts.plus.immich")):"")+mrow('role="menuitem" data-pls="text"',IC.pen,t("posts.plus.text"))+mrow('role="menuitem" data-pls="mood"',IC.heart||IC.pen,t("journal.write")),b,{k:"plus"});
 if(kbd){var f=$("chm").querySelector("button");if(f)f.focus()}}
function plsMenuShut(focus){if(plsMenuOpen())chmenu();var f=$("fab");if(f&&focus)f.focus()}
function plsGo(k){if(CP||!meU())return;if(k==="text")compose();else if(k==="mood"&&typeof journalMood==="function")journalMood();else if(k==="dev")plsPick();else if(k==="lib"&&plsImmich())plsLibOpen(false)}
var plsChm0=chmenu;chmenu=function(h,a,d){plsChm0(h,a,d);var f=$("fab");if(f){f.setAttribute("aria-haspopup","menu");f.setAttribute("aria-expanded",String(!!h&&!!d&&d.k==="plus"))}};
/* ---- device library: the system picker. Must be opened inside the tap. Nothing happens when it is cancelled ---- */
function plsPick(){var i=PLS.inp;if(!i){i=PLS.inp=document.createElement("input");i.type="file";i.id="plsfile";i.multiple=true;i.accept="image/*,video/*";i.hidden=true;i.tabIndex=-1;i.setAttribute("aria-hidden","true");document.body.appendChild(i);
  i.addEventListener("change",function(){var f=[].slice.call(i.files||[]);i.value="";if(f.length)plsFiles(f)})}
 i.value="";i.click()}
function plsFiles(f){if(!CP){PLS.next="dev";compose()}if(CP&&!CP.edit)cpadd(f)}
/* ---- Immich / library: the Photos page as a picker ---- */
function plsDemoGeo(n){var k=n%4;return k===0?[34.70251,135.49595]:k===1?[34.69374,135.50218]:k===2?[34.70262,135.4964]:null}   /* demo only: two places ~1.1 km apart (k 0 and 2 are 40 m apart = one place), k 3 has none */
function plsRef(id){var it,n,g;if(API.live){it=LMI[id];if(!it)return null;g=it.gps||it;
  return{source:"library",id:id,type:it.kind==="video"?"video":"image",thumbUrl:it.thumb||null,w:it.w||null,h:it.h||null,duration:it.duration,takenAt:it.takenAt||null,lat:g.lat!=null&&isFinite(+g.lat)?+g.lat:null,lng:g.lng!=null&&isFinite(+g.lng)?+g.lng:null}}
 n=+String(id).slice(1);if(!(n>=0))return null;g=plsDemoGeo(n);
 return{source:"library",id:id,type:isv(n)?"video":"image",thumbUrl:null,cls:c(n),duration:isv(n)?VIDN[n][0]:undefined,takenAt:new Date(Date.UTC(2026,9,1+n%28,3,n%60)).toISOString(),lat:g?g[0]:null,lng:g?g[1]:null,name:"IMG_"+(1000+n)+(isv(n)?".mov":".jpg")}}
function plsLibAdd(refs){refs.forEach(function(r){var v=r.type==="video",mime=v?"video/mp4":"image/jpeg",nm=r.name||"";
  /* demo: the stored attachment is always drawn as an image tile (the demo library has no real media files) */
  var a={id:"lib:"+r.id,source:"library",libraryId:r.id,libKind:r.type,type:API.live?mime:"image/jpeg",filename:nm,size:0,url:r.thumbUrl||null,thumbnailUrl:r.thumbUrl||null,width:r.w||null,height:r.h||null};if(r.cls)a.cls=r.cls;
  var x={k:"a"+(++CP.n),lib:r,file:{name:nm,size:0,type:mime},prev:r.thumbUrl||null,st:"ok",prog:1,att:a,takenAt:r.takenAt||null,dur:r.duration};
  if(r.lat!=null&&r.lng!=null)x.gps={lat:r.lat,lng:r.lng,src:"library"};CP.atts.push(x)})}
function plsStash(){var ta=$("cpt");if(ta)CP.text=ta.value;if(CP.ed){try{CP.ed.destroy()}catch(_){}CP.ed=null}PLS.keep=CP;CP=null;OV.after=null;shut()}
function plsDrop(){var K=PLS.keep;PLS.keep=null;if(K)K.atts.forEach(function(x){if(x.st==="up"&&x.abort)x.abort();if(x.st==="ok"&&x.att)API.posts.discard(x.att.id);if(x.prev&&/^blob:/.test(x.prev))URL.revokeObjectURL(x.prev)})}
function plsLibOpen(back){var sel={};if(back&&CP){CP.atts.forEach(function(x){if(x.lib)sel[x.lib.id]=1});plsStash()}
 PLS.pk={g:S.g,y:$("view").scrollTop};R.classList.add("sel","plk");S.sel=sel;S.g=0;menu(false);draw()}
function plsPkPaint(){var P=PLS.pk;if(!P)return;if(S.g!==0||!R.classList.contains("sel")){plsPkEnd(false);return}
 var n=Object.keys(S.sel).length,sb=$("selbar"),b=sb.querySelector("[data-plk]");$("tt").textContent=n?t("sel.count",{n:n}):t("posts.pick.title");$("selbtn").textContent=t("common.cancel");
 if(!b){[].slice.call(sb.querySelectorAll("button:not(.fgmore)")).forEach(function(z){z.remove()});b=document.createElement("button");b.dataset.plk="ok";b.className="plkok";b.setAttribute("data-keep","");sb.insertBefore(b,sb.firstChild)}
 b.disabled=!n;b.dataset.n=n;b.setAttribute("aria-label",t(n?"posts.pick.next":"posts.pick.next0",{n:n}));b.innerHTML="<span>"+t(n?"posts.pick.next":"posts.pick.next0",{n:n})+"</span>"+IC.right}
function plsPkEnd(ok){var P=PLS.pk;if(!P)return;PLS.pk=null;var ids=Object.keys(S.sel),moved=S.g!==0;R.classList.remove("plk","sel");S.sel={};
 if(!moved)S.g=P.g;draw();if(!moved)$("view").scrollTop=P.y;
 if(ok&&ids.length)plsLibDone(ids);else plsDrop()}
function plsLibDone(ids){var refs=ids.map(plsRef).filter(Boolean);
 if(PLS.keep){var have={};CP=PLS.keep;PLS.keep=null;CP.atts=CP.atts.filter(function(x){if(!x.lib)return true;if(ids.indexOf(x.lib.id)<0)return false;have[x.lib.id]=1;return true});
  plsLibAdd(refs.filter(function(r){return!have[r.id]}));OV.f=function(){cpdraw()};OV.after=null;cpdraw()}
 else{PLS.next="lib";compose();if(!CP)return;plsLibAdd(refs);cpatts()}
 if(!CP.pscan)plsGeoReady()}
var plsDraw0=draw;draw=function(keep){plsDraw0(keep);plsPkPaint()};
var plsSelupd0=selupd;selupd=function(){plsSelupd0();plsPkPaint()};
/* ---- which attachments are media ---- */
function plsIsMedia(x){return!!x&&!x.ext&&(!!x.lib||/^(image|video)\//.test(x.file&&x.file.type||""))}
function plsIsVid(x){return x.lib?x.lib.type==="video":/^video\//.test(x.file&&x.file.type||"")}
function plsMedList(){var L=[];if(!CP)return L;(CP.old||[]).forEach(function(a){if(!a.external&&/^(image|video)\//.test(a.type||"")&&(a.url||a.cls))L.push({k:"o"+a.id,old:a,v:/^video\//.test(a.type)})});
 CP.atts.forEach(function(x){if(plsIsMedia(x))L.push({k:x.k,x:x,v:plsIsVid(x)})});return L}
function plsTile(m,i,n){var x=m.x,a=m.old,bg="",cls="",nm,st="";
 if(a){bg=/^image\//.test(a.type)?(a.thumbnailUrl||a.url||""):"";cls=a.cls||"";nm=a.filename}else{bg=x.prev||x.poster||"";cls=x.lib&&x.lib.cls||"";nm=x.file.name;st=x.st}
 var dur=x&&x.dur>0?'<em class="plsdu">'+fmt(x.dur)+"</em>":m.v?'<em class="plsdu plsvi">'+IC.play+"</em>":"";
 return'<div class="plst'+(st==="err"?" err":"")+(st==="up"?" up":"")+(a?" old":"")+(m.v?" vid":"")+'" role="listitem" tabindex="0" data-plst="'+mdesc(m.k)+'" aria-label="'+mdesc((nm||t(m.v?"posts.med.video":"posts.med.photo"))+", "+(i+1)+" / "+n)+'">'+
  '<i class="plsi'+(cls?" "+cls:"")+'"'+(bg?' style="background-image:url(&quot;'+mdesc(bg)+'&quot;)"':"")+">"+(bg||cls?"":m.v?IC.film:IC.img)+'</i><b class="plsn" aria-hidden="true">'+(i+1)+"</b>"+dur+
  (st==="up"?'<u><b style="width:'+Math.round(x.prog*100)+'%"></b></u>':"")+
  (st==="err"?'<button type="button" class="plsre" data-plsre="'+x.k+'" aria-label="'+t("common.retry")+'">'+IC.refresh+"</button>":"")+
  (a?"":'<button type="button" class="plsx" data-plsx="'+x.k+'" aria-label="'+t("common.delete")+'">'+IC.x+"</button>")+"</div>"}
function plsMedDraw(){var sh=document.querySelector("#ov .sheet.cp");if(!sh||!CP)return;var L=plsMedList(),el=$("plsmed"),box=$("cpatts");
 if(box)L.forEach(function(m){var b=[].filter.call(box.querySelectorAll(m.old?"[data-cpren]":"[data-cprm]"),function(z){return(m.old?z.dataset.cpren:z.dataset.cprm)===m.k})[0],r=b&&b.closest(".cpa");if(r)r.remove()});   /* media rows -> tiles */
 if(!L.length&&!CP.flow){if(el)el.remove();return}
 if(!el){el=document.createElement("div");el.id="plsmed";el.className="plsmed";el.setAttribute("role","list");el.setAttribute("aria-label",t("posts.med.list"));sh.querySelector(".cpbody").prepend(el);
  el.addEventListener("touchmove",function(e){if(PLS.drag&&e.cancelable)e.preventDefault()},{passive:false})}
 if(PLS.drag){PLS.drag.dirty=1;return}
 var sig=L.map(function(m){return m.k+":"+(m.x?m.x.st+(m.x.poster?"p":"")+(m.x.dur||""):"")}).join("|")+"|"+(CP.flow||"");
 if(el.dataset.sig===sig){L.forEach(function(m){if(m.x&&m.x.st==="up"){var u=[].filter.call(el.querySelectorAll(".plst"),function(z){return z.dataset.plst===m.k})[0];u=u&&u.querySelector("u b");if(u)u.style.width=Math.round(m.x.prog*100)+"%"}});return}
 var ae=document.activeElement,fk=ae&&ae.closest&&el.contains(ae)&&ae.closest(".plst")?ae.closest(".plst").dataset.plst:null,sl=el.scrollLeft;
 el.dataset.sig=sig;el.innerHTML=L.map(function(m,i){return plsTile(m,i,L.length)}).join("")+(CP.flow&&!CP.edit?'<button type="button" class="plsadd" data-plsadd="1" aria-label="'+t("posts.flow.add")+'" title="'+t("posts.flow.add")+'">'+IC.plus+"</button>":"");el.scrollLeft=sl;
 if(fk)plsFocus(fk)}
function plsFocus(k){var el=$("plsmed"),z=el&&[].filter.call(el.querySelectorAll(".plst"),function(q){return q.dataset.plst===k})[0];if(z)z.focus({preventScroll:true})}
/* new order of the media attachments (keys); non-media attachments keep their slots */
function plsOrder(keys){if(!CP)return;var M=CP.atts.filter(plsIsMedia),by={},N,j=0,el=$("plsmed");M.forEach(function(x){by[x.k]=x});N=keys.map(function(k){return by[k]}).filter(Boolean);
 if(N.length===M.length)CP.atts=CP.atts.map(function(x){return plsIsMedia(x)?N[j++]:x});if(el)el.dataset.sig="";cpatts();plsLocRow()}
function plsMove(k,d){var K=CP.atts.filter(plsIsMedia).map(function(x){return x.k}),i=K.indexOf(k),j=i+d;if(i<0||j<0||j>=K.length)return;K.splice(i,1);K.splice(j,0,k);plsOrder(K);plsFocus(k)}
/* preview: images (and library items) in the existing viewer, a picked video in a small player layer. The composer is redrawn when the viewer closes */
function plsPvItem(z){var a=z.old,x=z.x;if(a)return/^image\//.test(a.type)?a:null;if(z.v&&!x.lib)return null;
 var u=x.prev||(x.att&&(x.att.url||x.att.thumbnailUrl))||"",cls=x.lib&&x.lib.cls;if(!u&&!cls)return null;
 return{url:u,filename:x.file.name||"",size:x.file.size||0,type:x.file.type||"",cls:cls||undefined,width:x.att&&x.att.width||null,height:x.att&&x.att.height||null}}
function plsPrev(k){var L=plsMedList(),m=L.filter(function(z){return z.k===k})[0];if(!m||!CP)return;var x=m.x;
 if(x&&x.st==="err"){cpretry(x.k);return}
 if(m.v&&!(x&&x.lib)){var src=m.old?m.old.url:x.vurl||(x.att&&x.att.url)||"";if(src)layer("plsvp",'<div class="plsvpb"><div class="plsvpv"><video controls autoplay muted playsinline src="'+mdesc(src)+'"></video>'+vmuBtn()+'</div></div><button type="button" class="glass round press plsvpx" data-l3x="plsvp" aria-label="'+t("common.close")+'">'+IC.x+"</button>");return}
 var IM=[],at=0;L.forEach(function(z){var it=plsPvItem(z);if(!it)return;if(z.k===k)at=IM.length;IM.push(it)});if(!IM.length)return;
 var ta=$("cpt");if(ta)CP.text=ta.value;if(CP.ed){try{CP.ed.destroy()}catch(_){}CP.ed=null}
 PV.src={items:IM,ar:function(n){return IM[n].ar||(IM[n].cls?AR[n%AR.length]:4/3)}};OV.after=function(){if(CP){OV.f=function(){cpdraw()};cpdraw()}};viewer(at,IM.map(function(_,j){return j}))}
/* ---- picked files: EXIF (GPS + time; JPEG, and HEIC / HEIF when the browser hands one over), video poster frame + duration ---- */
function plsTiffAt(d){var n=d.byteLength,p;
 if(n>4&&d.getUint16(0)===0xFFD8){p=2;while(p+4<=n){if(d.getUint8(p)!==0xFF)return-1;var mk=d.getUint8(p+1);if(mk===0xFF){p++;continue}if(mk===0x01||mk>=0xD0&&mk<=0xD8){p+=2;continue}if(mk===0xDA||mk===0xD9)return-1;
   var len=d.getUint16(p+2);if(len<2)return-1;if(mk===0xE1&&len>=16&&p+18<=n&&d.getUint32(p+4)===0x45786966&&d.getUint16(p+8)===0)return p+10;p+=2+len}return-1}
 for(p=0;p+14<n;p++)if(d.getUint8(p)===0x45&&d.getUint32(p)===0x45786966&&d.getUint16(p+4)===0){var w=d.getUint32(p+6);if(w===0x49492A00||w===0x4D4D002A)return p+6}   /* ISO-BMFF: the Exif item is "Exif\0\0" + TIFF */
 return-1}
function plsExifDate(d,o){try{var le=d.getUint16(o)===0x4949,u16=function(q){return d.getUint16(q,le)},u32=function(q){return d.getUint32(q,le)};
  var ifd=function(off){var q=o+off;if(off<8||q+2>d.byteLength)return null;var cn=u16(q),M={};if(cn>512)return null;for(var i=0;i<cn;i++){var e=q+2+i*12;if(e+12>d.byteLength)break;M[u16(e)]=e}return M};
  var str=function(e){var cn=u32(e+4),p=cn<=4?e+8:o+u32(e+8),s="";for(var i=0;i<cn&&p+i<d.byteLength;i++){var ch=d.getUint8(p+i);if(!ch)break;s+=String.fromCharCode(ch)}return s};
  var I0=ifd(u32(o+4));if(!I0)return null;var X=I0[0x8769]?ifd(u32(I0[0x8769]+8)):null,e=X&&(X[0x9003]||X[0x9004])||I0[0x0132];if(!e)return null;
  var m=/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(str(e));if(!m)return null;var z=X&&X[0x9011]?str(X[0x9011]):"";
  return m[1]+"-"+m[2]+"-"+m[3]+"T"+m[4]+":"+m[5]+":"+m[6]+(/^[+-]\d\d:\d\d$/.test(z)?z:"")}catch(_){return null}}
function plsExifBuf(b){try{var d=new DataView(b),o=plsTiffAt(d);if(o<0)return null;var g=null;try{g=exifTiff(d,o)}catch(_){}return{gps:g,takenAt:plsExifDate(d,o)}}catch(_){return null}}
function plsRead(bl){return bl.arrayBuffer?bl.arrayBuffer():new Response(bl).arrayBuffer()}
function plsExif(file){var heic=/hei[cf]/i.test(file.type||"")||/\.hei[cf]$/i.test(file.name||""),N=heic?1048576:262144;
 return plsRead(file.slice(0,N)).then(function(b){var r=plsExifBuf(b);if(r||!heic||file.size<=N)return r;return plsRead(file.slice(Math.max(N,file.size-N))).then(plsExifBuf)})}
function plsVidMeta(x,me){var v=document.createElement("video"),done=0,tm,fin=function(){if(done)return;done=1;clearTimeout(tm);try{v.removeAttribute("src");v.load()}catch(_){}if(CP===me)cpatts()};
 tm=setTimeout(fin,5000);try{x.vurl=URL.createObjectURL(x.file)}catch(_){fin();return}v.muted=true;v.playsInline=true;v.preload="auto";
 v.onloadedmetadata=function(){if(isFinite(v.duration)&&v.duration>0)x.dur=v.duration;try{v.currentTime=Math.min(.1,(v.duration||1)/2)}catch(_){fin()}};
 v.onseeked=function(){try{var w=v.videoWidth,h=v.videoHeight;if(w&&h){var s=Math.min(1,320/Math.max(w,h)),cv=document.createElement("canvas");cv.width=Math.round(w*s);cv.height=Math.round(h*s);cv.getContext("2d").drawImage(v,0,0,cv.width,cv.height);x.poster=cv.toDataURL("image/jpeg",.72)}}catch(_){}fin()};
 v.onerror=fin;v.src=x.vurl}
function plsScan(x){if(!x||x.lib||x.ext||!x.file||!x.file.slice||!CP)return;var me=CP,ty=x.file.type||"";
 if(/^video\//.test(ty)){plsVidMeta(x,me);return}
 if(!/^image\//.test(ty)&&!/\.(jpe?g|hei[cf])$/i.test(x.file.name||""))return;
 me.pscan=(me.pscan||0)+1;plsExif(x.file).then(function(m){if(m){if(m.gps&&!x.gps)x.gps=m.gps;if(m.takenAt)x.takenAt=m.takenAt}},noop).then(function(){me.pscan--;if(CP===me&&!me.pscan)plsGeoReady()})}
var plsCpadd0=cpadd;cpadd=function(files){var n0=CP?CP.atts.length:0;plsCpadd0(files);if(CP)CP.atts.slice(n0).forEach(plsScan)};
/* ---- photo locations: places found in the selected media (150 m), names from the app's reverse geocoder ---- */
function plsClusters(){var C=[];plsMedList().forEach(function(m,i){var x=m.x;if(!x||!x.gps||x.st==="err")return;var g=x.gps,cl=null;
  for(var j=0;j<C.length;j++)if(gdist(C[j],g)<=150){cl=C[j];break}
  if(!cl){cl={lat:g.lat,lng:g.lng,nums:[],prev:x.prev||x.poster||"",cls:x.lib&&x.lib.cls||""};C.push(cl)}cl.nums.push(i+1)});return C}
function plsRev(cl){var k=g3(cl.lat)+","+g3(cl.lng)+"|"+LANG,r=PLS.rev[k];if(r)return r;r=PLS.rev[k]={name:null,done:false};
 r.p=API.geo.reverse(cl.lat,cl.lng).then(function(o){var a=o&&o.items&&o.items[0];r.name=a?(a.area||a.name||""):""},noop).then(function(){r.done=true;if(LP&&$("lplist"))gpRows();plsLocRow();return r});return r}
function plsGeoOn(){return!!CP&&CP.pgeo!==false&&geoOn()}
function plsGeoRows(){var el=$("lplist");if(!el||!LP||!CP||!CP.flow||LP.o.done!==cplocset||LP.mode==="pick"||LP.q.trim())return;   /* details flow only: the plain composer keeps its single "use the photo's location" row */
 [].forEach.call(el.querySelectorAll('[data-lpf="photo"],[data-lpf="photo2"]'),function(b){b.remove()});
 var C=plsClusters(),M=plsMedList(),h="";
 if(C.length)h+='<div class="lpgt">'+t("posts.loc.photos")+"</div>"+C.map(function(cl,i){var r=plsRev(cl),on=CP.loc&&CP.loc.source==="photo"&&g3(cl.lat)===CP.loc.latitude&&g3(cl.lng)===CP.loc.longitude;
   return'<button class="lpr lpfx plsg'+(on?" on":"")+'" role="listitem" data-plsg="'+i+'"><i class="lpc lpth'+(cl.cls&&!cl.prev?" plsgc "+cl.cls:"")+'"'+(cl.prev?' style="background-image:url(&quot;'+mdesc(cl.prev)+'&quot;)"':"")+">"+IC.img+"</i><span><b>"+(r.done?imesc(r.name||t("geo.photoPlace")):"\u2026")+"</b><small>"+t("posts.loc.nums",{list:cl.nums.join(", ")})+"</small></span></button>"}).join("");
 else if(!CP.pscan&&M.some(function(m){return m.x&&!m.v}))h+='<div class="plsgh">'+IC.pinoff+"<span>"+t("posts.loc.noGps")+"</span></div>";
 if(CP.loc)h+='<button class="lpr lpfx plsg0" role="listitem" data-plsg="none"><i class="lpc" style="--c:#8e8e93">'+IC.pinoff+"</i><span><b>"+t("posts.loc.remove")+"</b></span></button>";
 if(h)el.insertAdjacentHTML("afterbegin",h)}
function plsGeoPick(i){if(!LP||!CP)return;if(i==="none"){lpclose();cplocset(null);return}var cl=plsClusters()[+i];if(!cl)return;var r=plsRev(cl);
 lpchoose(lploc({name:r.name||t("geo.photoPlace"),lat:g3(cl.lat),lng:g3(cl.lng),source:"photo"}))}
/* all media share one place and the user has not touched the location: preselect it (details flow only) */
function plsGeoReady(){plsLocRow();if(LP&&$("lplist"))gpRows();if(!CP||!CP.flow||CP.edit||CP.loc||CP.locTouched||CP.locAuto||!geoOn())return;var C=plsClusters();if(C.length!==1)return;
 var me=CP,cl=C[0],r=plsRev(cl);CP.locAuto=1;r.p.then(function(){if(CP!==me||CP.loc||CP.locTouched)return;PLS.auto=1;try{cplocset({placeholder:(r.name||t("geo.photoPlace")).slice(0,200),latitude:g3(cl.lat),longitude:g3(cl.lng),source:"photo",category:"other",hideCoords:false})}finally{PLS.auto=0}})}
function plsLocRow(){var el=$("plsloc");if(!el||!CP)return;if(!geoOn()){el.hidden=true;el.innerHTML="";return}el.hidden=false;
 var L=CP.loc,any=plsMedList().some(function(m){return m.x&&m.x.gps}),sig=(L?L.placeholder:"")+"|"+any+"|"+(CP.pgeo!==false);if(el.dataset.sig===sig)return;el.dataset.sig=sig;
 el.innerHTML='<div class="grp"><button type="button" class="li plslr" data-cploc="1">'+IC.pinmap+'<span class="sxt">'+t("geo.btn")+"</span><small>"+(L?imesc(L.placeholder):t("posts.loc.none"))+"</small>"+IC.right+"</button>"+
  (any?'<button type="button" class="li plslr plsgeo" role="switch" data-plsgeo="1" aria-checked="'+(CP.pgeo!==false)+'">'+IC.img+'<span class="sxt">'+t("posts.loc.incl")+"<small>"+t("posts.loc.inclNote")+'</small></span><i class="sw" aria-hidden="true"></i></button>':"")+"</div>"}
var plsGpRows0=gpRows;gpRows=function(){plsGpRows0();plsGeoRows()};
var plsCploc0=cploc;cploc=function(){plsCploc0();plsLocRow()};
var plsCplocset0=cplocset;cplocset=function(L){if(CP&&!PLS.auto)CP.locTouched=1;plsCplocset0(L)};
/* ---- composer hooks ---- */
function plsR5(v){return Math.round(v*1e5)/1e5}
function plsInit(){if(PLS.init)return;PLS.init=1;var c0=API.posts.create,d0=API.posts.discard;
 API.posts.create=function(o){if(CP&&o&&!o._momentSnapshot&&o.atts&&o.atts.length){var geo=plsGeoOn(),by={},M=[],use=false;CP.atts.forEach(function(x){if(x.att)by[x.att.id]=x});o=Object.assign({},o);
   o.atts=o.atts.map(function(a0){var x=by[a0.id],a=Object.assign({},a0),m=a.source==="library"?{source:"library",id:a.libraryId,type:a.libKind}:{id:a.id};if(a.source==="library")use=true;
    if(x&&plsIsMedia(x)){if(geo&&x.gps){a.lat=m.lat=plsR5(x.gps.lat);a.lng=m.lng=plsR5(x.gps.lng);use=true}if(x.takenAt){a.takenAt=m.takenAt=x.takenAt;use=true}}M.push(m);return a});
   o.ids=o.atts.filter(function(a){return a.source!=="library"}).map(function(a){return a.id});if(use)o.media=M;PLS.last={ids:o.ids,media:use?M:null}}
  return c0.call(API.posts,o)};
 API.posts.discard=function(id){if(/^lib:/.test(String(id)))return;return d0.call(API.posts,id)}}
function plsDeco(){var sh=document.querySelector("#ov .sheet.cp");if(!sh||!CP)return;
 if(CP.flow){sh.classList.add("plsd");
  if(CP.flow==="lib"){var bx=sh.querySelector(":scope>header [data-cpx]");if(bx){bx.removeAttribute("data-cpx");bx.dataset.plsback="1";bx.textContent=t("posts.flow.back")}}
  var vis=sh.querySelector(".cpvis");if(vis&&!$("plsloc")){var d=document.createElement("div");d.id="plsloc";d.className="plsloc";vis.parentNode.insertBefore(d,vis.nextSibling)}
  plsLocRow()}}
var plsCpdraw0=cpdraw;cpdraw=function(){plsInit();if(CP&&PLS.next){CP.flow=PLS.next;PLS.next=null}else PLS.next=null;plsCpdraw0();plsDeco()};
var plsCpatts0=cpatts;cpatts=function(){plsCpatts0();plsMedDraw();plsLocRow()};
/* ---- input ---- */
document.addEventListener("click",function(e){var tg=e.target,b,k;if(!tg||!tg.closest)return;
 var stop=function(){e.stopPropagation();e.preventDefault()};
 if(b=tg.closest("#fab")){stop();if(plsMenuOpen())plsMenuShut();else{menu(false);plsMenu(b,e.detail===0)}return}
 if(b=tg.closest("#chm [data-pls]")){stop();k=b.dataset.pls;plsMenuShut();if(!R.classList.contains("pin"))side(false);plsGo(k);return}
 if(b=tg.closest("[data-plk]")){stop();if(!b.disabled&&PLS.pk)plsPkEnd(true);return}
 if(b=tg.closest("[data-plsg]")){stop();plsGeoPick(b.dataset.plsg);return}
 if(!CP)return;
 if(b=tg.closest("[data-plsx]")){stop();k=b.dataset.plsx;var K=plsMedList().map(function(m){return m.k}),nx=K[K.indexOf(k)+1]||K[K.indexOf(k)-1];cprm(k);if(nx&&e.detail===0)plsFocus(nx);return}
 if(b=tg.closest("[data-plsre]")){stop();cpretry(b.dataset.plsre);return}
 if(b=tg.closest("[data-plsadd]")){stop();if(CP.flow==="lib")plsLibOpen(true);else plsPick();return}
 if(b=tg.closest("[data-plsback]")){stop();plsLibOpen(true);return}
 if(b=tg.closest("[data-plsgeo]")){stop();CP.pgeo=CP.pgeo===false;plsLocRow();b=document.querySelector("#plsloc [data-plsgeo]");if(b)b.focus({preventScroll:true});return}
 if(b=tg.closest("#plsmed .plst")){stop();if(Date.now()-PLS.noclk<400)return;plsPrev(b.dataset.plst);return}
 /* the composer's own "photo or file" picker: drop the caret first, so the keyboard does not come back by itself (and move the sheet again) when the system picker closes */
 if(tg.closest(".sheet.cp label.cpadd")){var ae=document.activeElement;if(ae&&ae!==document.body&&ae.closest&&ae.closest(".sheet.cp")&&ae.blur)ae.blur()}},true);
document.addEventListener("keydown",function(e){var k=e.key,tg=e.target;
 if(plsMenuOpen()){var B=[].slice.call($("chm").querySelectorAll("button")),i=B.indexOf(document.activeElement);
  if(k==="ArrowDown"||k==="ArrowUp"){e.preventDefault();B[i<0?(k==="ArrowDown"?0:B.length-1):(i+(k==="ArrowDown"?1:-1)+B.length)%B.length].focus()}
  else if(k==="Home"||k==="End"){e.preventDefault();B[k==="Home"?0:B.length-1].focus()}
  else if(k==="Escape"){e.preventDefault();e.stopPropagation();plsMenuShut(true)}
  else if(k==="Tab")plsMenuShut(false);
  return}
 if(k==="Escape"&&$("plsvp")){e.preventDefault();e.stopPropagation();unlayer("plsvp");return}
 if(!CP||!tg||!tg.classList||!tg.classList.contains("plst"))return;var key=tg.dataset.plst,old=key.charAt(0)==="o"&&!cpfind(key);
 if(k==="Enter"||k===" "){e.preventDefault();plsPrev(key)}
 else if((k==="Delete"||k==="Backspace")&&!old){e.preventDefault();var K=plsMedList().map(function(m){return m.k}),nx=K[K.indexOf(key)+1]||K[K.indexOf(key)-1];cprm(key);if(nx)plsFocus(nx)}
 else if(k==="ArrowLeft"||k==="ArrowRight"){e.preventDefault();if((e.altKey||e.shiftKey)&&!old)plsMove(key,k==="ArrowLeft"?-1:1);else{var sb=k==="ArrowLeft"?tg.previousElementSibling:tg.nextElementSibling;if(sb&&sb.focus)sb.focus()}}},true);
/* reorder: mouse = drag past 6 px; touch / pen = hold 350 ms, then drag. The tile is moved in the DOM while dragging; the order is committed on release */
function plsDragOn(d){d.on=true;PLS.drag=d;d.el.classList.add("drag");try{d.el.setPointerCapture(d.id)}catch(_){}}
function plsDragEnd(e){var d=PLS.dg;if(!d||e&&e.pointerId!==d.id)return;clearTimeout(d.t);PLS.dg=null;if(!d.on)return;PLS.drag=null;d.el.classList.remove("drag");PLS.noclk=Date.now();
 var el=$("plsmed");if(!el||!CP)return;w1OrderKeys([].map.call(el.querySelectorAll(".plst"),function(z){return z.dataset.plst}))}
document.addEventListener("pointerdown",function(e){var tl=e.target.closest&&e.target.closest("#plsmed .plst");if(!tl||e.target.closest("button")||e.button>0||!CP||CP.busy)return;
 var d={el:tl,id:e.pointerId,x:e.clientX,y:e.clientY,on:false,touch:e.pointerType!=="mouse"};PLS.dg=d;if(d.touch)d.t=setTimeout(function(){if(PLS.dg===d)plsDragOn(d)},350)},true);
/* 手势例外：缩略格拖动换序（指针坐标换成插入位置） */
function plsDragMove(e){var d=PLS.dg;if(!d||e.pointerId!==d.id)return;var dx=e.clientX-d.x,dy=e.clientY-d.y;
 if(!d.on){if(d.touch){if(Math.abs(dx)>8||Math.abs(dy)>8){clearTimeout(d.t);PLS.dg=null}return}if(Math.abs(dx)<6)return;plsDragOn(d)}
 var el=$("plsmed");if(!el)return;var r0=el.getBoundingClientRect(),o=document.elementFromPoint(Math.max(r0.left+2,Math.min(r0.right-2,e.clientX)),r0.top+r0.height/2);o=o&&o.closest&&o.closest(".plst");
 if(o&&o!==d.el&&o.parentNode===el){var r=o.getBoundingClientRect();el.insertBefore(d.el,e.clientX>r.left+r.width/2?o.nextSibling:o)}}
document.addEventListener("pointermove",plsDragMove,true);
document.addEventListener("pointerup",plsDragEnd,true);document.addEventListener("pointercancel",plsDragEnd,true);
/* ---- visual viewport: what is really visible while the keyboard is up (the layout viewport does not shrink on iOS, and may be panned) ---- */
/* 键盘上抬后可见区域（--vvh／--vvt、kbpan）：外壳层，已移到 nweb.tpl.html 的 vvSync（visualViewport 只在外壳读） */

/*@@seg:j03*/
/* ---- 发布 / 编辑面板。附件选好就开始传（带进度），失败的可以重试或移除；全部传完才能发 ---- */
function compose(p){var ed=p&&p.id?p:null;CP={edit:ed?ed.id:null,from:$("pdv")?PD.id:null,mood:!!(p&&p.mood),text:ed?ed.content:p&&p.mood?"":cpdraft0(),vis:ed?Math.max(0,VISK.indexOf(ed.visibility)):(S.set.postvis==null?1:S.set.postvis),atts:[],old:ed?ed.attachments:[],busy:false,n:0,loc:ed&&ed.location?locreq(ed.location):null,locCh:false,sug:null,rel:[],relCh:false,dt:"",moreOpen:false};
 if(T056.opening){var t056Open=T056.opening;T056.opening=null;if(t056Open.post&&ed&&t056Open.post.id===ed.id){CP.t056=t056Open.candidate;CP.t056Draft=true;CP.t056Post=ed.id;CP.t056PostRev=Number.isSafeInteger(ed.rev)?ed.rev:1;CP.vis=1}else{CP.t056=t056Open.candidate||t056Open;CP.text=CP.t056.draft}}CP.vis0=CP.vis;if(CP.vis===2&&!ed&&CFG.posts.disallowPublicVisibility)CP.vis=1;OV.f=function(){cpdraw()};OV.after=null;cpdraw();if(!ed)editorComposeLoad(CP);t056Paint();t056Load(true);cprelload();cpsuggest();API.posts.cfg().then(function(ch){if(CP)cploc();if(ch&&CP){if(CP.vis===2&&CP.vis0!==2&&CFG.posts.disallowPublicVisibility)CP.vis=1;cpvisdraw();cplim()}},noop)}
function cpdraw(){if(!CP)return;var ta=$("cpt");if(ta)CP.text=ta.value;var ed=!!CP.edit;
 ov('<div class="sheetwrap" data-cpx="1"><section class="glass sheet cp" role="dialog" aria-modal="true" aria-label="'+t(ed?"posts.edit":"posts.compose")+'"><header><button data-cpx="1" style="color:inherit">'+t("common.cancel")+"</button><b>"+t(ed?"posts.edit":CP.mood?"journal.newMood":"posts.compose")+
  '</b><button id="cppub" data-cppub="1" class="cppubv">'+cppubL(ed)+'</button></header><div class="cpbody">'+(pmon()?'<div id="cpbar" hidden></div><div id="cped" class="cped" hidden></div>':"")+'<textarea id="cpt" placeholder="'+t(CP.mood?"journal.moodPlaceholder":"posts.placeholder")+'" aria-label="'+t("posts.content")+'">'+imesc(CP.text)+'</textarea><div class="cplimw"><span class="cplim" id="cplim" aria-live="polite" hidden></span></div><div class="cploc" id="cploc"></div><div id="cprel" class="cprelw">'+cprelrow()+'</div>'+
  '<div class="cpvis"><span>'+t("posts.vis.title")+'</span><div id="cpvis"></div></div>'+(ed?'':'<div class="t155" id="w1cp"></div>')+'<div id="cpatts" class="cpatts"></div>'+
  (ed?(CP.old.length?'<div class="gn">'+t("posts.attKeep")+"</div>":"")+('<div class="acts cpacts cpadds">'+(geoOn()?cplocbtn():"")+cprelbtn()+"</div>"):'<div class="acts cpacts cpadds"><label class="cpadd" tabindex="0">'+IC.clip+"<span>"+t("posts.attPick")+'</span><input type="file" id="cpfile" multiple hidden></label><label class="cpadd" tabindex="0">'+IC.vxcam+"<span>"+t("posts.attShoot")+'</span><input type="file" id="cpfile2" accept="image/*" capture="environment" hidden></label><button type="button" class="cpadd" data-cplink="1">'+IC.link2+"<span>"+t("posts.ext.btn")+"</span></button>"+cplocbtn()+cprelbtn()+'<button type="button" class="cpadd" data-cptag="1">'+IC.tag+"<span>"+t("posts.attTag")+"</span></button>"+'</div>')+cpmore()+
  (CP.mood?'<div class="acts cpacts"><button type="button" class="cpadd" data-journal-private>'+IC.lock+t("journal.privateSave")+'</button></div>':"")+'<div class="gn err cperr" id="cperr" role="alert"></div></div></section></div>');cpvisdraw();cpatts();cploc();cpedMount()}
function cppubL(ed){var j=CP&&CP.vis>=0&&CP.vis<3?CP.vis:1,vi=[IC.lock,IC.users,IC.globe][j],vl=CP.t056Draft?t("settings.user.post_visibility.option.workspace"):t(SXVIS[j]);return ed&&!CP.t056Draft?vi+"<span>"+t("posts.save")+"</span>":CP.t056Draft?vi+"<span>"+vl+"</span>"+IC.send:IC.send+"<span>"+t("posts.publish")+"</span>"}   /* T-293 ④：发布钮只管发布；谁能看在面板里的三枚图标上 */
function cpvisdraw(){editorComposePaint();var pb=$("cppub");if(pb&&CP){var ed0=!!CP.edit,publishDraft=!!CP.t056Draft,vl=publishDraft?t("settings.user.post_visibility.option.workspace"):t(SXVIS[CP.vis>=0&&CP.vis<3?CP.vis:1]);pb.innerHTML=cppubL(ed0);pb.setAttribute("aria-label",t(ed0&&!publishDraft?"posts.save":"posts.publish")+" · "+vl)}var el=$("cpvis");if(el)el.innerHTML=segm({id:"cpvis",aria:t("posts.vis.title"),opts:SXVIS.map(function(x,j){return{k:{"data-cpvis":j},ic:[IC.lock,IC.users,IC.globe][j],t:t(x),on:CP.vis===j,dis:j===2&&CFG.posts.disallowPublicVisibility&&CP.vis0!==2}})})}
var t056Cpvisdraw0=cpvisdraw;cpvisdraw=function(){t056Cpvisdraw0();if(CP&&CP.t056Draft){var seg=$("cpvis"),group=seg&&seg.closest(".cpvis");if(seg&&group){seg.innerHTML=segm({id:"cpvis",aria:t("posts.vis.title"),dis:true,opts:[{k:{},ic:IC.users,t:t("settings.user.post_visibility.option.workspace"),on:true}]})}}};function cperr(m){var e=$("cperr");if(e)e.textContent=m||""}
function cpatts(){var el=$("cpatts");if(!el||!CP)return;
 el.innerHTML=CP.old.map(function(a){return'<div class="cpa old">'+(/^image\//.test(a.type)&&a.url?'<i style="background-image:url(&quot;'+mdesc(a.url)+'&quot;)"></i>':'<i class="cpf'+(a.cls?" "+a.cls:"")+'">'+(a.cls?"":IC.file)+"</i>")+"<span><b>"+imesc(a.filename)+"</b><small>"+(a.external?t("posts.ext.badge"):fsize(a.size))+'</small></span><button data-cpren="o'+mdesc(a.id)+'" aria-label="'+t("posts.att.rename")+'">'+IC.pen+"</button></div>"}).join("")+
  CP.atts.map(function(x){var pc=Math.round(x.prog*100);return'<div class="cpa'+(x.st==="err"?" err":"")+'">'+(x.prev?'<i style="background-image:url(&quot;'+x.prev+'&quot;)"></i>':'<i class="cpf">'+IC.file+"</i>")+
   "<span><b>"+imesc(x.file.name)+"</b><small>"+(x.st==="up"?t("posts.attUploading",{n:pc}):x.st==="err"?imesc(errText(x.err)):x.ext?t("posts.ext.badge"):fsize(x.file.size))+"</small>"+(x.st==="up"?'<u><b style="width:'+pc+'%"></b></u>':"")+"</span>"+
   (x.st==="err"?'<button data-cpretry="'+x.k+'" aria-label="'+t("common.retry")+'">'+IC.refresh+"</button>":"")+(x.st==="ok"?'<button data-cpren="'+x.k+'" aria-label="'+t("posts.att.rename")+'">'+IC.pen+"</button>":"")+'<button data-cprm="'+x.k+'" aria-label="'+t("common.delete")+'">'+IC.x+"</button></div>"}).join("");
 var b=$("cppub"),up=CP.atts.some(function(x){return x.st==="up"});if(b)b.disabled=CP.busy||up;if(up)cperr("");cplim();glassUp()}
function cpup(x){x.st="up";x.prog=0;x.err=null;var u=API.posts.upload(x.file,function(f){if(x.st==="up"){x.prog=f;cpatts()}});x.abort=u.abort;
 u.p.then(function(a){x.st="ok";x.att=a;if(a&&a.gps&&isFinite(a.gps.lat)&&isFinite(a.gps.lng)){x.gps={lat:+a.gps.lat,lng:+a.gps.lng,src:"server"};if(LP)gpRows()}cpatts()},function(e){if(e.code==="aborted")return;x.st="err";x.err=e;cpatts()})}
function cpadd(files){if(!CP)return;[].forEach.call(files||[],function(f){var x={k:"a"+(++CP.n),file:f,prev:/^image\//.test(f.type)?URL.createObjectURL(f):null,st:"up",prog:0};CP.atts.push(x);cpup(x);exifGps(f).then(function(g){if(g&&!(x.gps&&x.gps.src==="server")){x.gps=g;if(LP)gpRows()}})});cpatts()}
function cpfind(k){for(var i=0;i<CP.atts.length;i++)if(CP.atts[i].k===k)return CP.atts[i];return null}
function cprm(k){var x=cpfind(k);if(!x)return;if(x.st==="up"&&x.abort)x.abort();if(x.st==="ok"&&x.att)API.posts.discard(x.att.id);if(x.prev)URL.revokeObjectURL(x.prev);CP.atts.splice(CP.atts.indexOf(x),1);cpatts()}
function cpretry(k){var x=cpfind(k);if(x){cpup(x);cpatts()}}
function cpclose(){if(CP&&CP.ed){try{CP.ed.destroy()}catch(_){}if(!CP.edit&&!CP.t056&&!CP.mood)try{clearTimeout(CP.dt0);localStorage.removeItem(dkey())}catch(_){}}var fr=CP&&CP.from;CP=null;shut();if(fr)post(fr,true)}
function cpcancel(){if(!CP)return;var tx=$("cpt")?$("cpt").value.trim():"",dirty=!CP.edit&&(tx||CP.atts.length);
 var go=function(){if(!CP)return;CP.atts.forEach(function(x){if(x.st==="up"&&x.abort)x.abort();if(x.st==="ok"&&x.att)API.posts.discard(x.att.id);if(x.prev)URL.revokeObjectURL(x.prev)});cpclose()};
 if(dirty)ask2(t("posts.discardTitle"),t("posts.discardText"),t("posts.discard"),go);else go()}
/* T236 post jobs: the draft, not the visible composer, owns the readiness wait. */
var momentJobs=new Map(),momentLoaded="";
function momentItem(x){return !x.lib&&(x.localId?x:x.local&&x.local.localId?x.local:null)}
function momentValid(j){return momentJobs.get(j.id)===j&&t056Valid(j.epoch,j.uid)}
function momentPrefix(){return dkey()+":moment:v1:"}
// The plain-text composer draft cannot hold receipts; the photo outbox automatically sends on startup.
// Keep independent, account-scoped records under the composer namespace. Never serialize a whole CP/File/bridge result.
function momentFields(obj,keys){if(!obj)return null;var o={};keys.split(" ").forEach(function(k){var v=obj[k];if(["string","number","boolean"].includes(typeof v))o[k]=v});return o}
function momentSnapshot(j){var d=j.draft, draft=momentFields(d,"text vis mood dt n locCh relCh moreOpen from");
  draft.old=[];draft.rel=(d.rel||[]).map(function(r){return Object.assign(momentFields(r,"id snippet"),{author:momentFields(r.author,"id displayName username")})});
  draft.loc=momentFields(d.loc,"placeholder latitude longitude category address source sourceId hideCoords");draft.emb=momentFields(d.emb,"svc id t label line title sub cls");draft.w1Participants=(d.w1Participants||[]).slice();
  draft.atts=d.atts.map(function(x){var local=x.local||(!x.lib&&x.localId?x:null);return Object.assign(momentFields(x,"k st name type takenAt dur prog ext momentFailed"),{
    file:momentFields(x.file||x.att||local,"name size type")||{},local:momentFields(local,"scope localId type name takenAt duration"),
    lib:momentFields(x.lib,"source id type name takenAt duration w h lat lng"),att:momentFields(x.att,"id source libraryId libKind type filename size width height external"),gps:momentFields(x.gps,"lat lng src")})});
  return {id:j.id,phase:j.phase,uid:j.uid,scope:j.scope,geo:j.geo,candidate:j.candidate,draft:draft,input:Object.assign({},j.input,{loc:draft.loc})}
}
function momentSave(j){localStorage.setItem(momentPrefix()+j.id,JSON.stringify(momentSnapshot(j)))}
function momentRestore(){var uid=t056Uid(),key=JSON.stringify([uid,T056.epoch]);if(momentLoaded===key)return;momentJobs.clear();if(!uid){momentLoaded=key;return}
  try{var prefix=momentPrefix();for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(!k||!k.startsWith(prefix))continue;
    try{var j=JSON.parse(localStorage.getItem(k));if(!j||j.uid!==uid||!/^[-a-z0-9]+$/i.test(j.id)||k!==prefix+j.id||!Array.isArray(j.draft.atts))continue;
      j.epoch=T056.epoch;j.error=true;momentJobs.set(j.id,j)}catch(_){}
  }momentLoaded=key}catch(_){}
}
function momentUnknown(){return t("moment.unknown")}
function momentRows(){var html="";momentJobs.forEach(function(j){
  if(!momentValid(j))return;var entries=j.draft.atts,n=entries.filter(function(x){return !momentItem(x)}).length;
  var unknown=j.phase==="sending",label=unknown?(j.running?t("posts.publish"):momentUnknown()):j.error?t("pc.ob.err"):t("pc.ob.orig",{d:n,t:entries.length});
  var title=j.draft.text.trim()||entries[0]?.file?.name||t("posts.compose");html+='<div class="pmore"><b>'+imesc(title.slice(0,64))+'</b><span>'+imesc(label)+'</span>';
  entries.forEach(function(x,i){var state=!momentItem(x)?t("moment.ready"):x.momentFailed?t("moment.failed"):t("moment.waiting");html+='<small>'+imesc((x.local?.name||x.file?.name||x.att?.filename||x.name||String(i+1))+" · "+state)+'</small>'});
  if(j.error&&!j.running){if(!unknown)html+='<button class="glass cap txt press" data-moment-job="'+j.id+'">'+t("common.retry")+'</button><button class="glass cap txt press" data-moment-edit="'+j.id+'">'+t("posts.edit")+'</button>';
    html+='<button class="glass cap txt press" data-moment-dismiss="'+j.id+'">'+t("common.delete")+'</button>'}html+='</div>';
});return html}
var momentContent0=pcontent;pcontent=function(){momentRestore();return (momentJobs.size?'<section id="moment-post-jobs" aria-live="polite">'+momentRows()+'</section>':'')+momentContent0()};
function momentPaint(){var node=$("moment-post-jobs");if(node)node.innerHTML=momentRows()}
// Mixed-picker library items are Immich assets; the server treats an unlabelled video as Emby.
function momentPayload(j){
  var media=[],ids=[],atts=[],order=[],seenLibrary=new Set();
  j.draft.atts.forEach(function(x){var a=x.att,lib=x.lib;
    if(lib){if(seenLibrary.has(lib.id))return;seenLibrary.add(lib.id)}
    var m=lib?{source:"library",provider:"immich",id:lib.id,type:lib.type}:{id:a.id};
    if(j.geo&&x.gps){m.lat=plsR5(x.gps.lat);m.lng=plsR5(x.gps.lng)}if(x.takenAt)m.takenAt=x.takenAt;
    media.push(m);atts.push(a);if(!lib)ids.push(a.id);order.push(lib?"l"+lib.id:"o"+a.id);
  });return Object.assign({},j.input,{_momentSnapshot:true,media:media,ids:ids,atts:atts,mediaOrder:order});
}
// A foreground page can share this origin with another tab. Recheck the durable record inside the same lock as the create fence.
async function momentLock(j,fn){if(!navigator.locks)throw Error("storage_lock_unavailable");var key=momentPrefix()+j.id;
  return navigator.locks.request(key,{ifAvailable:true},async function(lock){if(!lock||!momentValid(j))return;
    var disk=JSON.parse(localStorage.getItem(key));if(!disk){momentJobs.delete(j.id);return}if(disk.uid!==j.uid)return;
    if(disk.phase==="sending")j.phase="sending";return fn(key,disk)
  })}
async function momentScope(j){if(!j.scope)throw Error("account_unverified");var r=await NWEB_NATIVE_CALL("moment.mediaList",{probe:true});if(r.scope!==j.scope||!momentValid(j))throw Error("account_unverified")}
function momentCandidate(j){if(!j.candidate)return null;var c=j.draft.t056||T056.items.find(function(x){return x.id===j.candidate.id&&x.source===j.candidate.source});if(!c||!t056Valid(c.epoch,c.account))throw Error("candidate_unavailable");return c}
async function momentRun(j,edited){
  if(!momentValid(j)||j.running||j.phase==="sending")return;j.running=true;j.error=false;momentPaint();
  try{await momentLock(j,async function(key,disk){
    if(j.phase==="sending"){j.error=true;return}var saved=JSON.stringify(disk);
    if(edited){if(CP!==edited.draft)return;if(CP.momentBase!==saved){cperr(t("pc.ob.err"));return}
      Object.assign(j,edited);momentSave(j);momentDetach(j.draft)
    }else if(JSON.stringify(momentSnapshot(j))!==saved){
      // A different tab may have saved a newer draft, not just newer receipts.
      var card=j.draft.t056;Object.assign(j,disk);if(card)j.draft.t056=card
    }
    await momentScope(j);var candidate=momentCandidate(j);
    var results=await Promise.allSettled(j.draft.atts.filter(momentItem).map(async function(x){
      var item=momentItem(x);try{x.momentFailed=false;momentPaint();if(item.scope!==j.scope)throw Error("account_unverified");var r=await window.momentLocalReady(item);
        if(!momentValid(j))return;if(!r||typeof r.id!=="string"||!r.id.trim())throw Error("missing_asset");
        x.lib=r;x.st="ok";x.takenAt=x.takenAt||r.takenAt;if(!x.gps&&r.lat!=null&&r.lng!=null)x.gps={lat:r.lat,lng:r.lng};
        x.att={id:"lib:"+r.id,source:"library",libraryId:r.id,libKind:r.type,type:r.type==="video"?"video/mp4":"image/jpeg",filename:r.name||item.name||"",size:0,url:r.thumbUrl||null,thumbnailUrl:r.thumbUrl||null};
      }catch(e){x.momentFailed=true;throw e}finally{if(momentValid(j)){momentSave(j);momentPaint()}}
    }));
    if(!momentValid(j))return;if(results.some(function(r){return r.status==="rejected"}))throw Error("media_not_ready");
    await momentScope(j);if(!momentValid(j))return;var payload=momentPayload(j);j.phase="sending";try{momentSave(j)}catch(e){j.phase="waiting";throw e}
    var np;try{np=await t056CreatePost(candidate,payload);if(!np||!np.id)throw Error("missing_post_receipt")}catch(e){
      if(momentValid(j)&&[400,401,403,404,409,413,415,422,429].includes(e.status)){j.phase="waiting";momentSave(j)}throw e
    }
    localStorage.removeItem(key);if(!momentValid(j))return;momentJobs.delete(j.id);if(candidate)t056Published(candidate);
    if(journalScope())journalReload();else if(S.g===2&&!["fav","archived"].includes(pkid()[5])&&!PS.items.some(function(p){return p.id===np.id}))PS.items.unshift(pnorm(np));
    draw(true);toast(t("posts.published"));
  })}catch(e){if(momentValid(j))j.error=true}
  finally{j.running=false;if(momentValid(j)){j.error=true;momentPaint()}else if(momentJobs.get(j.id)===j)momentJobs.delete(j.id)}
}
function momentDetach(draft){clearTimeout(draft.dt0);if(draft.ed){try{draft.ed.destroy()}catch(_){}draft.ed=null}if(!draft.t056&&!draft.mood)try{localStorage.removeItem(dkey())}catch(_){}
  cseClose();CP=null;OV.after=null;shut();S.g=2;draw(true)
}
// Cancelling an edit or removing a staged attachment must not invalidate the previous durable checkpoint.
var momentDiscard0=API.posts.discard;API.posts.discard=function(id){if(CP?.momentHeld?.has(id))return;return momentDiscard0.apply(this,arguments)};
function momentStart(draft,tx){momentRestore();var uid=t056Uid();if(!uid)return;
  if(!navigator.locks||!crypto.randomUUID){cperr(t("moment.unsafe"));return}
  var fields={draft:draft,geo:plsGeoOn(),input:{content:tx,visibility:VISK[draft.vis],loc:draft.loc,dt:cpdtiso(),rel:(draft.rel||[]).map(function(x){return x.id}),participants:(draft.w1Participants||[]).slice()}};
  if(draft.momentOwner){var old=draft.momentOwner;if(!momentValid(old)){cperr(t("pc.ob.err"));return}return momentRun(old,fields)}
  var local=draft.atts.map(momentItem).find(Boolean),j=Object.assign(fields,{id:crypto.randomUUID(),epoch:T056.epoch,uid:uid,phase:"waiting",scope:local&&local.scope,candidate:momentFields(draft.t056,"id source")});
  try{momentSave(j)}catch(_){cperr(t("moment.unsaved"));return}momentJobs.set(j.id,j);momentDetach(draft);return momentRun(j)
}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-moment-job],[data-moment-edit],[data-moment-dismiss]");if(!b)return;
  var j=momentJobs.get(b.dataset.momentJob||b.dataset.momentEdit||b.dataset.momentDismiss);if(!j||!j.error||!momentValid(j)||j.running)return;
  if(b.dataset.momentJob){momentRun(j);return}if(b.dataset.momentDismiss){ask2(t("posts.discardTitle"),t("posts.discardText"),t("posts.discard"),function(){momentLock(j,function(key){localStorage.removeItem(key);momentJobs.delete(j.id);momentPaint()}).catch(function(){toast(t("pc.ob.err"))})});return}
  if(CP||j.phase==="sending")return;momentLock(j,async function(key,disk){await momentScope(j);if(CP||!momentValid(j)||j.phase==="sending")return;var candidate=momentCandidate(j);var baseline=JSON.stringify(disk);CP=disk.draft;CP.momentOwner=j;CP.momentBase=baseline;CP.momentHeld=new Set(CP.atts.map(function(x){return x.att?.id}).filter(Boolean));CP.t056=candidate;OV.f=function(){cpdraw()};OV.after=null;cpdraw()}).catch(function(){toast(t("pc.ob.err"))});
});
function cppub(){if(!CP||CP.busy)return;var authoring=CP;var tx=cseJoin($("cpt").value.trim());if(CP.mood&&tx)tx+="\n\n#"+t("journal.moodTag");CP.text=$("cpt").value;
 if(CP.atts.some(function(x){return x.st==="up"}))return;if(CP.atts.some(function(x){return x.st==="err"})){cperr(t("posts.err.attFailed"));return}
 if(!tx&&!CP.atts.length&&!CP.old.length){cperr(t("err.c.empty_post"));return}if(plim(tx).over){cperr(t("err.c.content_too_long"));return}
 if(!CP.edit&&(CP.momentOwner||CP.atts.some(momentItem)))return momentStart(CP,tx);
 CP.busy=true;cpatts();var ed=CP.edit,vis=VISK[CP.vis];
 (ed?API.posts.update(ed,cpch(tx,vis)):t056CreatePost(CP.t056,{content:tx,visibility:vis,loc:CP.loc,rel:(CP.rel||[]).map(function(x){return x.id}),dt:cpdtiso(),ids:CP.atts.map(function(x){return x.att.id}),atts:CP.atts.map(function(x){return x.att})}))
  .then(function(np){if(authoring.t056){t056Published(authoring.t056);if(CP!==authoring)return}np=pnorm(np);if(journalScope())journalReload();if(ed)pput(np);else{var tab=pkid()[5];if(S.g===2&&tab!=="fav"&&tab!=="archived"){PS.items.unshift(np);draw(true)}}cpclose();toast(t(ed&&!authoring.t056Draft?"posts.saved":"posts.published"))},
   function(e){if(!CP)return;CP.busy=false;cpatts();cperr(errText(e))})}
document.addEventListener("change",function(e){if(e.target.id==="cpfile"||e.target.id==="cpfile2"){cpadd(e.target.files);e.target.value=""}});   /* 选了什么文件就原样上传（不经 canvas、不压缩、不转格式）；照片用 accept="image/*"，iPhone 从相册选 HEIC 时由系统转成 JPEG */
document.addEventListener("keydown",function(e){if((e.key==="Enter"||e.key===" ")&&e.target.classList&&e.target.classList.contains("cpadd")){if(e.target.matches("button[data-moment-open],#momentpick button[data-more]"))return;e.preventDefault();var f=e.target.querySelector("input");f&&f.click()}});
/*@@seg:j04*/
/* ================= 所见即所得的动态编辑器（kit/editor：ProseMirror，存储仍是 Markdown） =================
   只在 prototype 构建里有编辑器代码（#pmjs，gzip＋base64，打开发布面板时才解开执行）；里程碑 2 起各个构建都带（真实模式也用）；解不开时退回 textarea。
   编辑器把 Markdown 写回隐藏的 #cpt（发布、字数上限、放弃确认都照旧读它）。新动态的草稿（Markdown）存在本机，发布或放弃后删掉。 */
var PMP=null,EDIC={heading:{{I:heading}},bold:{{I:bold}},italic:{{I:italic}},strikethrough:{{I:strikethrough}},code:{{I:code}},link:{{I:link}},list:{{I:list}},"list-ordered":{{I:list-ordered}},"list-todo":{{I:list-todo}},"text-quote":{{I:text-quote}},"square-code":{{I:square-code}},table:{{I:table}},minus:{{I:minus}},"undo-2":{{I:undo-2}},"redo-2":{{I:redo-2}},"file-code":{{I:file-code}},"external-link":{{I:external-link}},pencil:{{I:pencil}},unlink:{{I:unlink}},"between-horizontal-end":{{I:between-horizontal-end}},"between-vertical-end":{{I:between-vertical-end}},"text-align-start":{{I:text-align-start}},"text-align-center":{{I:text-align-center}},"text-align-end":{{I:text-align-end}},"trash-2":{{I:trash-2}},"corner-down-left":{{I:corner-down-left}}};
function pmon(){var s=$("pmjs");return brandFeature("editor")&&!!(window.NWEDIT||s&&s.textContent.trim().length>100)}
function pmload(){if(window.NWEDIT)return Promise.resolve(window.NWEDIT);if(PMP)return PMP;var s=$("pmjs");if(!s||!window.DecompressionStream)return Promise.reject(aerr(0,"editor_unsupported"));
 var b=atob(s.textContent.trim()),a=new Uint8Array(b.length);for(var i=0;i<b.length;i++)a[i]=b.charCodeAt(i);
 PMP=new Response(new Blob([a]).stream().pipeThrough(new DecompressionStream("gzip"))).text().then(function(js){var e=document.createElement("script");e.textContent=js;document.head.appendChild(e);s.textContent="";if(!window.NWEDIT)throw aerr(0,"editor_unsupported");return window.NWEDIT})
  .then(null,function(e){PMP=null;throw e});return PMP}
/* 手机（窄屏或触屏小屏：Duo 外屏、Fold 外屏、手机）工具条贴在键盘上方；宽屏（桌面、iPad、Fold 内屏）在编辑区上方 */
function pmbot(){var o=dqTier(),w=o.use;return w<600||matchMedia("(pointer:coarse)").matches&&Math.min(w,o.uh)<600}
function dkey(){return"nweb-draft:"+(meU()?meU().id:"-")}
function cpdraft0(){if(!pmon())return"";try{return localStorage.getItem(dkey())||""}catch(_){return""}}
function cpdraft(){if(!CP||CP.edit||CP.t056||CP.mood||!CP.ed)return;clearTimeout(CP.dt0);var owner=CP;CP.dt0=setTimeout(function(){if(CP!==owner)return;try{var v=$("cpt")&&$("cpt").value;if(v&&v.trim())localStorage.setItem(dkey(),v);else localStorage.removeItem(dkey())}catch(_){}},400)}
/* 编辑器宽屏工具条的优先级（数小的先收）：分隔线 1、公式 2、表格 3、代码块 4、引用 5、重做 6、任务 7、有序 8、无序 9、删除线 10、行内代码 11、链接 12、斜体 13、粗体 14；
   永不收：标题、撤销、Markdown 源码、「…」 */
var CPBP={hr:1,mb:2,tb:3,cb:4,q:5,re:6,task:7,ol:8,ul:9,s:10,c:11,a:12,i:13,b:14};
function cpbarFold(bar){var bm=bar.querySelector(".pmbm");if(!bm||bm.querySelector(".fgmore"))return;bm.classList.add("pmfold");
 var mb=document.createElement("button");mb.type="button";mb.className="fgmore";mb.tabIndex=-1;mb.setAttribute("aria-label",t("common.more"));mb.setAttribute("aria-haspopup","menu");mb.hidden=true;mb.innerHTML=IC.more;bm.appendChild(mb);
 [].forEach.call(bm.querySelectorAll("[data-pmb]"),function(b){var p=CPBP[b.dataset.pmb];if(p)b.dataset.pri=String(p);else b.setAttribute("data-keep","")});
 fgReg({id:"cpbar",more:mb,dead:function(){return!document.contains(bm)},watch:function(){return[bm]},on:function(){return document.contains(bm)},items:function(){return[].slice.call(bm.querySelectorAll("[data-pmb]"))},fits:function(){return bm.scrollWidth<=bm.clientWidth+1}})}
/* 多选操作条：靠后的操作先收（数小的先收），「…」在后缘 */
/*@@seg:j05*/
/* 正文滚动区里保持光标可见：打字、获得焦点、键盘弹出让正文变矮时都补滚（窄屏和宽屏共用） */
function cpReveal(sh,body,ed){
 function reveal(){requestAnimationFrame(function(){var view=ed.view;if(!sh.isConnected||!view.hasFocus()||!view.state.selection.empty)return;
  var r=view.coordsAtPos(view.state.selection.head),b=body.getBoundingClientRect();if(r.bottom>b.bottom-8)body.scrollTop+=r.bottom-b.bottom+8;else if(r.top<b.top+8)body.scrollTop+=r.top-b.top-8})}
 body.addEventListener('input',reveal);body.addEventListener('focusin',reveal);var size=new ResizeObserver(function(){if(sh.isConnected)reveal();else size.disconnect()});size.observe(body);return reveal
}
function cpCompactFormat(sh,bar,ed){
 var body=sh.querySelector('.cpbody'),btn=document.createElement('button'),suggestion=sh.querySelector(':scope > #t056-compose');
 if(suggestion)body.prepend(suggestion);
 btn.id='cpformat';btn.type='button';btn.className='glass cap txt press';btn.setAttribute('aria-controls','cpbar');
 function expanded(on){bar.hidden=!on;btn.textContent=t(on?'chat.live.collapse':'ed.toolbar');btn.setAttribute('aria-expanded',String(on))}
 var reveal=cpReveal(sh,body,ed);
 var editing=false;btn.onpointerdown=function(){editing=body.contains(document.activeElement)};btn.onmousedown=function(e){e.preventDefault()};btn.onclick=function(){expanded(bar.hidden);if(editing)ed.focus();editing=false;reveal()};sh.querySelector('header').insertBefore(btn,$('cppub'));expanded(false)
}
/* 宽屏（顶部工具）：格式栏移出滚动区固定在标题下，建议卡并入正文一起滚；横屏 iPad 弹键盘面板变矮时，格式栏、正文和光标仍可见（T-235） */
function cpWideFormat(sh,bar,ed){
 var body=sh.querySelector('.cpbody'),suggestion=sh.querySelector(':scope > #t056-compose');
 if(suggestion)body.prepend(suggestion);sh.classList.add('cpwide');sh.insertBefore(bar,body);cpReveal(sh,body,ed)
}
function cpedMount(){if(!CP||!pmon())return;var me=CP,ta=$("cpt"),box=$("cped"),bar=$("cpbar");if(!ta||!box||!bar)return;
 pmload().then(function(E){if(CP!==me||!document.contains(box))return;if(CP.ed){try{CP.ed.destroy()}catch(_){}CP.ed=null}var bot=pmbot(),sh=box.closest(".sheet");
  CP.ed=E.create({mount:box,md:ta.value,t:t,ic:function(n){return EDIC[n]||""},mrow:mrow,render:function(s){return md(s)},preview:mdpreview,placeholder:t(CP.mood?"journal.moodPlaceholder":"posts.placeholder"),lang:LANGS[LANG].html,bar:bar,barMode:bot?"bottom":"top",
   onChange:function(v){ta.value=v;cplim();cpdraft();if(CP&&CP.sug){CP.sug=null;cploc()}},onSubmit:function(){cppub()},onFiles:function(f){if(CP&&!CP.edit)cpadd(f)},
   tags:function(){return API.posts.tags("count").then(function(r){return(r&&r.items||[]).map(function(x){return x.tag})})}});
  ta.hidden=true;box.hidden=false;bar.hidden=false;if(sh){sh.classList.add("pmcp",bot?"pmb":"pmt");if(bot){sh.appendChild(bar);if(!me.edit&&!me.mood)cpCompactFormat(sh,bar,me.ed)}else if(!me.edit&&!me.mood)cpWideFormat(sh,bar,me.ed)}if(!bot)cpbarFold(bar);glassUp()},
  function(){/* 解不开（老浏览器没有 DecompressionStream）：继续用 textarea */})}
/*@@seg:j06*/
/* ---- 回应 ---- */
function rxctx(id){var p=null;for(var i=0;i<PS.items.length;i++)if(PS.items[i].id===id)return{x:PS.items[i],post:PS.items[i]};if(PD.cache[id])return{x:PD.cache[id],post:PD.cache[id]};
 for(var j=0;j<PC.items.length;j++)if(PC.items[j].id===id){p=pfind(PC.pid);return{x:PC.items[j],post:p||{archived:false}}}return null}
function rxcan(x,post){var me=meU();return!!(me&&x.can&&x.can.react&&!post.archived&&!x.archived&&(CFG.posts||{}).allowReactions!==false)}
function prx(x,post){var me=meU(),R0=x.reactions||[],can=rxcan(x,post),id=mdesc(x.id);
 if(!R0.length)return'<div class="prx" data-rxo="'+id+'" hidden></div>';
 return'<div class="prx" data-rxo="'+id+'">'+R0.map(function(r){var n=r.count>99?"99+":String(r.count),lab=t("posts.rx.aria",{e:imesc(r.type),n:n}),tag=me?"button":"span";
   return"<"+tag+' class="rxc" data-rxt="'+mdesc(r.type)+'" data-rxid="'+id+'"'+(me?' aria-pressed="'+!!r.mine+'"'+(can?"":' aria-disabled="true"'):' role="img"')+' aria-label="'+lab+'"><span class="rxe">'+imesc(r.type)+"</span><span>"+n+"</span></"+tag+">"}).join("")+
  (can?'<button class="rxc rxadd" data-chm="rx" data-rxadd="'+id+'" aria-label="'+t("posts.rx.add")+'" aria-haspopup="menu">'+IC.smile+"</button>":"")+"</div>"}
function prxf(x,post){var id=mdesc(x.id),on=rxcan(x,post)&&!(x.reactions||[]).length;return'<span class="prxf" data-rxf="'+id+'">'+(on?'<button class="rxf" data-chm="rx" data-rxadd="'+id+'" aria-label="'+t("posts.rx.add")+'" aria-haspopup="menu">'+IC.smile+"</button>":"")+"</span>"}   /* 还没有任何回应时，「添加回应」放在卡片底栏（评论放在名字那一行），不单独占一行 */
function rxpaint(id){var c=rxctx(id);if(!c)return;[].forEach.call(document.querySelectorAll('[data-rxf="'+CSS.escape(id)+'"]'),function(el){var tmp=document.createElement("div");tmp.innerHTML=prxf(c.x,c.post);el.replaceWith(tmp.firstChild)});[].forEach.call(document.querySelectorAll('[data-rxo="'+CSS.escape(id)+'"]'),function(el){var tmp=document.createElement("div");tmp.innerHTML=prx(c.x,c.post);el.replaceWith(tmp.firstChild)})}
function rxtog(id,type,on){var c=rxctx(id);if(!c)return;var x=c.x;if(!rxcan(x,c.post))return;var old=(x.reactions||[]).map(function(r){return{type:r.type,count:r.count,mine:r.mine}}),L=old.map(function(r){return{type:r.type,count:r.count,mine:r.mine}}),r=L.filter(function(z){return z.type===type})[0];
 if(on==null)on=!(r&&r.mine);if(r&&!!r.mine===on)return;
 if(r){r.count+=on?1:-1;r.mine=on;if(r.count<=0)L.splice(L.indexOf(r),1)}else if(on)L.push({type:type,count:1,mine:true});
 x.reactions=L;delete RXW.cache[id];rxpaint(id);
 API.posts.react(id,type,on).then(function(rs){x.reactions=rs||[];rxpaint(id)},function(e){x.reactions=old;rxpaint(id);toast(errText(e))})}
function rxpick(b){var id=b.dataset.rxadd,c=rxctx(id);if(!c)return;var draw0=function(){var L=(CFG.posts||{}).reactions||[],mine={};(c.x.reactions||[]).forEach(function(r){if(r.mine)mine[r.type]=1});
  chmenu('<div class="rxgrid" role="group" aria-label="'+t("posts.rx.pick")+'">'+L.map(function(e){return'<button data-rxpick="'+mdesc(e)+'" data-rxid="'+mdesc(id)+'" aria-pressed="'+!!mine[e]+'" aria-label="'+mdesc(e)+'">'+imesc(e)+"</button>"}).join("")+"</div>",b,{k:"rx",mid:id,gap:6})};
 draw0();API.posts.cfg().then(function(ch){var M=$("chm");if(ch&&M&&!M.hidden&&M.dataset.k==="rx"&&M.dataset.mid===id&&document.contains(b))draw0()},noop)}   /* 先用手上的表情列表，同时问一次 /api/config：管理员刚改过就换成新的 */
/* 谁回应了：鼠标悬停 0.45 秒、或触屏长按 0.5 秒 */
function rxwho(btn){var id=btn.dataset.rxid,type=btn.dataset.rxt;if(!meU()||!id)return;var c=RXW.cache[id];
 var show=function(items){if(!document.contains(btn))return;var r=(items||[]).filter(function(x){return x.type===type})[0];if(!r||!r.users||!r.users.length){rxhide();return}
  var w=$("rxw");if(!w){w=document.createElement("div");w.id="rxw";w.className="glass cap rxw";w.setAttribute("role","tooltip");$("app").appendChild(w)}
  var names=r.users.map(function(u){return imesc(u.displayName||"?")}),more=r.count-r.users.length;
  w.innerHTML='<span class="rxe">'+imesc(type)+"</span><span>"+(more>0?t("posts.rx.whoMore",{names:flist(names),n:more}):flist(names))+"</span>";w.hidden=false;
  var rc=btn.getBoundingClientRect(),W=w.offsetWidth,H=w.offsetHeight,x=Math.max(10,Math.min(innerWidth-W-10,rc.left+rc.width/2-W/2)),y=rc.top-H-8;if(y<10)y=rc.bottom+8;w.style.left=x+"px";w.style.top=y+"px";glassUp()};
 if(c&&Date.now()-c.at<20000){show(c.items);return}
 API.posts.who(id).then(function(r){RXW.cache[id]={at:Date.now(),items:r.items||[]};show(r.items)},noop)}
function rxhide(){clearTimeout(RXW.t);var w=$("rxw");if(w)w.hidden=true}
document.addEventListener("pointerover",function(e){if(e.pointerType!=="mouse")return;var b=e.target.closest&&e.target.closest(".rxc[data-rxt]");if(!b)return;clearTimeout(RXW.t);RXW.t=setTimeout(function(){rxwho(b)},450)});
document.addEventListener("pointerout",function(e){if(e.pointerType!=="mouse")return;var b=e.target.closest&&e.target.closest(".rxc[data-rxt]");if(b&&!b.contains(e.relatedTarget))rxhide()});
document.addEventListener("pointerdown",function(e){rxhide();if(e.pointerType==="mouse")return;var b=e.target.closest&&e.target.closest(".rxc[data-rxt]");if(!b)return;RXW.lp={b:b,x:e.clientX,y:e.clientY,t:setTimeout(function(){RXW.eat=Date.now();rxwho(b)},500)}},true);
document.addEventListener("pointermove",function(e){var L=RXW.lp;if(L&&Math.abs(e.clientX-L.x)+Math.abs(e.clientY-L.y)>12){clearTimeout(L.t);RXW.lp=null}},true);
document.addEventListener("pointerup",function(){if(RXW.lp){clearTimeout(RXW.lp.t);RXW.lp=null}},true);
document.addEventListener("click",function(e){if(RXW.eat&&Date.now()-RXW.eat<900&&e.target.closest&&e.target.closest(".rxc")){e.stopPropagation();e.preventDefault()}RXW.eat=0},true);   /* 长按看完名单，松手那一下不算点击 */
document.addEventListener("contextmenu",function(e){if(e.target.closest&&e.target.closest(".rxc"))e.preventDefault()});
addEventListener("scroll",rxhide,true);
/*@@seg:j07*/
/* ---- 评论 ---- */
function pcreset(pid,focus){PC={pid:pid,items:[],next:null,busy:false,err:null,done:false,started:false,gen:PC.gen+1,focus:focus||null,edit:null,pages:0}}
function pcload(more){if(!PC.pid||PC.busy||more&&(PC.done||PC.err))return;if(!more&&PC.started)return;PC.started=true;PC.busy=true;PC.err=null;var g=PC.gen,pid=PC.pid;
 API.posts.comments(pid,more?PC.next:null).then(function(r){if(g!==PC.gen)return;PC.busy=false;PC.pages++;var seen={};PC.items.forEach(function(x){seen[x.id]=1});var pg=(r.items||[]).slice();if(pg.length>1&&Date.parse(pg[0].createdAt)<Date.parse(pg[pg.length-1].createdAt))pg.reverse();   /* 这一页是正序（后端还不认 order=desc）：倒过来 */
   pg.forEach(function(x){if(!seen[x.id])PC.items.push(pcnorm(x))});pcsort();PC.next=r.nextCursor||null;PC.done=!PC.next;
   if(PC.focus&&!PC.items.some(function(x){return x.id===PC.focus})&&!PC.done&&PC.pages<20){pcpaint();pcload(true);return}pcpaint()},
  function(e){if(g!==PC.gen)return;PC.busy=false;PC.err=e;pcpaint()})}
function pcsort(){var ix=new Map();PC.items.forEach(function(c,i){ix.set(c,i)});PC.items.sort(function(a,b){var x=Date.parse(a.createdAt)||0,y=Date.parse(b.createdAt)||0;return y-x||ix.get(a)-ix.get(b)})}   /* 最新的在上；同一秒的保持到达的先后 */
function pcnorm(c){c.attachments=c.attachments||[];c.reactions=c.reactions||[];c.author=c.author||{};c.can=c.can||{};return c}
function pcnt(p){var c=p.comments||{count:0};return c.more||c.count>99?"99+":String(c.count||0)}
function pcitem(c,p){var me=meU(),id=mdesc(c.id),a=c.author,ed=PC.edit===c.id;
 return'<div class="cm" id="cm-'+id+'" data-cid="'+id+'">'+pav(a)+'<div class="cmb"><div class="cmh"><b>'+imesc(a.displayName||a.username||"?")+"</b><small>"+ptime(c)+"</small>"+prxf(c,p)+
   (me&&(c.can.edit&&!p.archived||c.can.delete)?'<button class="cmm" data-chm="cm" data-cmm="'+id+'" aria-label="'+t("common.more")+'" aria-haspopup="menu">'+IC.more+"</button>":"")+"</div>"+
  (ed?'<div class="cmed"><textarea id="cmta" aria-label="'+t("posts.cm.editAria")+'">'+imesc(c.content)+'</textarea><div class="gn err" id="cmerr" role="alert"></div><div class="cmedb"><button class="glass cap txt press" data-cmx="1">'+t("common.cancel")+'</button><button class="glass cap txt press prim" data-cmsave="'+id+'">'+t("posts.save")+"</button></div></div>"
   :(c.content?'<div class="md">'+md(c.content)+"</div>":""))+patts(c)+prx(c,p)+"</div></div>"}
function pcmhtml(p){var h='<h2 class="pcmh" id="pcmh">'+t("posts.cm.title")+"</h2>",me=meU();
 if(!PC.items.length){if(PC.err)h+='<div class="pcnote">'+errText(PC.err)+' <button class="lnk" data-pcretry="1">'+t("common.retry")+"</button></div>";else if(PC.busy||!PC.started)h+='<div class="pcnote">'+SPIN+"</div>";else h+='<div class="pcnote">'+t(me&&p.can.comment&&!p.archived?"posts.cm.emptyCan":"posts.cm.empty")+"</div>"}
 else{h+=PC.items.map(function(c){return pcitem(c,p)}).join("");if(PC.err)h+='<div class="pcnote">'+errText(PC.err)+' <button class="lnk" data-pcretry="1">'+t("common.retry")+"</button></div>";else if(PC.busy)h+='<div class="pcnote">'+SPIN+"</div>";else if(!PC.done)h+='<button class="pcmore glass cap txt press" data-pcmore="1">'+t("posts.cm.more")+"</button>"}
 if(!me)h+='<div class="pcnote">'+t("posts.cm.guest")+' <button class="lnk" data-lgin="1">'+t("guest.signIn")+"</button></div>";
 else if(p.archived)h+='<div class="pcnote">'+IC.archive+t("posts.cm.archived")+"</div>";
 else if((CFG.posts||{}).allowComments===false)h+='<div class="pcnote">'+t("posts.cm.off")+"</div>";
 return h}
function pcpaint(){var el=$("pcm"),p=PC.pid&&pfind(PC.pid);if(!el||!p)return;el.innerHTML=pcmhtml(p);glassUp();
 if(PC.focus){var f=$("cm-"+PC.focus);if(f){PC.focus=null;f.scrollIntoView({block:"center",behavior:"auto"});f.classList.add("hl");PC.hl=PC.items.length&&f.dataset.cid;setTimeout(function(){f.classList.remove("hl")},2400)}else if(PC.done||PC.err||PC.pages>=20){PC.focus=null;if(!PC.err)toast(t("posts.cm.gone"))}}}
function pcbar(p){if(!meU()||p.archived||(CFG.posts||{}).allowComments===false||!p.can.comment)return"";
 return'<div class="pcin" id="pcin"><div class="pcatts" id="pcatts"></div><div class="pcrow"><button class="glass round press" data-pcadd="1" aria-label="'+t("posts.attach")+'">'+IC.plus+'</button><div class="glass cap pcbox"><textarea id="pcta" rows="1" data-autogrow placeholder="'+t("posts.writeComment")+'" aria-label="'+t("posts.writeComment")+'" enterkeyhint="'+(S.set.chatenter?"enter":"send")+'"></textarea><span class="cplim" id="pclim" aria-live="polite"></span><button class="pcsend" id="pcsend" data-pcsend="1" aria-label="'+t("common.send")+'">'+IC.up+"</button></div></div>"+
  '<input type="file" id="pcfimg" accept="image/*" multiple hidden><input type="file" id="pcffile" multiple hidden></div>'}
function pcin(){var ta=$("pcta");if(!ta)return;/* 长高由底座 textarea[data-autogrow]（min 36、--dq-grow-max 140）管 */var bar=$("pcin");if(bar)R.style.setProperty("--pcin",bar.offsetHeight+"px");pcbtn()}
function pcbtn(){var b=$("pcsend"),ta=$("pcta");if(!b||!ta)return;var lim=plim(ta.value,"pclim"),up=CI.atts.some(function(x){return x.st==="up"}),ok=(!!ta.value.trim()||CI.atts.some(function(x){return x.st==="ok"}))&&!lim.over&&!up&&!CI.busy;b.disabled=!ok;b.classList.toggle("go",ok)}
function pcatts(){var el=$("pcatts");if(!el)return;el.innerHTML=CI.atts.map(function(x){var pc=Math.round(x.prog*100);return'<div class="cpa'+(x.st==="err"?" err":"")+'">'+(x.prev?'<i style="background-image:url(&quot;'+x.prev+'&quot;)"></i>':'<i class="cpf">'+IC.file+"</i>")+
   "<span><b>"+imesc(x.file.name)+"</b><small>"+(x.st==="up"?t("posts.attUploading",{n:pc}):x.st==="err"?imesc(errText(x.err)):fsize(x.file.size))+"</small>"+(x.st==="up"?'<u><b style="width:'+pc+'%"></b></u>':"")+"</span>"+
   (x.st==="err"?'<button data-pcaretry="'+x.k+'" aria-label="'+t("common.retry")+'">'+IC.refresh+"</button>":"")+'<button data-pcarm="'+x.k+'" aria-label="'+t("common.delete")+'">'+IC.x+"</button></div>"}).join("");pcin()}
function pcup(x){x.st="up";x.prog=0;x.err=null;var u=API.posts.upload(x.file,function(f){if(x.st==="up"){x.prog=f;pcatts()}});x.abort=u.abort;u.p.then(function(a){x.st="ok";x.att=a;pcatts()},function(e){if(e.code==="aborted")return;x.st="err";x.err=e;pcatts()})}
function pcadd(files){[].forEach.call(files||[],function(f){var x={k:"c"+(++CI.n),file:f,prev:/^image\//.test(f.type)?URL.createObjectURL(f):null,st:"up",prog:0};CI.atts.push(x);pcup(x)});pcatts()}   /* 选了什么文件就原样上传：不经 canvas、不压缩、不转换（Owner：保留全部 EXIF，包括位置） */
function pcarm(k){var x=CI.atts.filter(function(z){return z.k===k})[0];if(!x)return;if(x.st==="up"&&x.abort)x.abort();if(x.st==="ok"&&x.att)API.posts.discard(x.att.id);if(x.prev)URL.revokeObjectURL(x.prev);CI.atts.splice(CI.atts.indexOf(x),1);pcatts()}
function pcclear(drop){CI.atts.forEach(function(x){if(drop){if(x.st==="up"&&x.abort)x.abort();if(x.st==="ok"&&x.att)API.posts.discard(x.att.id)}if(x.prev)URL.revokeObjectURL(x.prev)});CI.atts=[];CI.text=""}
function pcsend(){var ta=$("pcta"),p=pfind(PC.pid);if(!ta||!p||CI.busy)return;var tx=ta.value.trim();if(CI.atts.some(function(x){return x.st==="up"}))return;if(CI.atts.some(function(x){return x.st==="err"})){toast(t("posts.err.attFailed"));return}
 if(!tx&&!CI.atts.length)return;if(plim(tx).over)return;CI.busy=true;pcbtn();var ok=CI.atts.filter(function(x){return x.st==="ok"});
 API.posts.comment(p.id,{content:tx,ids:ok.map(function(x){return x.att.id}),atts:ok.map(function(x){return x.att})}).then(function(c){CI.busy=false;pcclear(false);var t2=$("pcta");if(t2){t2.value="";pcatts()}c=pcnorm(c);
   var cc=p.comments||(p.comments={count:0,more:false});if(cc.count>=99)cc.more=true;else cc.count++;pcntpaint(p);
   if(!PC.items.some(function(x){return x.id===c.id}))PC.items.unshift(c);pcsort();PC.focus=c.id;pcpaint();toast(t("common.sent"))},
  function(e){CI.busy=false;pcbtn();toast(errText(e))})}
function pcntpaint(p){[].forEach.call(document.querySelectorAll('[data-pcm="'+CSS.escape(p.id)+'"] span'),function(s){s.textContent=p.comments&&(p.comments.count||p.comments.more)?pcnt(p):""})}
function pcfind(id){for(var i=0;i<PC.items.length;i++)if(PC.items[i].id===id)return PC.items[i];return null}
function pcmenu(id,b){var c=pcfind(id),p=pfind(PC.pid);if(!c||!p)return;var q='data-cid="'+mdesc(id)+'"',h="";
 if(c.can.edit&&!p.archived)h+=mrow('role="menuitem" data-ca="edit" '+q,IC.pen,t("common.edit"));
 h+=mrow('role="menuitem" data-ca="link" '+q,IC.link,t("posts.cm.copyLink"));
 if(c.can.delete)h+="<hr>"+mrow('role="menuitem" class="red" data-ca="del" '+q,IC.trash,t("common.delete"));
 chmenu(h,b,{k:"cm",mid:id})}
function plink(id){var h=rhref([NAV[2].id,rseg(NAV[2].kids[Math.max(0,pkidOf("latest"))]),"~p",id]).replace(/\?.*$/,"");return CFG.routing==="path"?location.origin+h:location.href.split("#")[0]+h}
function pcact(a,id){chmenu();var c=pcfind(id),p=pfind(PC.pid);if(!c||!p)return;
 if(a==="edit"){PC.edit=id;pcpaint();var ta=$("cmta");if(ta){ta.focus();ta.setSelectionRange(ta.value.length,ta.value.length)}return}
 if(a==="link"){var u=plink(id),done=function(){toast(t("posts.cm.linkCopied"))};try{navigator.clipboard.writeText(u).then(done,function(){prompt("",u)})}catch(_){prompt("",u)}return}
 if(a==="del")ask2(t("posts.cm.delTitle"),t("posts.cm.delText"),t("common.delete"),function(){API.posts.cdel(p.id,id).then(function(){PC.items=PC.items.filter(function(x){return x.id!==id});var cc=p.comments;if(cc&&!cc.more&&cc.count>0)cc.count--;pcntpaint(p);pcpaint();toast(t("common.deleted"))},ptoastErr)})}
function pcsave(id){var ta=$("cmta"),c=pcfind(id),p=pfind(PC.pid);if(!ta||!c||!p)return;var tx=ta.value.trim();if(!tx&&!c.attachments.length){$("cmerr").textContent=t("err.c.empty_post");return}if(plim(tx).over){$("cmerr").textContent=t("err.c.content_too_long");return}
 API.posts.cedit(p.id,id,tx).then(function(nc){var i=PC.items.indexOf(c);if(i>=0)PC.items[i]=pcnorm(nc);PC.edit=null;pcpaint();toast(t("posts.saved"))},function(e){var el=$("cmerr");if(el)el.textContent=errText(e)})}
/* 正文字数：后端按 UTF-8 字节数限制（contentLengthLimit）。接近上限（用了 80% 以上）才显示剩余，超了标红并拦住 */
function plim(tx,elid){var lim=(CFG.posts||{}).contentLengthLimit||8192,n=new TextEncoder().encode(tx||"").length,left=lim-n,show=n>=lim*.8,o={over:left<0,left:left};
 if(elid){var el=$(elid);if(el){el.textContent=show?(left<0?t("posts.lim.over",{n:new Intl.NumberFormat(LOC()).format(-left)}):t("posts.lim.left",{n:new Intl.NumberFormat(LOC()).format(left)})):"";el.classList.toggle("bad",left<0);el.hidden=!show}}return o}
document.addEventListener("input",function(e){if(e.target.id==="pcta"){CI.text=e.target.value;pcin()}else if(e.target.id==="cpt"){cplim()}});
document.addEventListener("keydown",function(e){if(e.target.id!=="pcta"||e.key!=="Enter"||e.isComposing||e.keyCode===229)return;var nl=S.set.chatenter===1;   /* 回车跟随「聊天 › 回车键」设置：发送（Shift＋回车换行）或换行（⌘／Ctrl＋回车发送） */
 if(nl?(e.metaKey||e.ctrlKey):!e.shiftKey){e.preventDefault();pcsend()}});
document.addEventListener("change",function(e){if(e.target.id==="pcfimg"||e.target.id==="pcffile"){pcadd(e.target.files);e.target.value=""}});
function cplim(){if(!CP)return;var ta=$("cpt");if(!ta)return;var o=plim(ta.value,"cplim"),b=$("cppub");if(b)b.disabled=CP.busy||o.over||CP.atts.some(function(x){return x.st==="up"})}
