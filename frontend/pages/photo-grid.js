/* photo-grid.js —— NWEB 照片网格组（照片时间线、文件夹视图、收藏、最近、相册、多选条）的页面代码。
   从 nweb.tpl.html 原样抽出（T-411 第一步，产物逐字节不变）；构建时 pages_inline.py 按 /*{{PAGE:photo-grid.js#段名}}*/ 原位换回。
   结构树：~/DigitaqAgent/kit-staging/handover/sdk-round-1206/NWEB-照片网格组/结构树.md */
/*@@seg:albums*/
/* ================= b60 (FI4, 2026-11-17): Immich albums view, a generic selection provider and the bulk-action bar =================
   Contract: nweb-backend/docs/13 section 6.2 (GridItem.mine, PhotoDetail.can / owner / protected), 6.4 (PUT /api/photos/batch), 6.6 (albums);
             docs/15 section 4 + 19 (delete guard = 409 used_in_post, error.ids / error.posts); docs/12 sections 4 and 5.
   Owner rules: nothing in a grid or a picker says whose a photo or an album is; an action that a partner's photo does not allow is simply not offered;
                a photo used in a post is never moved to the trash (clear "used in a post" message); behaviour follows the Immich app.
   Only active when Photos uses Immich (phxImm()) and the member may use it; with the default provider nothing here changes the DOM.
   Selection provider interface (PHX.selection, end of this block): any view that lets the member pick photos registers
     {key, active() -> bool, items() -> [GridItem], clear(), bar?: element}  and calls PHX.selection.changed() whenever its selection changes.
   The bulk bar (PHX.bulk) is computed from the items only: PHX.bulk.actions(items, ctx) -> [{key, icon, label, red}], PHX.bulk.run(key, items, ctx).
   The built-in provider is the existing selection mode (S.sel; grid, folders, album page). The b56 timeline registers itself at merge time:
     PHX.selection.register({key:"timeline", active:function(){return NWEB_TL.selection().length>0}, items:NWEB_TL.selection, clear:NWEB_TL.clear});
     NWEB_TL.onSelect(PHX.selection.changed);
   Demo backend (?photosbackend=immich): mutable albums (owner / editor / viewer roles), batch, trash with the used_in_post guard; ?photosfeat=trash,archive
   turns on the phase-2 features to show those actions. */
IC.pxadd={{I:image-plus}};IC.pxbook={{I:book-plus}};IC.pxdl={{I:download}};IC.pxrm={{I:image-minus}};IC.pxsend={{I:send}};IC.pxsort={{I:arrow-up-down}};IC.pxunfav={{I:heart-off}};IC.pxplus={{I:plus}};
(function(){var f=PXQ.get("photosfeat");if(f)f.split(",").forEach(function(k){if(typeof PXFI[k]==="boolean")PXFI[k]=true});PXS.featI=null})();
var PXM={scope:"all",lists:{},lerr:null,cur:null,alb:{},items:{},ierr:{},sy:0,rid:null,lp:0,lpx:null,post:null,provs:[],dl:null,add:null},PXAD=null,PXDLMAX=20;
function pxOn(){return S.g===0&&phxImm()&&mstate("photo")==="ok"}
/* ---- items: whatever a grid shows (live GridItem in LMI, demo items in PXD, the old demo tiles "p<n>") ---- */
function pxPN(id){var m=/^p(\d+)$/.exec(id);if(!m)return null;var n=+m[1];return{id:id,kind:isv(n)?"video":"photo",mine:n%10<7,fav:!!S.fav[id],read:!!S.read[id],_pn:n}}
function pxIt(id){return LMI[id]||(PXD.item(id))||pxPN(id)||(phxMode()==="live"?{id:id}:null)}
function pxMine(x){return!!x&&x.mine!==false}
function pxCan(x,k){var d=x&&LPD[x.id],f=phxFeat();if(d&&d.can&&k in d.can)return!!d.can[k];if(k==="fav"||k==="archive"||k==="edit")return pxMine(x)&&(k!=="archive"||f.archive);if(k==="delete")return pxMine(x)&&!!f.trash;return true}
function pxRef(x){return{source:"library",id:x.id,type:x.kind==="video"?"video":"photo",thumbUrl:x.thumb||"",lat:x.lat,lng:x.lng,takenAt:x.takenAt}}   /* 13 section 4.1: what "post to feed" hands to the composer */
function pxUsed(id){var a=parseInt(String(id).replace(/[^0-9a-f]/g,"").slice(0,4)||"0",16);return/^p\d+$/.test(id)?+id.slice(1)%6===3:a%6===0}   /* demo: which items are used in a post */
/* ---- demo "server": albums, batch, trash ---- */
function pxaD(){if(PXAD)return PXAD;var L=PXD.albums({}).items.map(function(a){var o={},k;for(k in a)o[k]=a[k];return o}),B=PXD.buckets({}).buckets,I={};
 L.push({id:"b60alb-viewer-0000",name:"Example City 2024",description:"",count:0,cover:null,startAt:null,endAt:null,updatedAt:"2026-10-20T09:00:00Z",shared:true,role:"viewer",owner:{id:"partner-1",name:"DemoMemberB"},order:"desc"});
 L.forEach(function(a,i){var arr=PXD.bucket(B[(i*5+1)%B.length].key,{}).items;I[a.id]=arr.slice(0,Math.min(arr.length,12+(i*37)%96)).map(function(x){return x.id})});
 PXAD={L:L,I:I,gone:{},n:0};return PXAD}
function pxaDA(id){var D=pxaD();for(var i=0;i<D.L.length;i++)if(D.L[i].id===id)return D.L[i];throw aerr(404,"album_not_found")}
function pxaDOut(a){var D=pxaD(),o={},k;for(k in a)o[k]=a[k];var I=(D.I[a.id]||[]).filter(function(id){return !D.gone[id]&&PXD.item(id)}),T=I.map(function(id){return Date.parse(PXD.item(id).takenAt)}),cv=PXD.item(a.coverId&&I.indexOf(a.coverId)>=0?a.coverId:I[0]);
 o.count=I.length;o.cover=cv?{id:cv.id,thumb:"",_c:cv._c}:null;o.startAt=T.length?new Date(Math.min.apply(null,T)).toISOString():null;o.endAt=T.length?new Date(Math.max.apply(null,T)).toISOString():null;delete o.coverId;return o}
function pxaDW(id,act){var a=pxaDA(id),r=a.role||"owner";if(act==="items"?r==="viewer":r!=="owner")throw aerr(403,"album_forbidden");return a}
var PXDEMO={
 albums:function(q){var sc=q&&q.scope,qq=q&&q.q?String(q.q).toLowerCase():"";return{items:pxaD().L.filter(function(a){return(sc==="shared"?a.shared:sc==="mine"?a.role==="owner":true)&&(!qq||a.name.toLowerCase().indexOf(qq)>=0)}).map(pxaDOut)}},
 album:function(id){return pxaDOut(pxaDA(id))},
 albumNew:function(b){var D=pxaD(),nm=String(b&&b.name||"").trim();if(!nm)throw aerr(400,"bad_request");var a={id:"b60alb-new-"+(++D.n)+"-0000",name:nm,description:String(b.description||""),shared:false,role:"owner",owner:null,order:"desc",updatedAt:new Date().toISOString()};
  D.L.unshift(a);D.I[a.id]=(b.ids||[]).filter(function(id){return!!PXD.item(id)});return pxaDOut(a)},
 albumEdit:function(id,b){var a=pxaDW(id,"edit");if(b.name!=null){if(!String(b.name).trim())throw aerr(400,"bad_request");a.name=String(b.name).trim()}if(b.description!=null)a.description=String(b.description);if(b.order)a.order=b.order==="asc"?"asc":"desc";if(b.coverId)a.coverId=b.coverId;return pxaDOut(a)},
 albumAdd:function(id,ids){var a=pxaDW(id,"items"),I=pxaD().I[a.id],add=[],sk=[];ids.forEach(function(x){if(!PXD.item(x))sk.push({id:x,reason:"not_found"});else if(I.indexOf(x)>=0)sk.push({id:x,reason:"duplicate"});else{I.push(x);add.push(x)}});return{added:add,skipped:sk}},
 albumRm:function(id,ids){var a=pxaDW(id,"items"),D=pxaD(),rm=[];D.I[a.id]=D.I[a.id].filter(function(x){if(ids.indexOf(x)>=0){rm.push(x);return false}return true});return{removed:rm}},
 albumDel:function(id){var a=pxaDW(id,"del"),D=pxaD();D.L=D.L.filter(function(x){return x!==a});delete D.I[id];return{id:id,deleted:true}},
 albumItems:function(id,order){var a=pxaDA(id),D=pxaD(),L=(D.I[a.id]||[]).filter(function(x){return!D.gone[x]}).map(function(x){return PXD.item(x)}).filter(Boolean);L.sort(function(p,q){return(Date.parse(q.takenAt)-Date.parse(p.takenAt))*((order||a.order)==="asc"?-1:1)});return L},
 batch:function(b){var up=[],sk=[];(b.ids||[]).forEach(function(id){var it=pxIt(id);if(!it){sk.push({id:id,reason:"not_found"});return}if((b.fav!=null||b.archived!=null)&&!pxMine(it)){sk.push({id:id,reason:"not_owner"});return}
   if(b.fav!=null){it.fav=!!b.fav;if(it._pn!=null)S.fav[id]=it.fav?1:0}if(b.read!=null){it.read=!!b.read;if(it._pn!=null)S.read[id]=it.read?1:0}if(b.archived!=null){it.archived=!!b.archived;pxaD().gone[id]=it.archived}if(LPD[id]){if(b.fav!=null)LPD[id].fav=it.fav;if(b.read!=null)LPD[id].read=it.read}up.push(id)});return{updated:up,skipped:sk}},
 trash:function(ids){var D=pxaD(),tr=[],sk=[];ids.forEach(function(id){var it=pxIt(id);if(!it){sk.push({id:id,reason:"not_found"});return}if(!pxMine(it)){sk.push({id:id,reason:"not_owner"});return}if(pxUsed(id)){sk.push({id:id,reason:"used_in_post"});return}
   D.gone[id]=true;if(it._pn!=null)S.gone[id]=1;tr.push(id)});return{trashed:tr,skipped:sk}}};
/* ---- data layer: live = docs/13 section 6.4 / 6.6 (trash: contract gap) ---- */
(function(){var X=API.photosx,L=function(){return API.live};
 X.albums=function(q){return L()?areq("GET","/api/photos/albums"+phxQS(q)):phxLater(120,function(){return PXDEMO.albums(q)})};
 X.album=function(id){return L()?areq("GET","/api/photos/albums/"+encodeURIComponent(id)):phxLater(80,function(){return PXDEMO.album(id)})};
 X.albumNew=function(b){return L()?areq("POST","/api/photos/albums",b):phxLater(200,function(){return PXDEMO.albumNew(b)})};
 X.albumEdit=function(id,b){return L()?areq("PATCH","/api/photos/albums/"+encodeURIComponent(id),b):phxLater(160,function(){return PXDEMO.albumEdit(id,b)})};
 X.albumAdd=function(id,ids){return L()?areq("PUT","/api/photos/albums/"+encodeURIComponent(id)+"/items",{ids:ids}):phxLater(200,function(){return PXDEMO.albumAdd(id,ids)})};
 X.albumRm=function(id,ids){return L()?areq("DELETE","/api/photos/albums/"+encodeURIComponent(id)+"/items",{ids:ids}):phxLater(160,function(){return PXDEMO.albumRm(id,ids)})};
 X.albumDel=function(id){return L()?areq("DELETE","/api/photos/albums/"+encodeURIComponent(id)):phxLater(160,function(){return PXDEMO.albumDel(id)})};
 /* album content = the timeline endpoints with albumId (13 section 6.6); buckets are fetched three at a time */
 X.albumItems=function(id,order){if(!L())return phxLater(150,function(){return PXDEMO.albumItems(id,order)});var q={albumId:id,order:order||undefined};
  return X.timeline(q).then(function(r){var B=(r&&r.buckets||[]).map(function(b){return b.key}),out=[],i=0;return new Promise(function(res,rej){var run=0,bad=null,R2={};
    var pump=function(){while(run<3&&i<B.length){(function(k){run++;X.bucket(k,q).then(function(x){R2[k]=x&&x.items||[]},function(e){bad=e}).then(function(){run--;if(i<B.length)pump();else if(!run){if(bad)rej(bad);else{B.forEach(function(k2){out=out.concat(R2[k2]||[])});res(out)}}})})(B[i++])}};
    if(!B.length)res([]);else pump()})})};
 X.batch=function(b){return L()?areq("PUT","/api/photos/batch",b):phxLater(180,function(){return PXDEMO.batch(b)})};
 X.trash=function(ids){return L()?areq("DELETE","/api/photos",{ids:ids}):phxLater(200,function(){return PXDEMO.trash(ids)})}})();
