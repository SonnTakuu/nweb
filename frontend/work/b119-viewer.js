/* b119 viewer actions: the operation menu uses the live PhotoOpsEdit/readOnly
   contracts. Immich routes: GET /:id/similar and POST /:id/profile-image. */

function pvxT(k){return t("photoOps.viewer."+k)}
function pvxReadOnly(){
 try{var p=window.PhotoOps;if(p&&typeof p.readOnly==="function"&&p.readOnly())return true}catch(_){}
 return typeof photoReadOnly==="function"&&photoReadOnly();
}
function pvxKind(it){return!!it&&(it.kind==="photo"||it.kind==="video")}
function pvxCanMenu(it){return!!(typeof phxPvOn==="function"&&phxPvOn()&&pvxKind(it))}
function pvxMenuRows(it,button){
 if(!pvxCanMenu(it))return;
 var f=typeof phxFeat==="function"?phxFeat():{},smart=!f.search||f.search.smart!==false,metadata=f.metadataWrite===true||!API.live,profile=f.profileImage===true||!API.live;
 if(smart)button("pvx-similar",IC.find,pvxT("similar"));
 button("pvx-locate",IC.map||IC.pin,pvxT("locate"));
 button("pvx-slide",IC.play,pvxT("slide"));
 if(metadata&&!pvxReadOnly()&&window.PhotoOpsEdit&&typeof window.PhotoOpsEdit.open==="function")button("pvx-edit",IC.pen,pvxT("edit"));
 if(profile&&!pvxReadOnly()&&it.kind==="photo"&&it.mine!==false)button("pvx-avatar",IC.user2||IC.user||IC.pplone,pvxT("avatar"));
}
function pvxStyle(){
 if(document.getElementById("pvx-style"))return;
 var s=document.createElement("style");s.id="pvx-style";s.textContent=
 ".pvxform{display:grid;gap:12px;padding:4px 0 2px}.pvxform label{display:grid;gap:6px;font-size:14px}.pvxform select{font:inherit;min-height:44px;border:0;border-radius:12px;padding:0 12px;color:inherit;background:var(--surface,rgba(120,120,128,.12))}.pvxform button{min-height:44px}.pvxresults{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:4px}.pvxresult{font:inherit;color:inherit;background:none;border:0;padding:0;min-width:0;cursor:pointer;text-align:left}.pvxresult i,.pvxresult img{display:block;width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;background:var(--surface,rgba(120,120,128,.12))}.pvxresult i{display:grid;place-items:center;color:var(--ink2)}.pvxresult span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;padding:4px 2px}.pvxresult:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.pvxslide{display:inline-flex;align-items:center;gap:5px}.pvxslide span{font-size:12px}";
 document.head.appendChild(s)
}
pvxStyle();
var PVX={sim:null,locate:null,slide:null,pan:null,view:0,unsupported:null,failed:{},slidePrefs:{order:"forward",duration:"4",transition:"fade"}};
function pvxApiSimilar(id){
 if(!API.live)return phxLater(120,function(){var L=(PXD&&PXD.search?PXD.search({mode:"smart",q:"",limit:40}).items:[])||[];return{items:L.filter(function(x){return x.id!==id}).slice(0,24)}});
 return areq("GET","/api/photos/"+encodeURIComponent(id)+"/similar?limit=24")
}
function pvxApiAvatar(id){
 if(!API.live)return phxLater(180,function(){return{ok:true,userId:PHX.me&&PHX.me()}});
 return areq("POST","/api/photos/"+encodeURIComponent(id)+"/profile-image",{})
}
function pvxOpenSimilar(it){
 if(!it)return;PVX.sim={token:Date.now(),items:null};var token=PVX.sim.token;
 pxSheet(pvxT("similar"),'<div class="pmore">'+SPIN+"</div>");
 pvxApiSimilar(it.id).then(function(r){if(!PVX.sim||PVX.sim.token!==token||!$("pxpl"))return;var L=(r&&r.items)||r&&r.assets&&r.assets.items||[];PVX.sim.items=L.map(lmput);$("pxpl").innerHTML=PVX.sim.items.length?'<div class="pvxresults">'+PVX.sim.items.map(function(x,i){var src=x.thumb||x.preview||"";return'<button type="button" class="pvxresult" data-pvx-sim="'+i+'">'+(src?'<img alt="" loading="lazy" src="'+mdesc(src)+'">':'<i aria-hidden="true">'+IC.img+"</i>")+'<span>'+imesc(x.name||x.fileName||x.takenAt||"")+"</span></button>"}).join("")+"</div>":'<p class="pvxhint">'+imesc(pvxT("similarEmpty"))+"</p>"},function(e){if(PVX.sim&&PVX.sim.token===token&&$("pxpl"))$("pxpl").innerHTML='<p class="pvxhint">'+imesc(errText(e))+"</p>"})
}
function pvxOpenSimilarItem(i){var L=PVX.sim&&PVX.sim.items,x=L&&L[i];if(!x)return;pxShClose();PV.lv={items:L.slice(),L:null,pvx:1};viewer(i,lvidx(L.length))}
function pvxShowTimelineCell(it){
 tlReveal(it);
 requestAnimationFrame(function(){requestAnimationFrame(function(){
  var cell=TL.cn[it.id];if(!cell||!cell.isConnected)return;
  cell.tabIndex=-1;cell.focus({preventScroll:true});cell.classList.add("photo-found");
  setTimeout(function(){cell.classList.remove("photo-found")},1700)
 })})
}
function pvxLocate(it){
 if(!it)return;
 var main=typeof S!=="undefined"&&S.g===0&&S.k[0]===0&&(!S.pmt||S.pmt===0);
 if(PV.lv&&PV.lv.tl&&main&&!PV.lv.tl.T.pid&&!PV.lv.b110stack){shut();requestAnimationFrame(function(){pvxShowTimelineCell(it)});return}
 shut();if(typeof S!=="undefined"){S.pmt=0;S.path=[]}if(typeof phxGo==="function")phxGo("grid");
 PVX.locate={id:it.id,until:Date.now()+6000,item:it};
 function seek(){var q=PVX.locate;if(!q||q.id!==it.id||S.g!==0||S.k[0]!==0)return;var T=typeof TL!=="undefined"&&TL.s,p=T&&typeof tlLoc==="function"&&tlLoc(T,it.id);
  if(p){pvxShowTimelineCell(it);PVX.locate=null;return}
  var day=typeof tlDay==="function"?tlDay(it):String(it.takenAt||"").slice(0,10);if(typeof TLH!=="undefined"&&TLH.goto&&day)TLH.goto(day);
  if(Date.now()<q.until)setTimeout(seek,240);else{PVX.locate=null;toast(pvxT("locateMissing"))}}
 seek()
}
function pvxSlideStop(silent){var x=PVX.slide;if(!x)return;clearTimeout(x.timer);PVX.slide=null;var b=document.querySelector('#pv [data-pvx="slide-toggle"]');if(b)b.remove();if(!silent)toast(pvxT("slideDone"))}
function pvxSlideMark(){
 var p=$("pv"),x=PVX.slide;if(!p||!x)return;var bar=p.querySelector(".pbar");if(!bar)return;var b=bar.querySelector('[data-pvx="slide-toggle"]');
 if(!b){b=document.createElement("button");b.type="button";b.dataset.pvx="slide-toggle";b.className="pvxslide";b.setAttribute("aria-label",x.paused?pvxT("slideResume"):pvxT("slidePause"));bar.appendChild(b)}
 b.innerHTML=(x.paused?IC.play:IC.pause)+'<span>'+pvxT(x.paused?"slideResume":"slidePause")+"</span>";b.setAttribute("aria-label",x.paused?pvxT("slideResume"):pvxT("slidePause"))
}
function pvxSlideSchedule(){var x=PVX.slide;if(!x||x.paused)return;clearTimeout(x.timer);x.timer=setTimeout(pvxSlideNext,Math.max(1000,+x.duration*1000||4000))}
function pvxSlideNext(){
 var x=PVX.slide;if(!x||x.paused||!PV.lv)return;var cur=PV.lv.items[PV.n],pos=x.ids.indexOf(cur&&cur.id),next=x.ids[pos+1];if(!next){pvxSlideStop(false);return}
 var ni=PV.lv.items.findIndex(function(it){return it.id===next}),dir=PV.list.indexOf(ni)>PV.list.indexOf(PV.n)?1:-1;if(ni<0){pvxSlideStop(false);return}
 if(x.transition==="fade"){var s=$("pvs");if(s){s.style.transition="opacity .42s ease";s.style.opacity="0"}setTimeout(function(){if(PVX.slide!==x)return;PV.n=ni;pvdraw();var z=$("pvs");if(z){z.style.opacity="1";setTimeout(function(){z.style.transition=""},460)}pvxSlideSchedule()},220)}
 else{pvturn(dir);setTimeout(function(){if(PVX.slide===x)pvxSlideSchedule()},520)}
}
function pvxOpenSlide(){
 if(!PV.lv||PV.lv.items.length<2)return;
 var p=PVX.slidePrefs,html='<form class="pvxform" id="pvxslideform">'+
 '<label>'+pvxT("slideOrder")+'<select name="order"><option value="forward">'+pvxT("slideForward")+'</option><option value="reverse">'+pvxT("slideReverse")+'</option></select></label>'+
 '<label>'+pvxT("slideDuration")+'<select name="duration"><option value="2">2 s</option><option value="4">4 s</option><option value="6">6 s</option><option value="10">10 s</option></select></label>'+
 '<label>'+pvxT("slideTransition")+'<select name="transition"><option value="fade">'+pvxT("slideFade")+'</option><option value="slide">'+pvxT("slideMove")+'</option></select></label>'+
 '<button type="submit" class="glass cap txt press">'+pvxT("slideStart")+"</button></form>";
 pxSheet(pvxT("slide"),html);var f=$("pvxslideform");if(f){f.elements.order.value=p.order;f.elements.duration.value=p.duration;f.elements.transition.value=p.transition}
}
function pvxSlideStart(form){
 if(!PV.lv)return;var L=PV.lv.items.slice(),order=form.elements.order.value,dur=form.elements.duration.value,tr=form.elements.transition.value;if(order==="reverse")L.reverse();
 var cur=PV.lv.items[PV.n],ids=L.map(function(it){return it.id});if(cur&&ids.indexOf(cur.id)<0)ids.unshift(cur.id);
 PVX.slide={ids:ids,duration:dur,transition:tr,paused:false,timer:0};PVX.slidePrefs={order:order,duration:dur,transition:tr};pxShClose();pvxSlideMark();pvxSlideSchedule()
}
function pvxAvatarNeedsReconnect(e){return!!e&&(e.status===404||e.status===403||/profile.?image|permission|forbidden|not.?found/i.test(String(e.code||e.message||"")))}
function pvxSetAvatar(it){if(!it||pvxReadOnly()||it.kind!=="photo"||it.mine===false)return;ask2(pvxT("avatar"),pvxT("avatarAsk"),pvxT("avatar"),function(){pvxApiAvatar(it.id).then(function(){toast(pvxT("avatarDone"))},function(e){toast(pvxT(pvxAvatarNeedsReconnect(e)?"avatarReconnect":"avatarFail"))})})}
document.addEventListener("submit",function(e){if(e.target&&e.target.id==="pvxslideform"){e.preventDefault();e.stopImmediatePropagation();pvxSlideStart(e.target)}},true);
document.addEventListener("click",function(e){
 var b=e.target.closest&&e.target.closest("[data-pvx],[data-pvx-sim]");if(!b)return;e.preventDefault();e.stopImmediatePropagation();
 if(b.dataset.pvxSim!=null){pvxOpenSimilarItem(+b.dataset.pvxSim);return}
 var a=b.dataset.pvx;if(b.closest("#pxpw")&&["edit","locate","avatar"].includes(a))pxShClose();if(a==="similar"){pvxOpenSimilar(pxPvCur());return}if(a==="locate"){pvxLocate(pxPvCur());return}if(a==="slide"){pvxOpenSlide();return}
 if(a==="edit"){var it=pxPvCur();if(it&&!pvxReadOnly()&&window.PhotoOpsEdit&&typeof window.PhotoOpsEdit.open==="function")window.PhotoOpsEdit.open([it.id]);return}
 if(a==="avatar"){pvxSetAvatar(pxPvCur());return}
 if(a==="slide-toggle"&&PVX.slide){PVX.slide.paused=!PVX.slide.paused;pvxSlideMark();if(PVX.slide.paused)clearTimeout(PVX.slide.timer);else pvxSlideSchedule()}
},true);
(function(){
 var p0=pxPvSync;pxPvSync=function(it){p0.apply(this,arguments);var p=$("pv");if(!p||!it)return;
  if(pvxReadOnly()){var f=$("pvfav");if(f)f.style.display="none";["album","del"].forEach(function(k){var b=p.querySelector('[data-pxpv="'+k+'"]');if(b)b.style.display="none"})}
  pvxSlideMark();
 };
 var l0=lvdraw;lvdraw=function(){var r=l0.apply(this,arguments),it=PV.lv&&PV.lv.items[PV.n];if(it){pvxViewerItem(it);pvxSlideMark()}return r};
 var s0=shut;shut=function(){pvxSlideStop(true);if(typeof pvxPanUnmount==="function")pvxPanUnmount();return s0.apply(this,arguments)};
})();