/* demo: the existing photo calls answer from the demo Immich (the live viewer path PV.lv then works unchanged) */
(function(){var P=API.photos;if(!P)return;var g=P.get,f=P.fav,r=P.read,dm=function(){return!API.live&&phxImm()};
 P.get=function(id){if(dm())return phxLater(90,function(){var d=pxDDet(id);if(!d)throw aerr(404,"media_not_found");return d});return g.apply(P,arguments)};
 P.fav=function(id,v){if(dm())return phxLater(60,function(){var x=PXDEMO.batch({ids:[id],fav:!!v});if(x.skipped.length)throw aerr(403,x.skipped[0].reason);return{id:id,fav:!!v}});return f.apply(P,arguments)};
 P.read=function(id,v){if(dm())return phxLater(60,function(){PXDEMO.batch({ids:[id],read:!!v});return{id:id,read:!!v}});return r.apply(P,arguments)}})();
/* demo PhotoDetail (13 section 6.2) */
function pxDAlbums(id){var D=pxaD(),out=[];D.L.forEach(function(a){if((D.I[a.id]||[]).indexOf(id)>=0)out.push({id:a.id,name:a.name})});return out}
function pxDDet(id){var it=pxIt(id);if(!it||it._pn!=null)return null;var mine=pxMine(it),f=phxFeat(),h=parseInt(id.slice(0,8),16)>>>0,heic=it.kind==="photo"&&h%2===0,v=it.kind==="video",pre="/api/photos/"+encodeURIComponent(id),ST={"example-city":"Example City","example-region":"Example Region","example-town":"Example Town","sample-coast":"Sample Coast","sample-valley":"Sample Valley","example-district":"Example District"},
  nm=(v?"IMG_":"IMG_")+(1000+h%9000)+(v?".MOV":heic?".HEIC":".JPG"),used=pxUsed(id);
 return{id:id,kind:it.kind,name:nm,fileName:nm,path:null,w:it.w,h:it.h,takenAt:it.takenAt,createdAt:it.takenAt,
  camera:v?{make:"Apple",model:"iPhone 17 Pro"}:{make:"Apple",model:"iPhone 17 Pro",lens:"iPhone 17 Pro back triple camera 6.765mm f/1.78",exposure:1/(60+h%900),focalLength:6.765,aperture:1.78,iso:50+h%750,lat:it.lat,lon:it.lng},
  read:!!it.read,fav:!!it.fav,thumb:"",preview:"",original:pre+"/image?size=original",full:heic?pre+"/image?size=full":null,mime:v?"video/quicktime":heic?"image/heic":"image/jpeg",size:(v?18e6:2e6)+h%3e6,
  description:h%5===0?"Demo description":"",rating:used&&mine?5:null,place:it.city?{city:it.city,state:ST[it.city]||null,country:"Japan"}:null,albums:pxDAlbums(id),tz:"Etc/UTC",
  owner:mine?null:{id:"partner-1",name:"DemoMemberB",avatar:null},protected:used?{byPost:true,posts:[101]}:null,
  can:{fav:mine,edit:mine,album:true,share:true,"delete":mine&&!!f.trash,archive:mine&&!!f.archive,read:true},
  live:it.live?{video:pre+"/live"}:null,stack:null,archived:!!it.archived,trashed:false,video:v?{durationSec:it.duration,w:1920,h:1080,videoCodec:"hevc",audioCodec:"aac",container:"mov"}:undefined}}
/* ---- selection provider + bulk bar ---- */
function pxSelGrid(){return{key:"grid",active:function(){return S.g===0&&R.classList.contains("sel")},items:function(){return Object.keys(S.sel).map(pxIt).filter(Boolean)},clear:function(){selmode(false)}}}
function pxSelCur(){for(var i=PXM.provs.length-1;i>=0;i--){var p=PXM.provs[i];try{if(p.active())return p}catch(e){console.error(e)}}var g=pxSelGrid();return g.active()?g:null}
function pxCtx(){var c=phxCtx();return{key:c.key,album:c.key==="albums"&&PXM.cur?PXM.alb[PXM.cur]||null:null}}
function pxActs(items,ctx){if(photoReadOnly())return [{key:"dl",icon:IC.pxdl,label:t("common.download")}];var f=phxFeat(),A=[],n=items.length,mine=items.filter(pxMine),alb=ctx&&ctx.album,some=function(k){return!n||items.some(function(x){return pxCan(x,k)})};
 var unf=mine.length&&mine.every(function(x){return x.fav});
 if(some("fav"))A.push({key:unf?"unfav":"fav",icon:unf?IC.pxunfav:IC.heart,label:t(unf?"pxb.unfav":"common.favorite")});
 if(f.albums&&f.albumsWrite&&some("album"))A.push({key:"album",icon:IC.pxbook,label:t("pxb.album")});
 if(alb&&pxaCan(alb,"items"))A.push({key:"rmalb",icon:IC.pxrm,label:t("pxb.rmalb")});
 if(PXM.post&&f.picker)A.push({key:"post",icon:IC.pxsend,label:t("pxb.post")});
 A.push({key:"dl",icon:IC.pxdl,label:t("common.download")});
 if(f.read!=="off")A.push({key:"read",icon:IC.okc,label:t("photos.markRead")});
 if(f.archive&&some("archive"))A.push({key:"arch",icon:IC.archive,label:t("pxb.archive")});
 if(f.trash&&some("delete"))A.push({key:"del",icon:IC.trash,label:t("common.delete"),red:1});
 return A}
function pxBarHtml(A){return A.map(function(a){return'<button data-pxb="'+a.key+'"'+(a.red?' class="red"':"")+">"+a.icon+imesc(a.label)+"</button>"}).join("")}
/* SELB() for Photos on Immich (rep in b60-albums-patch.py); null = the existing bar */
function phxSelB(){if(!pxOn())return null;var p=pxSelCur();return pxBarHtml(pxActs(p?p.items():[],pxCtx()))}
function pxSelUpd(){if(!pxOn())return;var p=pxSelCur(),sb=p&&p.bar||$("selbar");if(!p&&!R.classList.contains("sel"))return;var items=p?p.items():[],n=items.length;
 sb.innerHTML=pxBarHtml(pxActs(items,pxCtx()))+'<button class="fgmore" aria-haspopup="menu" hidden aria-label="'+t("common.more")+'">'+IC.more+"</button>";
 [].forEach.call(sb.querySelectorAll("button"),function(b,i,A){if(!b.classList.contains("fgmore")){b.disabled=!n;b.dataset.pri=String(A.length-i)}});if(sb.id==="selbar")selFold()}
(function(){var s0=selupd;selupd=function(){s0();try{pxSelUpd()}catch(e){console.error(e)}}})();
function pxToast(msg,ms){var d=document.createElement("div");d.className="glass cap toast pxtoast";d.textContent=msg;$("app").appendChild(d);glassUp();setTimeout(function(){d.remove()},ms||(msg.length>28?3400:1800))}
function pxNote(title,text){var d=document.createElement("div");d.className="sheetwrap a2 pxnote";d.innerHTML='<section class="glass alert" role="alertdialog" aria-modal="true"><b>'+title+"</b><p>"+text+'</p><div><button class="prim" data-a2="0">'+t("pxb.ok")+"</button></div></section>";$("ov").appendChild(d);glassUp();var b=d.querySelector("button");b&&b.focus()}
function pxSk(r,why){return(r&&r.skipped||[]).filter(function(x){return!why||x.reason===why}).length}
function pxSay(main,n,extra,o,sep){var p={n:n};for(var k in o||{})p[k]=o[k];return t(main,p)+(extra||[]).filter(function(x){return x[1]>0}).map(function(x){return(sep||t("pxb.sep"))+t(x[0],{n:x[1]})}).join("")}
function pxFail(e){lmerr(e);toast(errText(e))}
function pxDone(){var p=pxSelCur();if(p&&p.clear)p.clear();else if(R.classList.contains("sel"))selmode(false)}
function pxPatch(ids,o){ids.forEach(function(id){var it=pxIt(id);if(!it)return;for(var k in o)it[k]=o[k];if(LPD[id])for(var k2 in o)LPD[id][k2]=o[k2];if(it._pn!=null){if("fav"in o)S.fav[id]=o.fav?1:0;if("read"in o)S.read[id]=o.read?1:0}if(LMI[id])lpsync(id)})}
function pxRefresh(gone){if(PXM.cur){delete PXM.items[PXM.cur];PXM.lists={};pxaLoad(PXM.cur)}else if(API.live&&LMpri&&gone)lsreset(LMpri);draw(true)}
function pxRun(key,items,ctx){if(photoReadOnly()&&key!=="dl")return;var mine=items.filter(pxMine),other=items.length-mine.length,ids=function(L){return L.map(function(x){return x.id})};if(!items.length)return;
 if(key==="fav"||key==="unfav"){var v=key==="fav";if(!mine.length)return;API.photosx.batch({ids:ids(mine),fav:v}).then(function(r){pxPatch(r.updated||[],{fav:v});pxDone();pxToast(pxSay(v?"sel.favedN":"pxb.unfavN",(r.updated||[]).length,[["pxb.skipMine",other+pxSk(r,"not_owner")],["pxb.skipOther",pxSk(r)-pxSk(r,"not_owner")]]))},pxFail);return}
 if(key==="read"){API.photosx.batch({ids:ids(items),read:true}).then(function(r){pxPatch(r.updated||[],{read:true});pxDone();pxToast(pxSay("sel.readN",(r.updated||[]).length,[["pxb.skipOther",pxSk(r)]]))},pxFail);return}
 if(key==="arch"){if(!mine.length)return;API.photosx.batch({ids:ids(mine),archived:true}).then(function(r){pxDone();pxToast(pxSay("pxb.archN",(r.updated||[]).length,[["pxb.skipMine",other+pxSk(r,"not_owner")]]));pxRefresh(true)},pxFail);return}
 if(key==="album"){pxPick(items);return}
 if(key==="rmalb"){var a=ctx&&ctx.album;if(!a)return;ask2(t("pxb.rmT",{n:items.length}),t("pxb.rmX"),t("pxb.rmGo"),function(){API.photosx.albumRm(a.id,ids(items)).then(function(r){pxDone();pxToast(t("pxb.rmN",{n:(r.removed||[]).length}));pxRefresh(false)},pxFail)});return}
 if(key==="post"){var fn=PXM.post;pxDone();if(fn)fn(items.map(pxRef));return}
 if(key==="dl"){pxDl(items);return}
 if(key==="del"){var dm=mine.filter(function(x){return pxCan(x,"delete")});if(!dm.length)return;
  ask2(t("pxb.delT",{n:dm.length}),t("pxb.delX")+(other?t("pxb.sep")+t("pxb.skipMine",{n:other}):""),t("common.delete"),function(){pxTrash(ids(dm),function(){pxDone()})})}}
/* move to trash; photos used in a post are refused by the server (409 used_in_post or skipped:[{reason:"used_in_post"}]) and the member is told why */
function pxTrash(ids,after){API.photosx.trash(ids).then(function(r){var tr=r&&r.trashed||[],used=pxSk(r,"used_in_post"),oth=pxSk(r)-used;after&&after(tr);
  if(used)pxNote(t(tr.length?"pxb.usedT":"pxb.usedT0",{n:used}),pxSay("pxb.usedX",used,[["pxb.trashedOk",tr.length],["pxb.skipOther",oth]],null,"<br>"));else pxToast(pxSay("pxb.trashedN",tr.length,[["pxb.skipOther",oth]]));if(tr.length)pxRefresh(true)},
 function(e){if(e&&e.code==="used_in_post"){var n=e.ids&&e.ids.length||ids.length;after&&after([]);pxNote(t("pxb.usedT0",{n:n}),t("pxb.usedX",{n:n}));return}pxFail(e)})}
function pxDl(items){if(items.length>PXDLMAX){pxToast(t("pxb.dlMax",{n:PXDLMAX}));return}PXM.dl=items.map(function(x){return x.id});
 if(API.live)items.forEach(function(x,i){setTimeout(function(){var a=document.createElement("a");a.href="/api/photos/"+encodeURIComponent(x.id)+"/image?size=original";a.download="";a.rel="noopener";document.body.appendChild(a);a.click();a.remove()},i*400)});
 pxDone();pxToast(t("pxb.dlN",{n:items.length}))}
/* ---- "add to album" sheet (appended to #ov, so it also works on top of the viewer) ---- */
function pxShClose(){var el=$("pxpw");if(el)el.remove();PXM.pick=null}
function pxSheet(title,body){pxShClose();var el=document.createElement("div");el.className="sheetwrap pxpw";el.id="pxpw";
 el.innerHTML='<section class="glass sheet pxp" role="dialog" aria-modal="true" aria-labelledby="pxpt"><header><b id="pxpt">'+title+'</b><button type="button" data-pxpx="1">'+t("common.cancel")+'</button></header><div class="pxpl" id="pxpl">'+body+"</div></section>";$("ov").appendChild(el);glassUp();return el}
function pxCov(a){var c=a&&a.cover;return'<i class="pxcv'+(c&&c._c?" "+c._c:"")+'" aria-hidden="true">'+(c&&c.thumb?'<img alt="" loading="lazy" decoding="async" src="'+mdesc(c.thumb)+'">':c?"":IC.albums)+"</i>"}
function pxPick(items){pxSheet(t("pxb.album"),'<div class="pmore">'+SPIN+"</div>");PXM.pick={items:items};
 API.photosx.albums({scope:"all"}).then(function(r){if(!PXM.pick||!$("pxpl"))return;var L=(r&&r.items||[]).filter(function(a){return pxaCan(a,"items")});PXM.pick.L=L;
  $("pxpl").innerHTML='<button class="pxpr pxpnew" data-pxpnew="1"><i class="pxcv" aria-hidden="true">'+IC.pxplus+"</i><span>"+t("pxa.new")+"</span></button>"+L.map(function(a){return'<button class="pxpr" data-pxpa="'+mdesc(a.id)+'">'+pxCov(a)+"<span>"+imesc(a.name)+"<small>"+t("pxa.count",{n:a.count})+"</small></span></button>"}).join("")},
  function(e){if($("pxpl"))$("pxpl").innerHTML='<div class="gn">'+errText(e)+"</div>"})}
function pxPickGo(aid){var P=PXM.pick;if(!P||P.busy)return;var a=(P.L||[]).filter(function(x){return x.id===aid})[0];if(!a)return;P.busy=true;
 API.photosx.albumAdd(aid,P.items.map(function(x){return x.id})).then(function(r){pxShClose();PXM.lists={};if(PXM.items[aid])delete PXM.items[aid];pxDone();pxToast(pxSay("pxb.addedN",(r.added||[]).length,[["pxb.skipDup",pxSk(r,"duplicate")],["pxb.skipOther",pxSk(r)-pxSk(r,"duplicate")]],{name:a.name}))},function(e){P.busy=false;pxFail(e)})}
/* name (+ description) form, used for "new album" (list, picker) and "edit album" */
function pxForm(o){PXM.form=o;var el=pxSheet(o.title,'<form class="pxf" id="pxf" novalidate><label class="pxfl"><span>'+t("pxa.f.name")+'</span><input id="pxfn" maxlength="200" autocomplete="off" value="'+mdesc(o.name||"")+'"></label>'+
  (o.desc!=null?'<label class="pxfl"><span>'+t("pxa.f.desc")+'</span><textarea id="pxfd" rows="3" maxlength="2000">'+imesc(o.desc)+"</textarea></label>":"")+'<div class="lge lgfail" id="pxfe" role="alert"></div><button class="lgb" type="submit" id="pxfgo">'+o.ok+"</button></form>");
 setTimeout(function(){var i=$("pxfn");if(i){i.focus({preventScroll:true});i.select()}},200);return el}
function pxFormGo(){var o=PXM.form,n=$("pxfn"),d=$("pxfd");if(!o||o.busy||!n)return;var nm=n.value.trim();if(!nm){$("pxfe").textContent=t("pxa.f.need");n.focus();return}o.busy=true;$("pxfgo").disabled=true;
 o.go(nm,d?d.value:null).then(function(){PXM.form=null;pxShClose()},function(e){o.busy=false;if($("pxfgo"))$("pxfgo").disabled=false;if($("pxfe"))$("pxfe").textContent=errText(e)})}
/* ---- albums view: list (PHX.view("albums")) and the album page in the same #view; back = the title bar's up button ---- */
function pxaCan(a,act){if(photoReadOnly()||!a||!phxHas("albumsWrite"))return false;var r=a.role||"owner";return act==="items"?r==="owner"||r==="editor":r==="owner"}   /* Immich: editors add / remove photos, only the owner edits or deletes the album */
function pxaRange(a){var s=Date.parse(a.startAt),e=Date.parse(a.endAt),o={year:"numeric",month:"short",day:"numeric"};if(isNaN(s))return"";var A=fdate(s,o),B=isNaN(e)?A:fdate(e,o);return A===B?A:A+" – "+B}
function pxaMount(){var el=$("phxv");if(el&&el.dataset.phxv==="albums")pxaRender(el)}
function pxaRender(el){if(PXM.cur){pxaPage(el);return}var sc=PXM.scope,L=PXM.lists[sc];
 var head='<div class="pxat">'+scope({id:"pxas",aria:t("photos.view.albums"),opts:["all","mine","shared"].map(function(s){return{k:{"data-pxas":s},t:t("pxa.scope."+s),on:s===sc}}),
  trail:phxHas("albumsWrite")?'<button class="glass cap txt press pxanew" data-pxanew="1">'+IC.pxplus+"<span>"+t("pxa.new")+"</span></button>":""})+"</div>",body;
 if(PXM.lerr)body='<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(PXM.lerr)+'</span><button class="glass cap txt press" data-pxaretry="1">'+t("common.retry")+"</button></div>";
 else if(!L){body=lmwait();pxaLoadList(sc)}
 else if(!L.length)body='<div class="empty">'+IC.albums+"<b>"+t("pxa.none")+"</b><span>"+t(sc==="shared"?"pxa.noneShared":"pxa.noneSub")+"</span></div>";
 else body='<div class="pxal">'+L.map(function(a){return'<button class="pxac" data-pxa="'+mdesc(a.id)+'">'+pxCov(a)+"<b>"+imesc(a.name)+"</b><small>"+t("pxa.count",{n:a.count})+"</small></button>"}).join("")+"</div>";
 el.innerHTML='<div class="pxa">'+head+body+"</div>"}
function pxaLoadList(sc){if(PXM.lbusy===sc)return;PXM.lbusy=sc;API.photosx.albums({scope:sc}).then(function(r){PXM.lbusy=null;PXM.lerr=null;PXM.lists[sc]=r&&r.items||[];PXM.lists[sc].forEach(function(a){PXM.alb[a.id]=a});pxaMount()},function(e){PXM.lbusy=null;PXM.lerr=e;lmerr(e);pxaMount()})}
function pxCell(it){var v=it.kind==="video";return'<i class="lz'+(it._c?" "+it._c:"")+(S.sel[it.id]?" on":"")+'" data-it="'+mdesc(it.id)+'" data-kind="photo" data-pxit="1"'+(v?' data-v="1"':"")+">"+(it.thumb?'<img alt="" loading="lazy" decoding="async" src="'+mdesc(it.thumb)+'">':"")+photoGridMarks(it)+"</i>"}
function pxaPage(el){var id=PXM.cur,a=PXM.alb[id],I=PXM.items[id],er=PXM.ierr[id];if(!a){el.innerHTML=lmwait();pxaLoad(id);return}
 var cnt=I?I.length:a.count,rg=pxaRange(a),B=[];
 if(pxaCan(a,"items"))B.push('<button class="glass cap txt press" data-pxaa="add">'+IC.pxadd+"<span>"+t("pxa.addPh")+"</span></button>");
 if(pxaCan(a,"edit"))B.push('<button class="glass round press pxamore" data-pxaa="more" aria-haspopup="dialog" aria-label="'+t("common.more")+'">'+IC.more+"</button>");
 var body=er?'<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(er)+'</span><button class="glass cap txt press" data-pxaretry="1">'+t("common.retry")+"</button></div>"
  :!I?lmwait():!I.length?'<div class="empty pxae">'+IC.albums+"<b>"+t("pxa.empty")+"</b>"+(pxaCan(a,"items")?"<span>"+t("pxa.emptySub")+"</span>":"")+"</div>"
  :'<div class="grid pxag">'+I.map(pxCell).join("")+"</div>";
 el.innerHTML='<div class="pxa pxap" data-pxalb="'+mdesc(id)+'"><header class="pxah"><h1>'+imesc(a.name)+"</h1><p>"+[rg,t("pxa.count",{n:cnt})].filter(Boolean).join(" · ")+"</p>"+(a.description?'<p class="pxad">'+imesc(a.description)+"</p>":"")+(B.length?'<div class="pxab">'+B.join("")+"</div>":"")+"</header>"+body+"</div>";
 if(!I&&!er)pxaLoad(id);var m=$("view");if(PXM.rid===id&&I)m.scrollTop=PXM.sy;PXM.rid=I?id:null}
function pxaLoad(id){if(PXM.ibusy===id)return;PXM.ibusy=id;var a=PXM.alb[id];
 Promise.all([API.photosx.album(id),API.photosx.albumItems(id,a&&a.order)]).then(function(R2){PXM.ibusy=null;delete PXM.ierr[id];PXM.alb[id]=R2[0];PXM.items[id]=(R2[1]||[]).map(lmput);if(PXM.cur===id){pxaMount();pxaHead()}},
  function(e){PXM.ibusy=null;lmerr(e);if(e&&(e.code==="album_not_found"||e.code==="album_forbidden")&&PXM.cur===id){toast(errText(e));PXM.lists={};pxaClose();return}PXM.ierr[id]=e;pxaMount()})}
function pxaOpen(id){PXM.cur=id;PXM.sy=0;PXM.rid=null;delete PXM.items[id];delete PXM.ierr[id];if(R.classList.contains("sel")){R.classList.remove("sel");S.sel={}}draw();$("view").scrollTop=0}
function pxaClose(){PXM.cur=null;PXM.rid=null;if(R.classList.contains("sel")){R.classList.remove("sel");S.sel={}}draw();$("view").scrollTop=0}
/* title bar while an album is open: title = album name, up button = back to the list, "Select" stays */
function pxaHead(){var c=phxCtx(),ub=$("upbtn");if(ub.dataset.pxalb&&!(c.key==="albums"&&PXM.cur)){delete ub.dataset.pxalb}
 if(c.g!==0||c.key!=="albums"||!PXM.cur||!c.ok)return;var sel=R.classList.contains("sel"),a=PXM.alb[PXM.cur];$("selbtn").style.display="";
 if(!sel){ub.hidden=false;ub.dataset.pxalb="1";if(a)$("tt").textContent=a.name}else ub.hidden=true}
function pxaAct(k){var a=PXM.alb[PXM.cur];if(!a)return;
 if(k==="add"){pxaAdd(a);return}
 if(k==="more"){var row=function(k2,ic,lab,red){return'<button class="pxpr'+(red?" red":"")+'" data-pxaa="'+k2+'"><i class="pxcv" aria-hidden="true">'+ic+"</i><span>"+lab+"</span></button>"};   /* album options (Immich: the album page's menu) */
  pxSheet(imesc(a.name),row("sort",IC.pxsort,t("pxa.sort")+"<small>"+t(a.order==="asc"?"pxa.oldest":"pxa.newest")+"</small>")+row("edit",IC.pencil,t("pxa.editT"))+row("del",IC.trash,t("pxa.del"),1));return}
 pxShClose();
 if(k==="sort"){API.photosx.albumEdit(a.id,{order:a.order==="asc"?"desc":"asc"}).then(function(r){PXM.alb[a.id]=r;delete PXM.items[a.id];PXM.rid=null;pxaMount()},pxFail);return}
 if(k==="edit"){pxForm({title:t("pxa.editT"),name:a.name,desc:a.description||"",ok:t("common.save"),go:function(nm,ds){return API.photosx.albumEdit(a.id,{name:nm,description:ds}).then(function(r){PXM.alb[a.id]=r;PXM.lists={};pxaMount();pxaHead();toast(t("pxa.saved"))})}});return}
 if(k==="del")ask2(t("pxa.delT",{name:imesc(a.name)}),t("pxa.delX"),t("pxa.del"),function(){API.photosx.albumDel(a.id).then(function(){PXM.lists={};delete PXM.alb[a.id];pxaClose();toast(t("pxa.deleted"))},pxFail)})}
function pxaNew(){pxForm({title:t("pxa.new"),name:"",desc:"",ok:t("pxa.create"),go:function(nm,ds){return API.photosx.albumNew({name:nm,description:ds||undefined}).then(function(r){PXM.lists={};PXM.alb[r.id]=r;pxaOpen(r.id)})}})}
/* ---- "add photos" page for an album: the member's timeline, newest first, a month at a time ---- */
function pxaAdd(a){PXM.add={a:a,keys:null,items:[],sel:{},busy:false};OV.f=null;
 ov('<section class="pg pxadd" id="pxadd" role="dialog" aria-modal="true" aria-label="'+mdesc(t("pxa.addTo",{name:a.name}))+'">'+ptop(imesc(t("pxa.addTo",{name:a.name})),'<button class="glass cap txt press" id="pxaddgo" data-pxaddgo="1" disabled>'+t("common.add")+"</button>")+'<div class="grid pxaddg" id="pxaddg"></div><div class="pmore" id="pxaddm">'+SPIN+"</div></section>");
 API.photosx.timeline({}).then(function(r){if(PXM.add&&PXM.add.a===a){PXM.add.keys=(r&&r.buckets||[]).map(function(b){return b.key});pxaAddMore()}},function(e){var m=$("pxaddm");if(m)m.innerHTML="<span>"+errText(e)+"</span>"})}
function pxaAddMore(){var A=PXM.add;if(!A||A.busy||!A.keys)return;var m=$("pxaddm");if(!A.keys.length){if(m)m.innerHTML="";return}A.busy=true;var k=A.keys.shift();
 API.photosx.bucket(k,{}).then(function(r){A.busy=false;if(PXM.add!==A||!$("pxaddg"))return;var L=(r&&r.items||[]).map(lmput);A.items=A.items.concat(L);
  $("pxaddg").insertAdjacentHTML("beforeend",L.map(function(it){return pxCell(it).replace(' data-pxit="1"',' data-pxadd="1"').replace(/<\/i>$/,'<s data-c="Overlay" data-align="fill" class="tlsel"><i data-slot="br">'+TLIC.sel+"</i></s></i>")}).join(""));
  var mm=$("pxaddm");if(mm)mm.innerHTML=A.keys.length?'<button class="glass cap txt press" data-pxaddmore="1">'+t("pxa.more")+"</button>":"";if(A.items.length<60&&A.keys.length)pxaAddMore()},
  function(e){A.busy=false;var mm=$("pxaddm");if(mm)mm.innerHTML="<span>"+errText(e)+'</span><button class="glass cap txt press" data-pxaddmore="1">'+t("common.retry")+"</button>"})}
function pxaAddGo(){var A=PXM.add;if(!A||A.busy)return;var ids=Object.keys(A.sel);if(!ids.length)return;A.busy=true;$("pxaddgo").disabled=true;
 API.photosx.albumAdd(A.a.id,ids).then(function(r){PXM.add=null;shut();PXM.lists={};delete PXM.items[A.a.id];PXM.rid=null;pxaMount();pxToast(pxSay("pxb.addedN",(r.added||[]).length,[["pxb.skipDup",pxSk(r,"duplicate")]],{name:A.a.name}))},
  function(e){A.busy=false;if($("pxaddgo"))$("pxaddgo").disabled=false;pxFail(e)})}
/* the tile in the album grid follows the item's badges (favourite / viewed) */
(function(){var s0=lpsync;lpsync=function(id){s0(id);var it=LMI[id];if(!it)return;[].forEach.call(document.querySelectorAll('[data-pxit][data-it="'+(window.CSS&&CSS.escape?CSS.escape(id):id)+'"]'),function(nd){var b=nd.querySelector(".bdw,.tlm");if(b)b.remove();var h=photoGridMarks(it);if(h)nd.insertAdjacentHTML("beforeend",h)})}})();
function pxOpenV(id){var L=PXM.cur&&PXM.items[PXM.cur];if(!L)return;var i=-1;L.forEach(function(x,j){if(x.id===id)i=j});if(i<0)return;PV.lv={items:L,L:null,px:1};viewer(i,lvidx(L.length))}
/* ---- events ---- */
document.addEventListener("click",function(e){var tg=e.target,b=tg.closest&&tg.closest("button");if($("imx"))return;
 var pw=$("pxpw");if(pw&&(tg===pw||b&&b.dataset.pxpx)){e.stopPropagation();pxShClose();return}
 if(b&&b.dataset.pxpnew){e.stopPropagation();var P=PXM.pick;if(!P)return;pxForm({title:t("pxa.new"),name:"",ok:t("pxa.create"),go:function(nm){return API.photosx.albumNew({name:nm,ids:P.items.map(function(x){return x.id})}).then(function(r){PXM.lists={};pxDone();pxToast(pxSay("pxb.addedN",r.count||P.items.length,[],{name:r.name}))})}});return}
 if(b&&b.dataset.pxpa){e.stopPropagation();pxPickGo(b.dataset.pxpa);return}
 if(b&&b.dataset.pxb){e.stopPropagation();var p=pxSelCur();if(!p)return;pxRun(b.dataset.pxb,p.items(),pxCtx());return}
 if(b&&b.id==="upbtn"&&b.dataset.pxalb){e.stopPropagation();pxaClose();return}
 if(b&&(b.closest("#menu")||b.closest("#tree"))&&b.dataset.k!=null&&+b.dataset.k===phxK("albums")&&(!b.dataset.g||b.dataset.g==="0")&&PXM.cur&&S.g===0&&S.k[0]===phxK("albums")){PXM.cur=null;PXM.rid=null}   /* choosing "Albums" again = back to the list */
 if(b&&b.dataset.pxas){e.stopPropagation();PXM.scope=b.dataset.pxas;PXM.lerr=null;pxaMount();return}
 if(b&&b.dataset.pxanew){e.stopPropagation();pxaNew();return}
 if(b&&b.dataset.pxaretry){e.stopPropagation();PXM.lerr=null;if(PXM.cur)delete PXM.ierr[PXM.cur];pxaMount();return}
 if(b&&b.dataset.pxa){e.stopPropagation();pxaOpen(b.dataset.pxa);return}
 if(b&&b.dataset.pxaa){e.stopPropagation();pxaAct(b.dataset.pxaa);return}
 if(b&&b.dataset.pxaddgo){e.stopPropagation();pxaAddGo();return}
 if(b&&b.dataset.pxaddmore){e.stopPropagation();pxaAddMore();return}
 var ad=tg.closest&&tg.closest("[data-pxadd]");if(ad&&PXM.add){e.stopPropagation();var aid=ad.dataset.it;if(PXM.add.sel[aid])delete PXM.add.sel[aid];else PXM.add.sel[aid]=1;ad.classList.toggle("on",!!PXM.add.sel[aid]);var n=Object.keys(PXM.add.sel).length,g=$("pxaddgo");if(g){g.disabled=!n;g.textContent=n?t("pxa.addN",{n:n}):t("common.add")}return}
 var it=tg.closest&&tg.closest("[data-pxit]");if(it&&!b){e.stopPropagation();if(Date.now()-PXM.lp<700)return;var id=it.dataset.it;
  if(R.classList.contains("sel")){if(S.sel[id])delete S.sel[id];else S.sel[id]=1;it.classList.toggle("on",!!S.sel[id]);selupd();return}
  pxOpenV(id)}},true);
document.addEventListener("submit",function(e){if(e.target.id!=="pxf")return;e.preventDefault();pxFormGo()});
document.addEventListener("keydown",function(e){if(e.key!=="Escape")return;if($("pxpw")&&!document.querySelector("#ov .a2")){e.stopPropagation();pxShClose()}},true);
/* long press on a tile = start selecting with it (Immich) */
document.addEventListener("pointerdown",function(e){var it=e.target.closest&&e.target.closest("[data-pxit]");if(!it||e.button>0||R.classList.contains("sel"))return;var id=it.dataset.it;clearTimeout(PXM.lpx&&PXM.lpx.t);
 PXM.lpx={x:e.clientX,y:e.clientY,t:setTimeout(function(){PXM.lpx=null;PXM.lp=Date.now();selmode(true);S.sel[id]=1;var el=document.querySelector('[data-pxit][data-it="'+(window.CSS&&CSS.escape?CSS.escape(id):id)+'"]');if(el)el.classList.add("on");selupd()},480)}},true);
document.addEventListener("pointermove",function(e){var L=PXM.lpx;if(L&&Math.abs(e.clientX-L.x)+Math.abs(e.clientY-L.y)>10){clearTimeout(L.t);PXM.lpx=null}},true);
["pointerup","pointercancel"].forEach(function(ev){document.addEventListener(ev,function(){if(PXM.lpx){clearTimeout(PXM.lpx.t);PXM.lpx=null}},true)});
document.addEventListener("contextmenu",function(e){if(e.target.closest&&e.target.closest("[data-pxit]"))e.preventDefault()});
document.addEventListener("scroll",function(e){if(e.target&&e.target.id==="view"&&PXM.cur&&PXM.rid===PXM.cur&&$("phxv"))PXM.sy=e.target.scrollTop},{passive:true,capture:true});
PHX.view("albums",{render:function(el){pgHost(true);pxaRender(el)}});
PHX.on("draw",function(){pxaHead()});
PHX.on("change",function(){PXM.lists={};PXM.alb={};PXM.items={};PXM.cur=null;PXM.rid=null});
/* ---- public hooks ----
   PHX.selection.register(provider) / .unregister(key) / .changed() / .current() -> provider or null
     provider = {key, active() -> bool, items() -> [GridItem (needs id, mine, kind; fav / thumb / lat / lng / takenAt when known)], clear(), bar?: element (default #selbar)}
   PHX.bulk.actions(items, ctx) -> [{key, icon, label, red}]   keys: fav | unfav | album | rmalb | post | dl | read | arch | del
   PHX.bulk.run(key, items, ctx)                               ctx = {album: Album | null} (PHX.bulk.ctx() gives the current one)
   PHX.bulk.onPost(fn(refs))                                   F5 registers its composer; refs are 13 section 4.1 library references. Without it "Post" is not offered.
   PHX.albums.open(id) / .close() / .current()                  */
PHX.selection={register:function(p){PXM.provs=PXM.provs.filter(function(x){return x.key!==p.key});PXM.provs.push(p);pxSelUpd()},unregister:function(k){PXM.provs=PXM.provs.filter(function(x){return x.key!==k})},changed:function(){pxSelUpd()},current:pxSelCur};
PHX.bulk={actions:pxActs,run:pxRun,ctx:pxCtx,ref:pxRef,onPost:function(fn){PXM.post=fn||null}};
PHX.albums={open:function(id){if(phxGo("albums"))pxaOpen(id)},close:pxaClose,current:function(){return PXM.cur?PXM.alb[PXM.cur]||{id:PXM.cur}:null}};
/*@@seg:grid*/
/* ================= b56: Immich-style photo timeline (lane FI2; contract: nweb-backend/docs/13 §6.2 / §6.3) =================
   One entry: tlOn() ? tlContent() : the old grid. Nothing of the old Photos page is edited: this block only wraps a few
   global functions (content, wvmount, lvdraw, pvturn, shut, selupd, lpsync, lmreset, rsegs, rapply) and adds listeners.
   Data: GET /api/photos/timeline -> {buckets:[{key:"2026-11-01",count}],total}; GET /api/photos/timeline/:key -> {key,items:[GridItem]}.
   Layout (T-411): the grid is the kit's LazyGrid (sections = a day of a loaded month, or ONE section for a month not loaded yet), the scroller is <main id="view">
   lent to the kit as ScrollView[data-bare][data-anchor=keep], the fast scrubber is ScrubBar; this page measures nothing. Container events drive the data:
    - dqlazyrange (sections near the viewport) -> buckets fetched when the scroll settles or moves slowly, never while flinging / scrubbing;
    - dqlazytop (the section under the header) -> the day written to the address; dqscrub -> no fetching while dragging;
    - loaded buckets are an LRU capped by item count (TL.MAXIT); an evicted bucket keeps only its per-day counts (so its height stays exact).
   Cells are <i class="lz tlc" data-tl="id"> (not data-it): the page's own click handler ignores them, tlTap() below handles them.
   Hooks for the other lanes: window.NWEB_TL. */
var TL={force:false,on:null,s:null,S:{},el:null,m:null,g:null,secs:[],sec:{},near:[],top:null,MAXIT:9000,tick:0,fast:false,scrub:null,fly:0,reqs:[],selIt:{},want:null,dk:null,df:null,ly:0,lt:0,turnT:0,lpAt:0,lp:null,ds:null,lastSel:null};
(function(){var q;try{q=new URLSearchParams(location.search)}catch(_){q={get:function(){return null}}}TL.q=q;TL.force=q.get("photosbackend")==="immich";if(+q.get("tlmax"))TL.MAXIT=+q.get("tlmax")})();
var TLH=window.NWEB_TL={
 enable:function(on){TL.on=on==null?null:!!on;if(S.g===0)draw(true)},          /* FI1: features.timeline from /api/media/config; null = back to the URL flag */
 enabled:function(){return tlOn()},
 html:function(){return tlContent()},                                            /* the single entry (content() already calls it when tlOn()) */
 selection:function(){var ids=Object.keys(S.sel);return{ids:ids,items:ids.map(function(id){return TL.selIt[id]||LMI[id]||{id:id}})}},   /* FI4: the selection set (ids + the GridItems, kept even when their bucket was evicted) */
 clearSelection:function(){if(R.classList.contains("sel"))selmode(false)},
 onSelect:null,                                                                  /* FI4: function({ids,items}) after every change; also a "nwebtlsel" event on document */
 backup:null,                                                                    /* FI5 / N1: function(item) -> "ok" | "local" | null; then call refreshMarks() */
 refreshMarks:function(){if(TL.el)[].forEach.call(TL.el.querySelectorAll("[data-tl]"),function(n){tlRef(n.dataset.tl)})},
 bind:null,                                                                      /* FI1: opens the Immich binding prompt (falls back to unlock()) */
 cols:null,                                                                      /* optional function(width) -> column count (a future setting) */
 refresh:function(hard){var T=TL.s;if(!T)return;if(hard){T.B.forEach(function(b){tlDropBucket(T,b,true)})}tlLoadMeta(T,true)},
 goto:function(d){tlGoto(d)},                                                    /* "2026-11" or "2026-11-14" */
 reqs:TL.reqs,                                                                   /* every bucket key requested so far (checks / diagnostics) */
 state:function(){var T=TL.s;return T?{meta:T.meta,buckets:T.B.length,total:T.total,sections:(TL.secs||[]).length,range:TL.g?TL.g.range():null,loaded:T.B.filter(function(b){return b.st===2}).map(function(b){return b.key}),items:T.n,top:TL.top,date:TL.dk}:null}};
function tlOn(){return TL.on!=null?!!TL.on:TL.force}
function tlShown(){return S.g===0&&(S.k[0]===0||!!photoTimelineOrder())&&tlOn()}
function tlP2(n){return(n<10?"0":"")+n}
/* ---- data ---- */
function tlQs(){var params=new URLSearchParams(),order=photoTimelineOrder(),kind=lpkind();
 if(kind!=="all")params.set("kind",kind);if(order)params.set("orderBy",order);
 return params.size?"?"+params:""}
function tlFetchMeta(){return API.live?areq("GET","/api/photos/timeline"+tlQs()):tlDemoMeta(lpkind())}
function tlFetchBucketPage(key,cursor){
 var q=tlQs(),sep=q?"&":"?";q+=(sep+"limit=200")+(cursor?"&cursor="+encodeURIComponent(cursor):"");
 if(API.live)return areq("GET","/api/photos/timeline/"+encodeURIComponent(key)+q);
 var added=photoTimelineOrder()==="createdAt";
 return tlDemoBucket(key,lpkind()).then(function(bucket){if(added)bucket.items.sort(function(a,b){return String(b.createdAt||"").localeCompare(String(a.createdAt||""))});return bucket})}
function tlFetchBucket(key){TL.reqs.push(key);return tlFetchBucketPage(key,null)}
function tlState(){var order=photoTimelineOrder(),k=lmuid()+"|"+(order||"timeline")+"|"+lpkind()+"|"+(API.live?1:0),T=TL.S[k];
 if(!T){var ks=Object.keys(TL.S);if(ks.length>3)delete TL.S[ks[0]];T=TL.S[k]={key:k,orderBy:order,meta:"idle",err:null,busy:false,B:[],ix:{},total:0,H:0,cols:0,cw:0,W:0,n:0,an:null,go:null,at:0}}
 TL.s=T;if(T.meta==="idle")tlLoadMeta(T);return T}
function tlLoadMeta(T,quiet){if(T.busy)return;T.busy=true;if(!quiet)T.meta="busy";
 tlFetchMeta().then(function(r){T.busy=false;T.at=Date.now();var ch=tlSetMeta(T,r||{});T.meta="ok";T.err=null;if(!quiet||ch)tlRedraw(T)},
  function(e){T.busy=false;if(quiet)return;T.meta="err";T.err=e;lmerr(e);tlRedraw(T)})}
function tlRedraw(T){if(TL.s===T&&tlShown()&&$("view"))draw(true)}
/* new bucket list: a bucket whose count did not change keeps what it had loaded; returns whether anything changed */
function tlSetMeta(T,r){var old=T.ix,B=[],ix={},ch=false,sum=0;
 (r.buckets||[]).forEach(function(x){var n=+x.count||0;if(n<=0||!x.key)return;var b=old[x.key];if(!b||b.n!==n){if(b)tlDropBucket(T,b,true);b={key:String(x.key),n:n,st:0,items:null,days:null,nextCursor:null,fetching:false,h:0,top:0,ts:0,et:0};ch=true}B.push(b);ix[b.key]=b;sum+=n});
 for(var k in old)if(!ix[k]){tlDropBucket(T,old[k],true);ch=true}
 if(B.length!==T.B.length)ch=true;T.B=B;T.ix=ix;T.total=r.total!=null?+r.total:sum;return ch}
function tlDropBucket(T,b,all){if(b.items){var keep={};if(PV.lv&&PV.lv.tl)PV.lv.items.forEach(function(x){keep[x.id]=1});
  b.items.forEach(function(x){if(!keep[x.id]&&!S.sel[x.id]){delete LMI[x.id];delete LPD[x.id]}});T.n-=b.items.length;b.items=null}
 b.st=0;b.fetching=false;b.nextCursor=null;if(all)b.days=null}
/* the local calendar day a photo was taken on: the capture time shifted by its own offset (not the viewer's time zone) */
function tlDay(it){var ms=Date.parse(it.takenAt);if(isNaN(ms))return"";var off=it.tzOffsetHours;if(off==null||isNaN(off))off=-new Date(ms).getTimezoneOffset()/60;
 var d=new Date(ms+off*36e5);return d.getUTCFullYear()+"-"+tlP2(d.getUTCMonth()+1)+"-"+tlP2(d.getUTCDate())}
function tlFmt(){var f=TL.df;if(!f||f.l!==LANG){f=TL.df={l:LANG,c:{},
  day:new Intl.DateTimeFormat(LOC(),{year:"numeric",month:"short",day:"numeric",weekday:"short",timeZone:"UTC"}),
  mon:new Intl.DateTimeFormat(LOC(),{year:"numeric",month:"long",timeZone:"UTC"}),yr:new Intl.DateTimeFormat(LOC(),{year:"numeric",timeZone:"UTC"})}}return f}
function tlDayLabel(k){if(!k)return t("tl.noDate");var f=tlFmt(),v=f.c[k];if(v)return v;var p=k.split("-");return f.c[k]=(p.length>2?f.day:f.mon).format(Date.UTC(+p[0],p[1]-1,+p[2]||1))}
function tlMonLabel(key){return tlDayLabel(String(key).slice(0,7))}
function tlSetItems(T,b,items,nextCursor,append,mixed){var D=[],cur=null,A=append&&b.items?b.items.slice():[],seen={};if(mixed)b._lpMixed=true;A.forEach(function(x){seen[x.id]=1});
 (items||[]).forEach(function(x){if(!x||x.id==null)return;x=lmput(x);if(seen[x.id])return;seen[x.id]=1;A.push(x)});
 var localSort=window.NWEB_LOCAL_PHOTOS&&typeof window.NWEB_LOCAL_PHOTOS.sort==="function"?window.NWEB_LOCAL_PHOTOS.sort:null;
 if(append&&b._lpMixed&&T.orderBy!=="createdAt"&&localSort)A.sort(localSort);
 A.forEach(function(x,idx){var k=T.orderBy==="createdAt"?String(x.createdAt||b.key).slice(0,10):tlDay(x);if(!cur||cur.k!==k){cur={k:k,n:0,i0:idx,y:0,h:0};D.push(cur)}cur.n++});
 if(b.items)T.n-=b.items.length;b.items=A;b.days=D;b.nextCursor=nextCursor||null;b.fetching=false;b.st=2;b.ts=++TL.tick;T.n+=A.length;
 if(b.nextCursor&&A.length<b.n)D.push({k:null,n:b.n-A.length,i0:A.length,y:0,h:0,placeholder:true})}
/* ---- thumbhash -> average colour (the first 3 bytes hold the DC terms): a cheap placeholder colour, no canvas ---- */
function tlAvg(h){if(!h)return"";try{var s=atob(String(h).replace(/-/g,"+").replace(/_/g,"/").slice(0,4)),v=s.charCodeAt(0)|s.charCodeAt(1)<<8|s.charCodeAt(2)<<16,
  l=(v&63)/63,p=(v>>6&63)/31.5-1,q=(v>>12&63)/31.5-1,b=l-2/3*p,r=(3*l-b+q)/2,g=r-q,c=function(x){return Math.max(0,Math.min(255,Math.round(x*255)))};return"rgb("+c(r)+","+c(g)+","+c(b)+")"}catch(_){return""}}
/* ---- P3 段（LazyGrid 的 sections）：载入过的月按天分段（日头吸顶），没载入的月是一整段占位；位置、列数、行高全由容器给，这里不量 ---- */
function tlSecs(T){var S=[],used={};T.B.forEach(function(b){var mk=b.key.slice(0,7);
 if(b.days){b.days.forEach(function(d){var id=d.placeholder?mk+"-more":d.k||mk+"-nodate",n=0,base=id;while(used[id])id=base+"#"+ ++n;used[id]=1;S.push({id:id,title:d.placeholder?"":tlDayLabel(d.k),count:d.n,b:b,d:d})})}
 else{var id=mk,n=0;while(used[id])id=mk+"#"+ ++n;used[id]=1;S.push({id:id,title:tlMonLabel(b.key),count:b.n,b:b,d:null})}});return S}
function tlSecMap(S){TL.secs=S;TL.sec={};S.forEach(function(s){TL.sec[s.id]=s})}
function tlSync(){var T=TL.s;if(!T||!TL.g||!TL.el||!TL.el.isConnected)return;var S=tlSecs(T);tlSecMap(S);TL.g.update(S)}
/* ScrubBar 的刻度：每月一格，权重＝张数；每年第一个月写年份小字 */
function tlTicks(){var T=TL.s,bar=$("tlsb");if(!T||!bar||!window.DQScrubBar)return;var yr="",f=tlFmt();DQScrubBar.set(bar,T.B.map(function(b){var y=b.key.slice(0,4),mark=y!==yr?f.yr.format(Date.UTC(+y,0,1)):null;yr=y;return{id:b.key.slice(0,7),label:tlMonLabel(b.key),mark:mark,weight:b.n}}))}
function tlBar(on){var b=$("tlsb");if(!on){if(b)b.remove();return}if(b)return;b=document.createElement("div");b.id="tlsb";b.setAttribute("data-c","ScrubBar");b.setAttribute("data-for","#view");b.setAttribute("aria-label",t("tl.scrub"));$("app").appendChild(b)}
/* 页面滚动区（main）借容器的绑定：保锚、吸顶、LazyGrid、近底加载；它自己的内边距不动（data-bare） */
function pgHost(on,more){var m=$("view");if(!m)return;if(on){m.setAttribute("data-c","ScrollView");m.setAttribute("data-bare","");m.setAttribute("data-anchor","keep");if(more)m.setAttribute("data-load-more","");else m.removeAttribute("data-load-more")}
 else{m.removeAttribute("data-c");m.removeAttribute("data-bare");m.removeAttribute("data-anchor");m.removeAttribute("data-load-more")}}
/* 日期 "2026-11" 或 "2026-11-14" → 该去的段 id；没有这个月就取最近的更早的月 */
function tlSecFor(T,d){var B=T.B,i=0,mk=d.slice(0,7);while(i<B.length-1&&B[i].key.slice(0,7)>mk)i++;var b=B[i];if(!b)return null;
 var L=(TL.secs||[]).filter(function(s){return s.b===b});if(!L.length)return null;
 if(d.length>7&&b.key.slice(0,7)===mk){for(var j=0;j<L.length;j++)if(L[j].d&&L[j].d.k&&L[j].d.k<=d)return L[j].id;return L[L.length-1].id}
 return L[0].id}
function tlGo(d){var T=TL.s,m=TL.m;if(!T||!m)return;var id=tlSecFor(T,d);if(id)DQLayout.scrollTo(m,id,"top")}
function tlGoto(d){var T=TL.s;d=String(d||"");if(!/^\d{4}-\d\d(-\d\d)?$/.test(d))return;if(!T||T.meta!=="ok"||!TL.el){TL.want=d;return}T.go=d;tlGo(d);tlSettleSoon()}
/* ---- markup ---- */
function tlContent(){var T=tlState();
 if(T.meta==="err"){var e=T.err||{},c=e.code;
  if(c==="immich_not_bound"||c==="emby_not_bound")return'<div class="empty ulke"><i class="ulki">'+IC.lock+"</i><b>"+t("unlock.titleP")+"</b><span>"+t("unlock.sub")+'</span><button class="ulkgo press" data-tlbind="1">'+t("unlock.btn")+"</button></div>";
  var net=!e.status||c==="immich_unavailable"||c==="immich_unreachable"||c==="network";
  return'<div class="empty">'+IC.cloud+"<b>"+t(net?"tl.unreachable":"err.loadFail")+"</b><span>"+(net?t("tl.unreachableSub"):errText(e))+'</span><button class="glass cap txt press" data-tlretry="1">'+t("common.retry")+"</button></div>"}
 if(T.meta!=="ok")return lmwait();
 if(!T.B.length)return S.pmt?lmempty(IC.img,"photos.emptyKind"):lmempty(IC.img,"photos.empty","tl.emptySub");
 return'<div class="tl" id="tl" data-c="LazyGrid" data-bleed="end" role="list" aria-label="'+t("tl.title")+'"></div>'}
/* 角标放进 Overlay 的四角槽（data-slot）：位置由容器给 */
function tlMarks(it){var h="",v=it.kind==="video",bk=it.localId?(it.assetId?"ok":"local"):typeof TLH.backup==="function"?TLH.backup(it):null,u=meU();
 if(v||it.live||it.pano||it.stack&&it.stack.count>1)h+='<em data-slot="tr">'+(it.pano?'<b class="tp">360°</b>':"")+(it.stack&&it.stack.count>1?'<b class="tk">'+it.stack.count+"</b>"+TLIC.stack:"")+(v?(it.duration!=null?"<b>"+fmt(it.duration)+"</b>":"")+TLIC.play:it.live?TLIC.live:"")+"</em>";   /* 角标全集（线 2）：360° 全景 */
 if(u&&(it.fav||it.read||it.archived||it.mine===false&&phxImm()))h+='<em data-slot="bl">'+(it.fav?'<u class="hf">'+IC.heart+"</u>":"")+(it.read?"<u>"+IC.chk+"</u>":"")+(it.archived?"<u>"+TLIC.archive+"</u>":"")+(it.mine===false&&phxImm()?"<u>"+TLIC.users+"</u>":"")+"</em>";   /* 已归档 / 别人的照片（伙伴、共享相册） */
 if(bk==="ok"||bk==="local"){var bl=t(bk==="ok"?"backup.done":"photos.localOnly.badge");h+='<em data-slot="br" data-bk="'+bk+'" aria-label="'+imesc(bl)+'" title="'+imesc(bl)+'">'+(bk==="ok"?TLIC.bkok:TLIC.bkno)+"</em>";}
 return h}
var TLIC={archive:{{I:archive}},users:{{I:users}},play:{{I:circle-play}},live:{{I:circle-dot}},stack:{{I:layers}},bkok:{{I:cloud-check}},bkno:{{I:cloud-off}},
 sel:'<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11.25"/><path d="M6 12.5l4 4 8-9"/></svg>'};
/* 一格：容器按需叫（只画视野附近）；没有数据的格（没载入的月、还没取的页）画灰块。tlCell／tlPaint 保留旧名：别的线（b85 属主角标、pe7 编辑中缩略图、b119 本机照片）包着它们加东西 */
function tlCell(it){var tp=document.createElement("template");
 /* 滚动中不开图：缩略图地址先放 data-src，由 tlSettle 在停下来后按自适应加载器（netLoad）开，免得大图库一屏开成百上千个请求 */
 tp.innerHTML='<i class="lz tlc'+(S.sel[it.id]?" on":"")+'" role="listitem" data-tl="'+mdesc(it.id)+'" style="background-color:'+tlAvg(it.thumbhash)+'"><img alt="" decoding="async" draggable="false" data-src="'+mdesc(it.thumb)+'"><s data-c="Overlay" data-align="fill" class="tlsel"><i data-slot="tl">'+TLIC.sel+'</i></s><s data-c="Overlay" data-align="fill" class="tlm">'+tlMarks(it)+"</s></i>";return tp.content.firstElementChild}
function tlCellFor(sec,i){var b=sec.b,d=sec.d,it=b&&b.items&&d&&!d.placeholder?b.items[d.i0+i]:null;if(!it)return'<i class="lz tlc tlph" aria-hidden="true"></i>';return tlCell(it)}
function tlPaint(){}   /* 容器画完格子后的挂钩：旧引擎自己画，现在容器画；留着让别的线包 */
function tlRelease(nd){var im=nd.firstChild;if(!im||im.tagName!=="IMG")return;if(typeof netCancel==="function")netCancel(im);if(im.getAttribute("src")&&!im.complete)im.removeAttribute("src")}
function tlNode(id){return TL.el?TL.el.querySelector('[data-tl="'+String(id).replace(/["\\]/g,"\\$&")+'"]'):null}
function tlRef(id){var nd=tlNode(id),it=LMI[id];if(!nd||!it)return;nd.classList.toggle("on",!!S.sel[id]);var h=tlMarks(it);if(nd._m!==h){nd.lastChild.innerHTML=h;nd._m=h}}
/* ---- 取数：容器说哪些段在视野附近（dqlazyrange），停下来再取；拖滑块、快速滚动时不取 ---- */
function tlFetchNear(T){(TL.near||[]).forEach(function(id){var s=TL.sec[id];if(!s||s.b.fetching)return;var b=s.b;b.ts=++TL.tick;
 if(b.st!==2){tlNeed(T,b);return}
 if(b.nextCursor&&s.d&&(s.d.placeholder||b.days[b.days.length-1]===s.d))tlNeed(T,b)})}
function tlNeed(T,b){if(b.st===1||b.fetching||TL.fly>=3)return;if(b.st===3&&Date.now()-b.et<4000)return;var first=b.st!==2;b.fetching=true;if(first)b.st=1;TL.fly++;
 var p=first?tlFetchBucket(b.key):tlFetchBucketPage(b.key,b.nextCursor);
 p.then(function(r){TL.fly--;if(T.ix[b.key]!==b){b.fetching=false;return}tlLoaded(T,b,(r&&r.items)||[],r&&r.nextCursor,first,!!(r&&r._lpMixed))},
  function(e){TL.fly--;b.fetching=false;b.st=3;b.et=Date.now();lmerr(e);if(TL.s===T&&TL.el&&!TL.errT){TL.errT=1;toast(errText(e));setTimeout(function(){TL.errT=0},5000)}})}
/* 一个月到了：换成按天的段；正在看的位置由容器保锚（data-anchor=keep），不在这里补偿滚动 */
function tlLoaded(T,b,items,nextCursor,first,mixed){tlSetItems(T,b,items,nextCursor,!first,mixed);if(PV.lv&&PV.lv.tl&&PV.lv.tl.T===T&&$("pv"))tlNear(PV.n);
 if(!(TL.s===T&&TL.g&&TL.el&&TL.el.isConnected))return;
 tlSync();if(T.go&&T.ix[T.go.slice(0,7)+"-01"]===b){var g=T.go;T.go=null;tlGo(g)}
 tlEvict(T);tlSettleSoon()}
function tlEvict(T){if(T.n<=TL.MAXIT)return;var near={},pv=PV.lv&&PV.lv.tl&&PV.lv.tl.T===T?PV.lv.tl:null;(TL.near||[]).forEach(function(id){var s=TL.sec[id];if(s)near[s.b.key]=1});
 var L=T.B.filter(function(b,i){return b.st===2&&!near[b.key]&&!(pv&&i>=pv.lo&&i<=pv.hi)}).sort(function(a,b){return a.ts-b.ts}),ch=false;
 for(var i=0;i<L.length&&T.n>TL.MAXIT;i++){tlDropBucket(T,L[i],false);ch=true}if(ch)tlSync()}
/* ---- mount (after every draw) ---- */
function tlMount(){var el=$("tl"),T=TL.s,pg=$("pglz");pgHost(!!el||!!pg||!!document.querySelector("#view .pxa"),!!pg);
 if(!el||!T){TL.el=null;TL.g=null;TL.m=null;tlBar(false);pgMount();return}
 TL.el=el;TL.m=$("view");tlSecMap(tlSecs(T));
 TL.g=DQLazyGrid.mount(el,{sections:TL.secs,cell:tlCellFor,release:tlRelease});
 tlBar(true);tlTicks();tlSelSync();
 if(TL.want){T.go=TL.want;TL.want=null}
 if(T.go)tlGo(T.go);
 tlSettleSoon()}
/* ---- scrolling ---- */
document.addEventListener("scroll",function(e){if(e.target!==TL.m||!TL.el)return;var y=TL.m.scrollTop,now=performance.now(),dt=now-TL.lt;if(dt>0&&dt<200)TL.fast=Math.abs(y-TL.ly)/dt>2.2;TL.ly=y;TL.lt=now;tlSettleSoon()},true);   /* 2.2 像素／毫秒以上算在甩，不开图不取数 */
["wheel","touchstart","keydown"].forEach(function(n){document.addEventListener(n,function(){if(TL.s)TL.s.go=null},{capture:true,passive:true})});   /* 自己滚了，就不再追「去某天」的目标 */
document.addEventListener("dqlazyrange",function(e){if(e.target!==TL.el)return;TL.near=e.detail.ids;tlPaint();tlSettleSoon()});
document.addEventListener("dqlazytop",function(e){if(e.target===TL.el)TL.top=e.detail.id});
document.addEventListener("dqscrub",function(e){if(!TL.el)return;clearTimeout(TL.scT);if(e.detail.phase==="end"){TL.scrub=null;tlSettle()}else{TL.scrub="drag";TL.scT=setTimeout(function(){if(TL.scrub==="drag"){TL.scrub="rest";tlSettle()}},160)}});   /* 拖着滑块不取数；停 160ms 取视野里的月 */
function tlSettleSoon(){clearTimeout(TL.stT);TL.stT=setTimeout(tlSettle,130)}
function tlTopKey(){var s=TL.sec&&TL.sec[TL.top];return s?s.d&&s.d.k?s.d.k:s.b.key.slice(0,7):null}
function tlSettle(){var T=TL.s;if(!TL.el||!TL.el.isConnected||!T)return;TL.fast=false;
 if(!TL.scrub||TL.scrub==="rest"){[].forEach.call(TL.el.querySelectorAll("img[data-src]"),function(im){var u=im.dataset.src;im.removeAttribute("data-src");if(typeof netLoad==="function")netLoad(im,u);else im.src=u});tlFetchNear(T)}
 var dk=TL.m.scrollTop>1?tlTopKey():null;if(dk!==TL.dk){TL.dk=dk;rsync()}}
document.addEventListener("visibilitychange",function(){var T=TL.s;if(document.visibilityState==="visible"&&T&&T.meta==="ok"&&TL.el&&TL.el.isConnected)tlLoadMeta(T,true)});   /* back to the foreground: re-read the bucket list (stands in for live updates in phase 1) */
/* keyboard: PageUp / PageDown / Home / End move the timeline whatever has focus (not while typing, not under an overlay) */
addEventListener("keydown",function(e){if(!TL.el||!TL.el.isConnected||e.altKey||e.ctrlKey||e.metaKey||e.defaultPrevented)return;var k=e.key;if(k!=="PageUp"&&k!=="PageDown"&&k!=="Home"&&k!=="End")return;
 var tg=e.target;if(tg&&tg.closest&&tg.closest("input,textarea,select,[contenteditable]"))return;if($("ov").firstElementChild||R.classList.contains("watching")||!$("menu").hidden)return;
 e.preventDefault();TL.s.go=null;DQLayout.page(TL.m,k==="Home"?-2:k==="End"?2:k==="PageUp"?-1:1)});
/* ---- tap / long-press / selection ---- */
function tlLoc(T,id){for(var i=0;i<T.B.length;i++){var b=T.B[i];if(b.st!==2)continue;for(var j=0;j<b.items.length;j++)if(b.items[j].id===id)return{bi:i,j:j}}return null}
function tlSelSync(){var k,ch=false;for(k in S.sel)if(!TL.selIt[k]&&LMI[k]){TL.selIt[k]=LMI[k];ch=true}for(k in TL.selIt)if(!S.sel[k]){delete TL.selIt[k];ch=true}
 if(!ch)return;if(!Object.keys(S.sel).length)TL.lastSel=null;var s=TLH.selection();if(typeof TLH.onSelect==="function")try{TLH.onSelect(s)}catch(_){}
 try{document.dispatchEvent(new CustomEvent("nwebtlsel",{detail:{count:s.ids.length}}))}catch(_){}}
function tlPick(id,on){if(on==null)on=!S.sel[id];if(on)S.sel[id]=1;else delete S.sel[id];var nd=tlNode(id);if(nd)nd.classList.toggle("on",on)}
function tlRange(T,a,z,on){if(!a||!z)return;if(a.bi>z.bi||a.bi===z.bi&&a.j>z.j){var x=a;a=z;z=x}
 for(var i=a.bi;i<=z.bi;i++){var b=T.B[i];if(b.st!==2)continue;for(var j=i===a.bi?a.j:0,e=i===z.bi?z.j:b.items.length-1;j<=e;j++)tlPick(b.items[j].id,on)}}
function tlSelEnter(){if(R.classList.contains("sel"))return;R.classList.add("sel");S.sel={};menu(false);$("selbtn").textContent=t("common.done")}   /* same as selmode(true) without the redraw (the pressed cell must stay in the DOM for the drag) */
function tlTap(c,e){var T=TL.s,id=c.dataset.tl;if(!T)return;
 if(R.classList.contains("sel")){if(e&&e.shiftKey&&TL.lastSel&&S.sel[TL.lastSel])tlRange(T,tlLoc(T,TL.lastSel),tlLoc(T,id),true);else tlPick(id);TL.lastSel=id;selupd();return}
 tlOpen(id)}
document.addEventListener("click",function(e){var tg=e.target;if(!tg.closest)return;
 if(tg.closest("[data-tlretry]")){var T=TL.s;if(T){T.meta="idle";draw(true)}return}
 if(tg.closest("[data-tlbind]")){if(typeof TLH.bind==="function")TLH.bind();else unlock();return}
 var c=tg.closest(".tlc");if(!c||!TL.el||!TL.el.contains(c))return;if(Date.now()-TL.lpAt<700)return;tlTap(c,e)});
document.addEventListener("contextmenu",function(e){if(e.target.closest&&e.target.closest(".tl"))e.preventDefault()});
/* long-press a cell: selection mode with that cell picked; keep the finger down and move = pick everything between (cells on screen only, no auto-scroll) */
(function(){var end=function(){if(TL.lp){clearTimeout(TL.lp.t);TL.lp=null}if(TL.ds){TL.ds=null;document.removeEventListener("touchmove",stopScroll,{passive:false})}},stopScroll=function(e){if(TL.ds&&e.cancelable)e.preventDefault()};
 document.addEventListener("pointerdown",function(e){end();var c=e.target.closest&&e.target.closest(".tlc");if(!c||!TL.el||!TL.el.contains(c)||e.button>0||!meU()||mrog())return;var id=c.dataset.tl;
  TL.lp={x:e.clientX,y:e.clientY,id:e.pointerId,t:setTimeout(function(){var T=TL.s;TL.lp=null;if(!T||!tlNode(id))return;TL.lpAt=Date.now();tlSelEnter();tlPick(id,true);TL.lastSel=id;selupd();
    TL.ds={id:e.pointerId,a:tlLoc(T,id),on:{}};TL.ds.on[id]=1;document.addEventListener("touchmove",stopScroll,{passive:false});try{navigator.vibrate&&navigator.vibrate(8)}catch(_){}},480)}});
 document.addEventListener("pointermove",function(e){var p=TL.lp,g=TL.ds;if(p&&e.pointerId===p.id&&(Math.abs(e.clientX-p.x)>8||Math.abs(e.clientY-p.y)>8)){clearTimeout(p.t);TL.lp=null}
  if(!g||e.pointerId!==g.id||!g.a)return;TL.lpAt=Date.now();var el=document.elementFromPoint(e.clientX,e.clientY),c=el&&el.closest&&el.closest(".tlc"),T=TL.s;if(!c||!T||c.dataset.tl===g.cur)return;g.cur=c.dataset.tl;
  var z=tlLoc(T,g.cur),k;if(!z)return;for(k in g.on)tlPick(k,false);g.on={};var a=g.a,x;if(a.bi>z.bi||a.bi===z.bi&&a.j>z.j){x=a;a=z;z=x}
  for(var i=a.bi;i<=z.bi;i++){var b=T.B[i];if(b.st!==2)continue;for(var j=i===a.bi?a.j:0,n=i===z.bi?z.j:b.items.length-1;j<=n;j++){g.on[b.items[j].id]=1;tlPick(b.items[j].id,true)}}selupd()});
 ["pointerup","pointercancel"].forEach(function(n){document.addEventListener(n,function(){if(TL.ds)TL.lpAt=Date.now();end()})});
 document.addEventListener("scroll",function(e){if(TL.lp&&e.target===TL.m){clearTimeout(TL.lp.t);TL.lp=null}},true)})();
/* ---- viewer: the existing one (PV.lv). Its list is a dense window of whole buckets around the tapped photo; it grows a bucket at a
   time as paging gets near either end (prepending shifts PV.n, so that is done right after a draw, never during a page turn) ---- */
function tlOpen(id){var T=TL.s,p=T&&tlLoc(T,id);if(!p)return;var it=T.B[p.bi].items[p.j];if(!API.live)tlDemoApi();var items=T.B[p.bi].items.slice(),j=-1;for(var q=0;q<items.length;q++)if(items[q].id===id){j=q;break}if(j<0)return;PV.lv={items:items,L:null,tl:{T:T,lo:p.bi,hi:p.bi}};viewer(j,lvidx(items.length))}
function tlNear(n){var A=PV.lv,X=A&&A.tl;if(!X||!$("pv"))return;var T=X.T,W=A.items,b;
 if(performance.now()-TL.turnT<420){clearTimeout(TL.nearT);TL.nearT=setTimeout(function(){if(PV.lv===A&&$("pv"))tlNear(PV.n)},430);return}
 if(W.length-n<=40&&X.hi<T.B.length-1){b=T.B[X.hi+1];if(b.st===2){X.hi++;b.ts=++TL.tick;var add=b.items;for(var i=0;i<add.length;i++)W.push(add[i]);PV.list=lvidx(W.length);lptb(PV.n)}else tlNeed(T,b)}
 if(n<40&&X.lo>0){b=T.B[X.lo-1];if(b.st===2){X.lo--;b.ts=++TL.tick;var add0=b.items,k=add0.length,old=W.slice(),j;W.length=0;for(j=0;j<k;j++)W.push(add0[j]);for(j=0;j<old.length;j++)W.push(old[j]);
   PV.n+=k;PV.list=lvidx(W.length);PV.tlo=null;var im=$("pvs").firstChild;if(im&&im.dataset&&im.dataset.lvi!=null)im.dataset.lvi=PV.n;lptb(PV.n)}else tlNeed(T,b)}}
/* closing the viewer: if paging moved away from what is on screen, bring the last photo into view */
function tlReveal(it){var T=TL.s,el=TL.el;if(!T||!el||!el.isConnected||!it||!TL.g)return;var p=tlLoc(T,it.id);if(!p)return;var b=T.B[p.bi],sec=null;(TL.secs||[]).forEach(function(s){if(s.b===b&&s.d&&!s.d.placeholder&&p.j>=s.d.i0&&p.j<s.d.i0+s.d.n)sec=s});if(!sec)return;
 var nd=tlNode(it.id);if(nd)nd.scrollIntoView({block:"nearest"});else{DQLayout.scrollTo(TL.m,sec.id,"top");setTimeout(function(){var n2=tlNode(it.id);if(n2)n2.scrollIntoView({block:"center"})},90)}tlSettleSoon()}
/* ---- wraps (the originals are untouched) ---- */
(function(){var c0=content,w0=wvmount,l0=lvdraw,t0=pvturn,s0=shut,u0=selupd,y0=lpsync,r0=lmreset,g0=rsegs,a0=rapply;
 content=function(g,k){if(g===0&&k===0&&tlOn()&&mstate("photo")==="ok")return tlContent();return c0(g,k)};
 wvmount=function(){w0();tlMount()};
 lvdraw=function(){l0();if(PV.lv&&PV.lv.tl)tlNear(PV.n)};
 pvturn=function(d,f){TL.turnT=performance.now();return t0(d,f)};
 shut=function(){var it=PV.lv&&PV.lv.tl&&$("pv")?PV.lv.items[PV.n]:null;s0();if(it)tlReveal(it)};
 selupd=function(){u0();tlSelSync()};
 lpsync=function(id){y0(id);tlRef(id)};
 lmreset=function(){r0();TL.S={};TL.s=null;TL.selIt={}};
 /* address: #/photos/grid/2026-11-14 = the day at the top of the timeline (written when scrolling stops; read once at start) */
 rsegs=function(){var a=g0();if(TL.dk&&TL.el&&TL.el.isConnected&&tlShown()&&a[0]===NAV[0].id){var i=2;while(i<a.length&&String(a[i]).charAt(0)!=="~")i++;if(i===2)a.splice(2,0,TL.dk)}return a};
 rapply=function(a){if(a[0]===NAV[0].id&&a[2]&&/^\d{4}-\d\d(-\d\d)?$/.test(a[2])){TL.want=a[2];a=a.slice(0,2).concat(a.slice(3))}
  if(a[0]===NAV[0].id&&tlOn()&&!API.live){var i=a.indexOf("~p");if(i>1)a=a.slice(0,i)}   /* demo: a synthetic photo id cannot be reopened by the old demo viewer */
  return a0(a)}})();
/* ---- b56 demo backend: a synthetic library behind the doc-13 timeline shapes (demo mode only) ----
   Deterministic (seeded), so checks and screenshots are repeatable: ?tln= total (default 30000; 100000 for the big run), 96 months back
   from 2026-11, very uneven months (some empty, a few "trip" months with thousands), 8 % videos, live photos, stacks, favourites,
   two owners mixed (only the "mine" flag differs: nothing in the grid shows it), capture offsets +9 / +8 / +1 / -5 so that the local
   day differs from the UTC day around midnight (the first photo of every month is taken at 00:30 local time on the 1st).
   Thumbnails are small inline SVGs (a colour from the id + "month/day #n"); thumbhash carries the same average colour.
   ?tllag= ms per answer (default 180), ?tlstate=empty|error|unbound|offline, ?tlbk=1 feeds the backup-mark slot. */
var TLD={N:0,M:null,lag:180,mine:{}};
function tlRnd(a){return function(){a|=0;a=a+0x6D2B79F5|0;var t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
function tlHash(a,b){var h=Math.imul(a^0x9E3779B9,0x85EBCA6B)^Math.imul(b+0x7F4A7C15,0xC2B2AE35);h^=h>>>15;h=Math.imul(h,0x2C1B3C6D);h^=h>>>12;return h>>>0}
function tlDemoKind(seed,i){return tlHash(seed,i)%100<8?"video":"photo"}
function tlDemoMonths(){if(TLD.M)return TLD.M;var q=TL.q,N=TLD.N=Math.max(50,+q.get("tln")||30000),r=tlRnd(20261116),M=[],y=2026,mo=11,sum=0,i;if(q.get("tllag")!=null)TLD.lag=+q.get("tllag")||0;
 for(i=0;i<96;i++){var x=r(),w=x<.08?0:x<.55?.2+r()*.6:x<.9?1+r()*2:5+r()*9;if(i<3||mo===1||mo===12)w=Math.max(w,.5);M.push({y:y,mo:mo,w:w,seed:y*12+mo});sum+=w;if(--mo<1){mo=12;y--}}
 var left=N,big=0;M.forEach(function(m,j){m.n=m.w?Math.max(1,Math.round(m.w/sum*N)):0;left-=m.n;if(m.n>M[big].n)big=j});M[big].n=Math.max(1,M[big].n+left);
 M.forEach(function(m){m.key=m.y+"-"+tlP2(m.mo)+"-01";m.nv=0;for(var k=0;k<m.n;k++)if(tlDemoKind(m.seed,k)==="video")m.nv++});
 return TLD.M=M.filter(function(m){return m.n>0})}
function tlDemoWait(v,err){var st=TL.q.get("tlstate");return new Promise(function(ok,no){setTimeout(function(){if(st==="offline")no(aerr(0,"network"));else if(st==="error")no(aerr(502,"immich_unavailable"));else if(st==="unbound")no(aerr(403,"immich_not_bound"));else ok(v())},TLD.lag)})}
function tlDemoMeta(kind){return tlDemoWait(function(){if(TL.q.get("tlstate")==="empty")return{buckets:[],total:0};var B=[],tot=0;
  tlDemoMonths().forEach(function(m){var n=demoFamilyTimelineCount(m,kind);if(n>0){B.push({key:m.key,count:n});tot+=n}});return{buckets:B,total:tot}})}
function tlDemoBucket(key,kind){return tlDemoWait(function(){var m=tlDemoMonths().filter(function(x){return x.key===key})[0];if(!m)return{key:key,items:[]};
  var r=tlRnd(m.seed*7919),dim=new Date(Date.UTC(m.y,m.mo,0)).getUTCDate();if(m.y===2026&&m.mo===11)dim=16;
  var nd=Math.max(1,Math.min(dim,m.n,Math.round(1.6*Math.sqrt(m.n)*(.6+r()*.8)))),days=[],used={},i,d;
  used[1]=1;days.push(1);while(days.length<nd){d=1+Math.floor(r()*dim);if(!used[d]){used[d]=1;days.push(d)}}
  var wt=days.map(function(){var x=r();return.05+x*x*x}),ws=wt.reduce(function(a,b){return a+b},0),cnt=wt.map(function(w){return 1+Math.floor(w/ws*(m.n-nd))}),got=cnt.reduce(function(a,b){return a+b},0);
  for(i=0;got<m.n;i=(i+1)%nd){cnt[i]++;got++}
  var trip=m.seed%7===3?[8,1,-5][m.seed%3]:null,ev=[];
  days.forEach(function(day,j){var tz=trip!=null&&day>8&&day<20?trip:9;for(var k=0;k<cnt[j];k++)ev.push({d:day,s:day===1&&k===0?1800:Math.floor(r()*86400),tz:tz})});
  ev.sort(function(a,b){return b.d-a.d||b.s-a.s});
  var R=[1.333,.75,1.5,.667,1.778,1,.75,1.333],hx=("00000000"+(m.y*100+m.mo).toString(16)).slice(-8),items=[];
  ev.forEach(function(e,n){var h=tlHash(m.seed,n),h2=tlHash(m.seed+977,n),knd=tlDemoKind(m.seed,n);if(kind!=="all"&&kind!==knd)return;
   var id=hx+"-0000-4000-8000-"+("000000000000"+n.toString(16)).slice(-12),hue=h2%360,sa=.35+(h2>>>9)%30/100,li=.42+(h2>>>15)%26/100,c=tlHsl(hue,sa,li),rgb="rgb("+c[0]+","+c[1]+","+c[2]+")",ra=R[h2%R.length],mine=demoFamilyMine(m.seed,n);
   var svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="'+rgb+'"/><path d="M0 120L'+(30+h%60)+" "+(40+h2%40)+'L120 120z" fill="rgba(255,255,255,.14)"/><circle cx="'+(84+h%20)+'" cy="'+(22+h2%14)+'" r="9" fill="rgba(255,255,255,.3)"/>'+
    '<text x="6" y="16" font-family="sans-serif" font-size="12" fill="rgba(255,255,255,.8)">'+m.mo+"/"+e.d+" #"+(n+1)+"</text></svg>";
   var it={id:id,kind:knd,createdAt:new Date(Date.UTC(m.y,m.mo-1,e.d)+(h%86400)*1000).toISOString(),ratio:ra,w:Math.round(ra*1000),h:1000,takenAt:new Date(Date.UTC(m.y,m.mo-1,e.d)+e.s*1000-e.tz*36e5).toISOString(),tzOffsetHours:e.tz,
    thumb:"data:image/svg+xml,"+encodeURIComponent(svg),thumbhash:tlDemoHash(c),read:mine&&h2%5===0,fav:mine&&h%25===0,mine:mine,stack:null};
   if(knd==="video")it.duration=3+h2%177;else if(h%10<3)it.live=true;if(knd!=="video"&&h2%50===0)it.stack={id:"s"+id.slice(1),count:2+h%4};
   if(demoFamilyPhotoVisible(mine,h,m.key,demoFamilyLibraryOn())){TLD.mine[id]=mine;items.push(it)}});
  return{key:key,items:items}})}
function tlHsl(h,s,l){var a=s*Math.min(l,1-l),f=function(n){var k=(n+h/30)%12;return Math.round(255*(l-a*Math.max(-1,Math.min(k-3,9-k,1))))};return[f(0),f(8),f(4)]}
function tlDemoHash(c){var r=c[0]/255,g=c[1]/255,b=c[2]/255,l=(r+g+b)/3,p=(r+g)/2-b,q=r-g,v=Math.round(l*63)|Math.round((p+1)*31.5)<<6|Math.round((q+1)*31.5)<<12;return btoa(String.fromCharCode(v&255,v>>8&255,v>>16&255))}
/* the viewer's detail / favourite / read calls, answered locally (installed the first time a timeline photo is opened in demo mode) */
function tlDemoApi(){if(TLD.api||API.live)return;TLD.api=1;var P=API.photos,g0=P.get,f0=P.fav,r0=P.read,mine=function(id){return Object.prototype.hasOwnProperty.call(TLD.mine,id)};
 P.get=function(id){if(!mine(id))return g0(id);var it=LMI[id]||{};return Promise.resolve({id:id,kind:it.kind||"photo",name:"IMG_"+id.slice(-4).toUpperCase(),fileName:"IMG_"+id.slice(-4).toUpperCase()+(it.kind==="video"?".MOV":".HEIC"),w:it.w,h:it.h,takenAt:it.takenAt,camera:{},read:!!it.read,fav:!!it.fav,thumb:it.thumb,
   owner:TLD.mine[id]?null:{id:"u2",name:"Partner"},can:{fav:!!TLD.mine[id],edit:!!TLD.mine[id],album:true,share:true,"delete":false,archive:false}})};
 P.fav=function(id,v){if(!mine(id))return f0.apply(P,arguments);return TLD.mine[id]?Promise.resolve({id:id,fav:!!v}):Promise.reject(aerr(403,"not_owner"))};
 P.read=function(id,v){if(!mine(id))return r0.apply(P,arguments);return Promise.resolve({id:id,read:!!v})}}
if(TL.q.get("tlbk")==="1")TLH.backup=function(it){var n=parseInt(String(it.id).slice(-3),16);return n%4===0?"local":"ok"};
/* ================= b57 → 底座 ScrubBar（T-411）=================
   原来这里是 b57 自己写的快速滑块（量轨道、算位置、拖动手势，约 50 行）；现在滑块、气泡、年份小字、拖动、键盘上下键／PageUp／PageDown／Home／End 全由 [data-c=ScrubBar] 给，
   页面只在 tlMount 里 tlBar() 放一个容器、tlTicks() 给刻度（每月一格，权重＝张数），拖动时听 dqscrub：拖着不取数，停 160ms 取视野里的月。 */
/* ================= P4 文件夹／收藏／最近的照片格（T-411）=================
   原来用旧引擎 wv（量格高、算行、绝对摆格）；现在是底座 LazyGrid 的一整段（不带段头），续载由 ScrollView data-load-more 派发的 dqnearend 触发。
   旧引擎 wv 还被视频页用着，留在 list-engine.js；这里只借它的「增量刷新」判断：登记一个没有 g 的占位项，lsload 到页就走 wvpaint(true)，下面的包装把新条数交给容器。 */
var PG={L:null,g:null};
function pgCell(sec,i){var it=sec.L.items[i],tp=document.createElement("template");tp.innerHTML=it?lpcell(it):'<i class="lz" aria-hidden="true"></i>';var nd=tp.content.firstElementChild;lzon(nd);return nd}
function pgRelease(nd){wvdrop(nd)}
function pgSync(){if(PG.g&&PG.L&&PG.g.el===$("pglz"))PG.g.update([{id:PG.L.key,count:PG.L.items.length,L:PG.L}])}
function pgMount(){var el=$("pglz"),L=LMpri;if(!el||!L){PG.g=null;PG.L=null;return}PG.L=L;
 PG.g=DQLazyGrid.mount(el,{sections:[{id:L.key,count:L.items.length,L:L}],cell:pgCell,release:pgRelease});WV.push({items:L.items,el:el,nodes:{}})}
function pgRef(id){var el=$("pglz"),it=LMI[id];if(!el||!it)return;var nd=el.querySelector('[data-it="'+String(id).replace(/["\\]/g,"\\$&")+'"]');if(!nd)return;var b=nd.querySelector(".bdg,.tlm");if(b)b.remove();var h=phxImm()?photoGridMarks(it):lpbadge(it);if(h)nd.insertAdjacentHTML("beforeend",h)}
(function(){var p0=wvpaint,r0=wvref;wvpaint=function(f,s,v){p0(f,s,v);if(f)pgSync()};wvref=function(id){r0(id);pgRef(id)}})();
document.addEventListener("dqnearend",function(e){var L=PG.L;if(L&&$("pglz")&&LMcur.indexOf(L.key)>=0)lsload(L,true)});
/* ================= 照片 ================= */
function lpkind(){return["all","photo","video"][S.pmt||0]}
function lpkey(k){return"p|"+lmuid()+"|"+k+"|"+lpkind()+(k===1?"|"+S.path.join("/"):"")}
function lplist(k){ var path=S.path.join("/"),kind=lpkind();
 return lsget(lpkey(k),k===1?function(cur){return API.photos.folders({path:path,kind:kind,cursor:cur,limit:200})}:function(cur){return API.photos.list({view:k===3?"fav":"grid",kind:kind,cursor:cur,limit:200})})}
function photoGridMarks(it){return phxImm()?'<s data-c="Overlay" data-align="fill" class="tlm">'+tlMarks(it)+'</s>':lpbadge(it)+(it.kind==="video"&&it.duration!=null?vdur(it.duration):"")}
function bdgw(h,safe){return'<div class="bdw" data-c="Overlay" data-align="fill"'+(safe?' data-inset="safe"':"")+'><span class="bdg" data-slot="tr">'+h+"</span></div>"}   /* 已读、收藏角标＝底座 Overlay 角标槽（tr）；safe：整屏看图里让开外壳（data-inset=safe），格子、套图卡里不写 */
function lpbadge(it,safe){if(!meU())return"";return it.fav||it.read?bdgw((it.fav?'<em class="f">'+IC.heart+"</em>":"")+(it.read?"<em>"+IC.chk+"</em>":""),safe):""}
function lpcell(it){var v=it.kind==="video";return'<i class="lz'+(S.sel[it.id]?" on":"")+'" data-it="'+mdesc(it.id)+'" data-kind="photo"'+(v?' data-v="1"':"")+'><img alt="" decoding="async" data-src="'+mdesc(it.thumb)+'">'+photoGridMarks(it)+"</i>"}
function lpcrumb(){if(!S.path.length)return"";return'<nav class="crumb" aria-label="'+t("photos.path")+'"><button data-path="0">'+t("photos.allAlbums")+"</button>"+S.path.map(function(x,j){return"<span>›</span>"+(j===S.path.length-1?"<b>"+imesc(x)+"</b>":'<button data-path="'+(j+1)+'">'+imesc(x)+"</button>")}).join("")+"</nav>"}
function lpcontent(k){if(k===2)return lsshelf();var L=lplist(k);LMcur.push(L.key);LMpri=L;lsload(L,false);
 var ex=L.extra||{},cr=k===1?lpcrumb():"",al="",top=k===3?'<div class="sub">'+t("photos.favSub")+"</div>":"";
 if(k===1&&ex.folders&&ex.folders.length)al='<div class="albs">'+ex.folders.map(function(f){var cv=(f.covers||[]).slice(0,4);
   return'<div class="alb" data-alb="'+mdesc(f.name)+'"><div class="cov n'+cv.length+'">'+cv.map(function(u){return'<i class="lz"><img alt="" decoding="async" data-src="'+mdesc(u)+'"></i>'}).join("")+(cv.length?"":IC.folder)+"</div><b>"+imesc(f.name)+"</b></div>"}).join("")+"</div>";
 if(!L.items.length){if(L.err)return cr+top+lmerrbox(L);if(L.busy||!L.started)return cr+top+lmwait();
  if(al)return cr+al;
  return cr+top+(k===3?lmempty(IC.heart,"common.noFav","photos.favEmpty"):k===1?lmempty(IC.folder,"photos.emptyFolder"):S.pmt?lmempty(IC.img,"photos.emptyKind"):lmempty(IC.img,"photos.empty"))}
 return cr+top+al+'<div class="pglz" id="pglz" data-c="LazyGrid" data-bleed="end" role="list"></div>'+lmfoot(L)}
/* 收藏、已读：先改界面，失败再改回来并提示 */
function lpfav(id,v){if(photoReadOnly())return Promise.reject(photoReadOnlyError());var it=LMI[id];if(!it||!meU())return;var was=!!it.fav;if(v==null)v=!was;it.fav=v;lpsync(id);
 return API.photos.fav(id,v).then(function(r){it.fav=!!r.fav;lpsync(id);if(LPD[id])LPD[id].fav=it.fav;return it.fav},function(e){it.fav=was;lpsync(id);lmerr(e);toast(errText(e));throw e})}
function lpread(id){if(photoReadOnly())return;var it=LMI[id];if(!it||!meU()||it.read||LPX.readOff)return;it.read=true;lpsync(id);
 API.photos.read(id,true).then(null,function(e){if(e&&e.code==="read_state_off")LPX.readOff=true;it.read=false;lpsync(id);lmerr(e)})}
function lpsync(id){wvref(id);var it=LMI[id];if(!it)return;if(PV.lv&&$("pv")&&PV.lv.items[PV.n]===it){$("pvfav").setAttribute("aria-pressed",!!it.fav);var im=$("pvs").firstChild,o=im&&im.querySelector(".bdw");if(o)o.remove();if(im&&S.set.bigbadge)im.insertAdjacentHTML("beforeend",lpbadge(it,1))}}
